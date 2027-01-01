// @vitest-environment jsdom

/** The screen that starts a coding agent on one of the person's computers: what it offers, and that one press starts one agent. */
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { agentStarts } from "./agent-starts";
import { ComputersScreen } from "./computers-screen";
import { diagnosticsText } from "./diagnostics/text";
import { signInText } from "./sign-in/text";
import { computersText } from "./text";

const harness = vi.hoisted(() => {
    return { computers: [] as unknown[], isFocused: true, params: {} as { projectId?: string }, replace: [] as string[], uuids: 0 };
});

const stable = vi.hoisted(() => {
    return {
        client: { action: undefined as unknown, mutation: undefined as unknown, query: async () => harness.computers },
        navigation: { isFocused: () => harness.isFocused },
        offline: { refreshTick: 0, reportRead: () => {} },
        router: {
            replace: (href: string) => {
                harness.replace.push(href);
            },
        },
        session: { hasToken: true, status: "signed-in", user: null as { id: string } | null },
        writeControl: { disabled: false, reason: undefined as string | undefined },
    };
});

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    AccessibilityInfo: { announceForAccessibility: () => {} },
    AppState: {
        addEventListener: () => {
            return { remove: () => {} };
        },
        currentState: "active",
    },
    Pressable: ({ children, disabled, onPress }: { children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
            <button disabled={disabled} onClick={onPress} type="button">
                {children}
            </button>
    ),
    ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
} as never));

// eslint-disable-next-line no-restricted-syntax -- navigation needs a native navigator
vi.mock(import("expo-router"), () => ({ Link: ({ children }: { children: ReactNode }) => children, Stack: { Screen: () => null }, useLocalSearchParams: () => harness.params, useNavigation: () => stable.navigation, useRouter: () => stable.router } as never));

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-crypto"), () => ({
    randomUUID: () => {
        harness.uuids += 1;

        return `start-${String(harness.uuids)}`;
    },
} as never));

// eslint-disable-next-line no-restricted-syntax -- the signed-in session comes from the app's provider, absent here
vi.mock(import("@/auth/auth-state"), () => ({ useAuth: () => stable.session } as never));

// eslint-disable-next-line no-restricted-syntax -- the client opens a socket on import
vi.mock(import("@/lib/lunora"), () => ({ getClient: () => stable.client } as never));

// eslint-disable-next-line no-restricted-syntax -- the offline state comes from the app's provider, absent here
vi.mock(import("@/offline/offline-context"), () => ({ useOffline: () => stable.offline, useWriteControl: () => stable.writeControl } as never));

const text = computersText("en");
const OFFER = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "my-app" };

const computer = (over: { acpOffers?: unknown[]; lastSeenAt?: number; projectIds?: string[]; scopeProjects?: unknown[]; transport?: string; updateRequired?: boolean } = {}) => {
    return { _id: "d1", acpOffers: [OFFER], lastSeenAt: Date.now(), name: "Studio Mac", updateRequired: false, ...over };
};

describe(ComputersScreen, () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const mutation = vi.fn<(...args: unknown[]) => Promise<{ started: boolean; threadId?: string }>>();
    const content = () => mounted.container.textContent ?? "";
    const button = (label: string) => [...mounted.container.querySelectorAll("button")].find((entry) => entry.textContent?.startsWith(label));
    const open = async (...computers: unknown[]) => {
        harness.computers = computers;
        act(() => {
            mounted.root.render(createElement(ComputersScreen));
        });
        await vi.waitFor(async () => {
            await act(async () => {
                await Promise.resolve();
            });
            expect(content()).not.toContain(text.loading);
        });
    };
    const press = async (label: string) => {
        await act(async () => {
            button(label)?.click();
            button(label)?.click();
            await Promise.resolve();
        });
    };

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        agentStarts.clear();
        harness.isFocused = true;
        harness.params = {};
        harness.replace = [];
        harness.uuids = 0;
        mutation.mockReset().mockResolvedValue({ started: true, threadId: "t9" });
        stable.client.mutation = mutation;
        stable.client.action = vi.fn(async () => {
            return { agentSignInRelay: true, connectorSignInCard: false };
        });
        stable.session.user = null;
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
    });

    it("offers the agent sign-in only to an account the server has the rollout on for", async () => {
        const { entry } = signInText("en");

        await open(computer());

        expect(content()).not.toContain(entry);

        act(() => {
            mounted.root.unmount();
        });
        stable.session.user = { id: "alice" };
        mounted.root = createRoot(mounted.container);
        await open(computer());
        await vi.waitFor(() => {
            expect(content()).toContain(entry);
        });

        act(() => {
            mounted.root.unmount();
        });
        stable.client.action = vi.fn(async () => {
            return { agentSignInRelay: false, connectorSignInCard: false };
        });
        mounted.root = createRoot(mounted.container);
        await open(computer());
        await vi.waitFor(() => {
            expect(stable.client.action).toHaveBeenCalledTimes(1);
        });
        await act(async () => {
            await Promise.resolve();
        });

        expect(content()).not.toContain(entry);
    });

    it("starts the agent once for a double press, online only, and opens its chat", async () => {
        await open(computer());
        await press("Start Claude Code in my-app");

        expect(mutation).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            { agentKey: "claude", clientId: "start-1", deviceId: "d1", folderId: "f1" },
            { onlineOnly: true },
        );
        expect(harness.replace).toStrictEqual(["/chat/t9"]);
    });

    it("asks again for the same start when its answer was lost, so no second agent runs", async () => {
        mutation.mockRejectedValueOnce(new TypeError("Network request failed"));
        await open(computer());
        await press("Start Claude Code in my-app");

        expect(content()).toContain(text.unconfirmed);

        await press("Start Claude Code in my-app");

        expect(mutation.mock.calls.map(([, input]) => (input as { clientId: string }).clientId)).toStrictEqual(["start-1", "start-1"]);
        expect(harness.replace).toStrictEqual(["/chat/t9"]);
    });

    it("does not replace a chat an alert opened while the agent started", async () => {
        await open(computer());
        harness.isFocused = false;
        await press("Start Claude Code in my-app");

        expect(mutation).toHaveBeenCalledOnce();
        expect(harness.replace).toStrictEqual([]);
    });

    it("says why a computer offers nothing when none of its projects is the person's", async () => {
        await open(computer({ projectIds: ["p1"], scopeProjects: [] }));

        expect(content()).toContain(text.noProject);
    });

    it("offers a computer limited to some projects only in those", async () => {
        const limited = computer({
            projectIds: ["p1", "p2"],
            scopeProjects: [
                { _id: "p1", title: "Shop" },
                { _id: "p2", title: "Blog" },
            ],
        });

        await open(limited);

        expect(content()).toContain("In project Shop");
        expect(content()).toContain("In project Blog");
    });

    it("starts in the project it was opened from, without asking again", async () => {
        harness.params = { projectId: "p2" };
        await open(computer({ projectIds: ["p1", "p2"], scopeProjects: [{ _id: "p1", title: "Shop" }, { _id: "p2", title: "Blog" }] }));
        await press("Start Claude Code in my-app");

        expect(mutation.mock.calls[0]?.[1]).toMatchObject({ projectId: "p2" });
    });

    it.each([
        ["no computer is online", [computer({ lastSeenAt: 1 })], text.noComputer],
        ["only the person's own browser is", [computer({ acpOffers: undefined, transport: "extension" })], text.noComputer],
        ["no agent is approved", [computer({ acpOffers: [] })], text.noAgent],
        ["the app there is too old", [computer({ updateRequired: true })], text.update],
    ])("says why nothing can start when %s", async (_case, computers, words) => {
        await open(...computers);

        expect(content()).toContain(words);

        const starts = [...mounted.container.querySelectorAll("button")].filter((entry) => entry.textContent !== diagnosticsText().entry);

        expect(starts.every((entry) => entry.disabled)).toBe(true);
    });
});
