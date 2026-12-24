import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import {
    awaitDraftRestore,
    clearComposerDrafts,
    draftGeneration,
    draftOwnership,
    dropStoredDrafts,
    peekComposerDraft,
    saveComposerDraft,
    setSplitViewMounted,
    takeComposerDraftState,
    useBoundDraftStore,
} from "./composer-drafts";
import { appendToComposerFor, leaveSplitView, restoreLiveComposerFor } from "./pane-state";
import { initialSplitLayout } from "./split-layout";
import { useSplitLayoutStore } from "./split-layout-store";
import { draftKey, flushStoredDrafts, resetStoredDraftsForTests } from "./stored-drafts";
import useStoredDrafts, { keepsStoredDraft, storedDraftKnown } from "./use-stored-drafts";

const storeDrafts = (texts: Record<string, string>): void => {
    for (const [owner, t] of Object.entries(texts)) {
        localStorage.setItem(draftKey("user-1", owner), JSON.stringify({ t: Date.now(), v: { t }, w: "w" }));
    }
};

const storedText = (owner: string): string | undefined => JSON.parse(localStorage.getItem(draftKey("user-1", owner)) ?? "null")?.v.t;

beforeEach(() => {
    localStorage.clear();
    resetStoredDraftsForTests();
    clearComposerDrafts();
    useChatUIStore.getState().clearComposer();
    // A fresh page: the storage module has not loaded, so nothing is bound and no hand-over is installed.
    draftOwnership.first = undefined;
    draftOwnership.handOver = undefined;
    useBoundDraftStore.setState({ owners: new Set<string>() });
});

describe("useStoredDrafts", () => {
    it("restores the chat it is on when the chat changed before the storage code loaded", async () => {
        storeDrafts({ "thread-a": "draft a", "thread-b": "draft b" });

        const { rerender } = renderHook(
            ({ owner }: { owner: string }) => {
                useStoredDrafts(owner, "user-1", false);
            },
            { initialProps: { owner: "thread-a" } },
        );

        rerender({ owner: "thread-b" });
        await vi.dynamicImportSettled();

        expect(useChatUIStore.getState().composerText).toBe("draft b");
    });

    it("stores text typed before the storage code loaded under the chat it was typed in, not the one navigated to", async () => {
        const { rerender } = renderHook(
            ({ owner }: { owner: string }) => {
                useStoredDrafts(owner, "user-1", false);
            },
            { initialProps: { owner: "thread-a" } },
        );

        useChatUIStore.getState().setComposerText("typed in a");
        rerender({ owner: "thread-b" });
        await vi.dynamicImportSettled();
        flushStoredDrafts();

        expect(storedText("thread-a")).toBe("typed in a");
        expect(storedText("thread-b")).toBeUndefined();
    });

    it("binds nothing when the drafts were dropped before the storage code loaded", async () => {
        useChatUIStore.getState().setComposerText("old account's text");
        renderHook(() => {
            useStoredDrafts("thread-a", "user-1", false);
        });
        dropStoredDrafts();
        await vi.dynamicImportSettled();
        flushStoredDrafts();

        expect(Object.keys(localStorage).filter((key: string) => key.startsWith("neore-draft:"))).toStrictEqual([]);
    });
});

describe("when the chat's draft is settled", () => {
    const settled = (owner: string): boolean => useBoundDraftStore.getState().owners.has(owner);

    it("only once the stored draft came back, so text put in from elsewhere does not keep it out", async () => {
        storeDrafts({ "thread-a": "draft a" });
        renderHook(() => {
            useStoredDrafts("thread-a", "user-1", false);
        });

        expect(settled("thread-a")).toBe(false);

        await vi.dynamicImportSettled();

        expect(useChatUIStore.getState().composerText).toBe("draft a");
        expect(settled("thread-a")).toBe(true);
    });

    it("not while the chat is still loading, and at once when it is known to keep no draft", () => {
        const { rerender, unmount } = renderHook(
            ({ known }: { known: boolean }) => {
                useStoredDrafts("thread-a", undefined, false, known);
            },
            { initialProps: { known: false } },
        );

        expect(settled("thread-a")).toBe(false);

        rerender({ known: true });

        expect(settled("thread-a")).toBe(true);

        unmount();

        expect(settled("thread-a")).toBe(false);
    });
});

describe("content added to a draft from elsewhere", () => {
    // The one-chat view, showing this chat: its composer is the live one.
    beforeEach(() => {
        useModelStore.setState({ selectedModelThreadId: "thread-a" });
    });

    const setSplitView = (enabled: boolean) => {
        useUIStateStore.setState((state) => {
            return { preferences: { ...state.preferences, splitViewEnabled: enabled } };
        });
        setSplitViewMounted(enabled);
    };

    afterEach(() => {
        setSplitView(false);
        useSplitLayoutStore.setState({ layout: initialSplitLayout() });
    });

    const add = (onAdded = vi.fn()) => {
        appendToComposerFor("thread-a", { attachments: [], text: "recovered" }, { isStillWanted: () => true, onAdded, userId: "user-1" });

        return onAdded;
    };

    const mount = (owner = "thread-a") =>
        renderHook(() => {
            useStoredDrafts(owner, "user-1", false);
        });

    /** The page is loaded again: what is in memory goes, what is stored stays. */
    const reload = () => {
        resetStoredDraftsForTests();
        takeComposerDraftState("thread-a");
        useChatUIStore.getState().clearComposer();
    };

    it("goes in after the stored draft, which is not parked over meanwhile", async () => {
        storeDrafts({ "thread-a": "draft a" });
        mount();

        const onAdded = add();

        expect(peekComposerDraft("thread-a")).toBeUndefined();
        expect(onAdded).not.toHaveBeenCalled();

        await vi.dynamicImportSettled();
        flushStoredDrafts();

        expect(useChatUIStore.getState().composerText).toBe("draft a\n\nrecovered");
        expect(storedText("thread-a")).toBe("draft a\n\nrecovered");
        expect(onAdded).toHaveBeenCalledOnce();
    });

    it.each([
        ["before the addition", true],
        ["while the addition waited", false],
    ] as const)("joins the saved draft when the composer left before it came back, %s", async (_when: string, leftFirst: boolean) => {
        storeDrafts({ "thread-a": "draft a" });

        const { unmount } = mount();

        if (leftFirst) {
            unmount();
        }

        const onAdded = add();

        if (!leftFirst) {
            unmount();
        }

        await vi.dynamicImportSettled();

        expect(storedText("thread-a")).toBe("draft a\n\nrecovered");
        expect(onAdded).toHaveBeenCalledOnce();

        reload();
        mount();
        await vi.dynamicImportSettled();

        expect(useChatUIStore.getState().composerText).toBe("draft a\n\nrecovered");
    });

    it("joins the saved draft of a split pane that never had focus, and leaves a later save of another tab alone", async () => {
        storeDrafts({ "thread-a": "draft a" });
        setSplitView(true);
        useSplitLayoutStore.setState({
            layout: {
                focus: 0,
                panes: [
                    { active: 0, tabs: ["thread-b"] },
                    { active: 0, tabs: ["thread-a"] },
                ],
                sizes: {},
            },
        });
        // The focused pane writes drafts; the other one passes no user id, so its saved draft is never read.
        mount("thread-b");
        renderHook(() => {
            useStoredDrafts("thread-a", undefined, false);
        });
        await vi.dynamicImportSettled();

        add();
        await vi.dynamicImportSettled();

        expect(peekComposerDraft("thread-a")?.composerText).toBe("draft a\n\nrecovered");
        expect(storedText("thread-a")).toBe("draft a\n\nrecovered");

        storeDrafts({ "thread-a": "saved by another tab" });
        flushStoredDrafts();

        expect(storedText("thread-a")).toBe("saved by another tab");
    });

    it("joins the composer that carried the chat's text on to another one, and stays that chat's draft", async () => {
        const { rerender } = renderHook(
            ({ owner }: { owner: string }) => {
                useStoredDrafts(owner, "user-1", false);
            },
            { initialProps: { owner: "thread-a" } },
        );
        const open = async (owner: string) => {
            useModelStore.setState({ selectedModelThreadId: owner });
            rerender({ owner });
            await vi.dynamicImportSettled();
        };

        await vi.dynamicImportSettled();
        useChatUIStore.getState().setComposerText("draft a");
        await open("thread-b");

        add();
        await vi.dynamicImportSettled();
        flushStoredDrafts();

        expect(useChatUIStore.getState().composerText).toBe("draft a\n\nrecovered");
        expect(storedText("thread-a")).toBe("draft a\n\nrecovered");
        expect(storedText("thread-b")).toBeUndefined();

        await open("thread-a");
        restoreLiveComposerFor("thread-a");
        useChatUIStore.getState().setComposerText("draft a\n\nrecovered, then edited");
        flushStoredDrafts();

        expect(storedText("thread-a")).toBe("draft a\n\nrecovered, then edited");
    });

    it("moves with the carried text once that is edited on the other chat", async () => {
        const { rerender } = renderHook(
            ({ owner }: { owner: string }) => {
                useStoredDrafts(owner, "user-1", false);
            },
            { initialProps: { owner: "thread-a" } },
        );

        await vi.dynamicImportSettled();
        useChatUIStore.getState().setComposerText("draft a");
        useModelStore.setState({ selectedModelThreadId: "thread-b" });
        rerender({ owner: "thread-b" });
        await vi.dynamicImportSettled();
        add();
        await vi.dynamicImportSettled();

        useChatUIStore.getState().setComposerText("now b's");
        flushStoredDrafts();

        expect(storedText("thread-b")).toBe("now b's");
        expect(storedText("thread-a")).toBeUndefined();
    });

    it("joins the text a composer that went left behind", async () => {
        const { rerender } = renderHook(
            ({ userId }: { userId: string | undefined }) => {
                useStoredDrafts("thread-a", userId, false);
            },
            { initialProps: { userId: "user-1" as string | undefined } },
        );

        await vi.dynamicImportSettled();
        useChatUIStore.getState().setComposerText("draft a");
        // A view with its own composer takes over: nothing the shared one holds is written from here on.
        useModelStore.setState({ selectedModelThreadId: "thread-b" });
        rerender({ userId: undefined });
        add();
        await vi.dynamicImportSettled();

        expect(useChatUIStore.getState().composerText).toBe("draft a\n\nrecovered");
        expect(storedText("thread-a")).toBe("draft a\n\nrecovered");
    });

    it("joins the chat's composer before the model store describes the chat", async () => {
        mount();
        await vi.dynamicImportSettled();
        useChatUIStore.getState().setComposerText("draft a");
        useModelStore.setState({ selectedModelThreadId: undefined });

        add();
        await vi.dynamicImportSettled();
        flushStoredDrafts();

        expect(useChatUIStore.getState().composerText).toBe("draft a\n\nrecovered");
        expect(storedText("thread-a")).toBe("draft a\n\nrecovered");
        expect(peekComposerDraft("thread-a")).toBeUndefined();
    });

    it("is dropped when the account's drafts are cleared while it waits for the restore", async () => {
        storeDrafts({ "thread-a": "draft a" });

        const generation = draftGeneration("user-1");

        awaitDraftRestore("thread-a");
        appendToComposerFor(
            "thread-a",
            { attachments: [], text: "recovered" },
            { isStillWanted: () => generation === draftGeneration("user-1"), onAdded: vi.fn(), userId: "user-1" },
        );
        await vi.dynamicImportSettled();

        clearComposerDrafts("user-1");

        expect(peekComposerDraft("thread-a")).toBeUndefined();
        expect(storedText("thread-a")).toBeUndefined();
    });
});

describe("keepsStoredDraft", () => {
    it("stores nothing under a chat whose composer left when the shared composer is edited elsewhere, and keeps its draft", async () => {
        const { rerender } = renderHook(
            ({ userId }: { userId: string | undefined }) => {
                useStoredDrafts("thread-a", userId, false);
            },
            { initialProps: { userId: "user-1" as string | undefined } },
        );

        await vi.dynamicImportSettled();
        useChatUIStore.getState().setComposerText("draft a");
        // The chat's composer goes (a host-run chat, say), and a view with no stored draft changes the shared composer.
        rerender({ userId: undefined });
        expect(storedText("thread-a")).toBe("draft a");

        useChatUIStore.getState().setComposerText("typed elsewhere");
        flushStoredDrafts();
        useChatUIStore.getState().clearComposer();
        flushStoredDrafts();

        expect(storedText("thread-a")).toBe("draft a");
    });

    it("keeps each chat's draft its own when split view closes on another chat before the storage code loaded", async () => {
        setSplitViewMounted(true);

        const { rerender } = renderHook(
            ({ owner }: { owner: string }) => {
                useStoredDrafts(owner, "user-1", false);
            },
            { initialProps: { owner: "thread-a" } },
        );

        useChatUIStore.getState().setComposerText("pane a");
        saveComposerDraft("thread-b", { composerText: "pane b" });
        // The preference is off and the route shows pane b: its draft comes back to the single chat's composer.
        leaveSplitView("thread-a", "thread-b");
        setSplitViewMounted(false);
        rerender({ owner: "thread-b" });
        await vi.dynamicImportSettled();
        flushStoredDrafts();

        expect(useChatUIStore.getState().composerText).toBe("pane b");
        expect(storedText("thread-a")).toBe("pane a");
        expect(storedText("thread-b")).toBe("pane b");
    });

    it("keeps the routed chat's saved draft when split view closes after the focused pane's composer unmounted", async () => {
        setSplitViewMounted(true);

        const { unmount: unmountPaneA } = renderHook(() => {
            useStoredDrafts("thread-a", "user-1", false);
        });

        await vi.dynamicImportSettled();
        // Pane b's draft, saved on this page earlier.
        saveComposerDraft("thread-b", { composerText: "pane b" });
        useChatUIStore.getState().setComposerText("pane a");
        flushStoredDrafts();

        expect(storedText("thread-b")).toBe("pane b");

        // Split view closes: the focused pane's composer unmounts first, then the view hands the route's chat its draft.
        unmountPaneA();
        leaveSplitView("thread-a", "thread-b");
        setSplitViewMounted(false);
        renderHook(() => {
            useStoredDrafts("thread-b", "user-1", false);
        });
        await vi.dynamicImportSettled();
        flushStoredDrafts();

        expect(useChatUIStore.getState().composerText).toBe("pane b");
        expect(storedText("thread-a")).toBe("pane a");
        expect(storedText("thread-b")).toBe("pane b");
    });

    it("keeps the draft of a known cloud chat and of a new one", () => {
        expect(keepsStoredDraft(true, false, {}, false)).toBe(true);
        expect(keepsStoredDraft(true, true, undefined, false)).toBe(true);
    });

    it("keeps none for a host-run chat, whose composer holds its own text", () => {
        expect(keepsStoredDraft(true, false, { runner: "host" }, false)).toBe(false);
    });

    it("keeps none before the chat is known, for an inactive composer or for a worker", () => {
        expect(keepsStoredDraft(true, false, undefined, false)).toBe(false);
        expect(keepsStoredDraft(false, false, {}, false)).toBe(false);
        expect(keepsStoredDraft(true, false, {}, true)).toBe(false);
    });
});

describe(storedDraftKnown, () => {
    const chat = { isNewThread: false, isSessionPending: false, isWorkerLoading: false, threadId: "t1", threadLoad: "ready" } as const;

    it("knows at once for a new chat once the session is known", () => {
        expect(storedDraftKnown({ ...chat, isNewThread: true, isWorkerLoading: true, threadLoad: "loading" })).toBe(true);
        expect(storedDraftKnown({ ...chat, threadId: undefined, threadLoad: "loading" })).toBe(true);
    });

    it("waits while the session loads, the chat's read loads or has failed, and for its worker", () => {
        expect(storedDraftKnown({ ...chat, isSessionPending: true })).toBe(false);
        expect(storedDraftKnown({ ...chat, isNewThread: true, isSessionPending: true })).toBe(false);
        expect(storedDraftKnown({ ...chat, threadLoad: "loading" })).toBe(false);
        expect(storedDraftKnown({ ...chat, threadLoad: "failed" })).toBe(false);
        expect(storedDraftKnown({ ...chat, isWorkerLoading: true })).toBe(false);
    });

    it("knows once the session and the chat's read answered and its worker is known", () => {
        expect(storedDraftKnown(chat)).toBe(true);
    });
});
