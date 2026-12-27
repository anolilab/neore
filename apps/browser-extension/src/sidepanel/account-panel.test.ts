import { describe, expect, it } from "vitest";

import type { AccountPanel } from "./account-panel";
import { panelFor, startView, subscribeWhileCurrent, withCreatedThread, withDismissedPage, withDraft, withThreadFor } from "./account-panel";

const chatOf = (userId: string): AccountPanel => {
    return {
        activeOrgId: "org-1",
        dismissedPages: ["https://example.com/retry"],
        draft: "half a question",
        userId,
        view: { key: "view-1", seed: { autoSend: "Translate", id: "seed-1" }, threadId: "thread-1", type: "chat" },
    };
};

describe(panelFor, () => {
    it("gives another account a fresh new chat, and drops the earlier chat, seed, organization and removed offers and the unsent draft", () => {
        const panel = panelFor(chatOf("u1"), "u2");

        expect(panel).toEqual({ activeOrgId: null, dismissedPages: [], draft: "", userId: "u2", view: { key: "start:u2", threadId: null, type: "chat" } });
        expect(panel.view).not.toHaveProperty("seed");
        expect(panel.view).toEqual(startView("u2"));
    });

    it("gives that new chat a key of its own, the same on every render", () => {
        const earlier = chatOf("u1");
        const first = panelFor(earlier, "u2");
        const second = panelFor(first, "u2");

        expect(second).toBe(first);
        expect(startView("u2")).toEqual(startView("u2"));
        expect(startView("u2")).not.toEqual(startView("u1"));
        expect(first.view).not.toEqual(earlier.view);
    });

    it("keeps the same account's chat, whatever the grant", () => {
        const panel = chatOf("u1");

        expect(panelFor(panel, "u1")).toBe(panel);
    });
});

describe(withCreatedThread, () => {
    const newChat: AccountPanel = { activeOrgId: null, dismissedPages: [], draft: "", userId: "u1", view: { key: "view-2", threadId: null, type: "chat" } };

    it("gives the chat that sent the first message its thread", () => {
        expect(withCreatedThread(newChat, "view-2", "thread-2").view).toEqual({ key: "view-2", threadId: "thread-2", type: "chat" });
    });

    it("leaves a chat opened since alone", () => {
        expect(withCreatedThread(newChat, "view-1", "thread-1")).toBe(newChat);
        expect(withCreatedThread({ ...newChat, view: { type: "threads" } }, "view-2", "thread-2").view).toEqual({ type: "threads" });
    });
});

describe(withThreadFor, () => {
    // The panel is created before the session is known, so it holds the signed-out start chat.
    const signedOut: AccountPanel = { activeOrgId: null, dismissedPages: [], draft: "", userId: undefined, view: startView(undefined) };

    it("gives the first chat after sign-in its thread, though the panel still holds the signed-out view", () => {
        const key = startView("u1") as { key: string };

        // What the chat reports is the key of the view the panel shows for u1, which the stored panel does not hold yet.
        expect(withCreatedThread(signedOut, key.key, "t1")).toBe(signedOut);
        expect(withThreadFor(signedOut, "u1", key.key, "t1").view).toEqual({ key: key.key, threadId: "t1", type: "chat" });
        expect(withThreadFor(signedOut, "u1", key.key, "t1").userId).toBe("u1");
    });

    it("gives it to the new account's chat after an account switch, and not to the earlier account's", () => {
        const earlier = chatOf("u1");

        expect(withThreadFor(earlier, "u2", "start:u2", "t2").view).toEqual({ key: "start:u2", threadId: "t2", type: "chat" });
        expect(withThreadFor(earlier, "u2", "view-1", "t-late").view).toEqual({ key: "start:u2", threadId: null, type: "chat" });
    });
});

describe(withDraft, () => {
    it("keeps what was typed for the same account, and not for the next", () => {
        const panel: AccountPanel = { activeOrgId: null, dismissedPages: [], draft: "", userId: "u1", view: startView("u1") };
        const typed = withDraft(panel, "How does");

        expect(withDraft(typed, "How does")).toBe(typed);
        expect(panelFor(typed, "u1").draft).toBe("How does");
        expect(panelFor(typed, "u2").draft).toBe("");
    });
});

describe(withDismissedPage, () => {
    const panel: AccountPanel = { activeOrgId: null, dismissedPages: [], draft: "", userId: "u1", view: startView("u1") };

    it("keeps a removed offer removed, once", () => {
        const removed = withDismissedPage(panel, "https://example.com/a");

        expect(removed.dismissedPages).toEqual(["https://example.com/a"]);
        expect(withDismissedPage(removed, "https://example.com/a")).toBe(removed);
        expect(withDismissedPage(removed, "https://example.com/b").dismissedPages).toEqual(["https://example.com/a", "https://example.com/b"]);
    });

    it("keeps it across a visit to the chat list, and not for the next account", () => {
        const removed = withDismissedPage(panel, "https://example.com/a");
        const away = panelFor({ ...removed, view: { type: "threads" } }, "u1");

        expect(away.dismissedPages).toEqual(["https://example.com/a"]);
        expect(panelFor(away, "u2").dismissedPages).toEqual([]);
    });
});

describe(subscribeWhileCurrent, () => {
    const fakeSubscription = () => {
        const state: { deliver?: (request: string) => void; unsubscribed: boolean } = { unsubscribed: false };
        const subscribe = (onRequest: (request: string) => void) => {
            state.deliver = onRequest;

            return () => {
                state.unsubscribed = true;
            };
        };

        return { state, subscribe };
    };

    it("opens a request that resolves while still subscribed", async () => {
        const { state, subscribe } = fakeSubscription();
        const opened: string[] = [];
        let seeded: Promise<() => void> | undefined;

        subscribeWhileCurrent(subscribe, (request) => {
            seeded = (async () => {
                await Promise.resolve();

                return () => {
                    opened.push(request);
                };
            })();

            return seeded;
        });
        state.deliver?.("translate");
        await seeded;

        expect(opened).toEqual(["translate"]);
    });

    it("drops a request that resolves after unsubscribing", async () => {
        const { state, subscribe } = fakeSubscription();
        const opened: string[] = [];
        let seeded: Promise<() => void> | undefined;

        // Another account signs in while the settings read is still pending.
        const unsubscribe = subscribeWhileCurrent(subscribe, (request) => {
            seeded = (async () => {
                await Promise.resolve();
                unsubscribe();

                return () => {
                    opened.push(request);
                };
            })();

            return seeded;
        });

        state.deliver?.("translate");
        await seeded;

        expect(state.unsubscribed).toBe(true);
        expect(opened).toEqual([]);
    });
});
