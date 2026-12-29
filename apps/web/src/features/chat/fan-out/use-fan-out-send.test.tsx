/** The new chat's send to several agents: who has it afterwards, what stays in the composer, and what opens. */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useFanOutStore } from "./fan-out-store";
import useFanOutSend from "./use-fan-out-send";

const state = vi.hoisted(() => {
    return {
        isDesktop: true,
        navigate: vi.fn(async () => {}),
        newChatsTemporary: false,
        openBeside: vi.fn(async () => "opened"),
        refuse: new Set<string>(),
        showError: vi.fn(),
        showInfo: vi.fn(),
        splitViewEnabled: true,
        start: vi.fn(),
        userId: "me",
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
        plural: (count: number, words: { one: string; other: string }) => (count === 1 ? words.one : words.other).replace("#", () => String(count)),
    };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { mutateAsync: state.start };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => state.navigate };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: state.userId } } };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: { newChatsTemporary: state.newChatsTemporary } };
        },
    };
});
vi.mock("@/lib/auth/current-user", () => {
    return { currentUserId: () => state.userId };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { acp: { fan_out: { startHostChat: { mutationOptions: () => null } } } };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: state.showError, showInfo: state.showInfo };
});
vi.mock("@/features/chat/split/desktop-layout", () => {
    return { isDesktopNow: () => state.isDesktop };
});
vi.mock("@/features/chat/split/split-layout-store", () => {
    return { openThreadBesideFocusedPane: state.openBeside };
});
vi.mock("@/features/layout/stores/ui-state-store", () => {
    return {
        useUIStateStore: {
            getState: () => {
                return {
                    preferences: { splitViewEnabled: state.splitViewEnabled },
                    setUserPreferences: ({ splitViewEnabled }: { splitViewEnabled: boolean }) => {
                        state.splitViewEnabled = splitViewEnabled;
                    },
                };
            },
        },
    };
});

const agents = ["claude", "codex", "gemini"].map((agentKey) => {
    return { agentKey, agentLabel: agentKey };
});
const pick = { account: { epoch: 0, userId: "me" }, agents, deviceId: "d1", deviceName: "Laptop", folderId: "f1", folderLabel: "repo" };

const composer = { isStillHere: vi.fn(() => true), onAllSent: vi.fn() };
const NEW_CHAT = { isNewThread: true, isTextMode: true };
const render = (options = NEW_CHAT) => renderHook(() => useFanOutSend(options));
const send = async (text = "fix it") => {
    const { result } = render();

    await act(async () => {
        await result.current.send(text, "sharedPrompt", composer);
    });
};
const sentTo = (): { agentKey: string; clientId: string; fanOutId: string }[] =>
    state.start.mock.calls.map(([input]) => input as { agentKey: string; clientId: string; fanOutId: string });

beforeEach(() => {
    vi.clearAllMocks();
    state.isDesktop = true;
    state.newChatsTemporary = false;
    state.refuse.clear();
    state.splitViewEnabled = true;
    state.userId = "me";
    composer.isStillHere.mockReturnValue(true);
    state.start.mockImplementation(async ({ agentKey }: { agentKey: string }) => {
        if (state.refuse.has(agentKey)) {
            throw Object.assign(new Error("offline"), { code: "BAD_REQUEST", data: { code: "HOST_START_OFFLINE" } });
        }

        return { started: true, threadId: `t-${agentKey}` };
    });
    useFanOutStore.setState({ active: undefined, attempt: undefined, isPicking: false, pick });
});

describe(useFanOutSend, () => {
    it("starts each agent with the message under one id, empties the draft before a chat opens, and shows the chats side by side", async () => {
        composer.onAllSent.mockImplementationOnce(() => expect(state.navigate).not.toHaveBeenCalled());
        await send();

        expect(sentTo()).toMatchObject(
            agents.map(({ agentKey }) => {
                return { agentKey, deviceId: "d1", draftFrom: "sharedPrompt", folderId: "f1", text: "fix it" };
            }),
        );
        expect(new Set(sentTo().map(({ fanOutId }) => fanOutId)).size).toBe(1);
        expect(new Set(sentTo().map(({ clientId }) => clientId)).size).toBe(3);
        expect(composer.onAllSent).toHaveBeenCalledTimes(1);
        expect(state.navigate).toHaveBeenCalledWith({ params: { threadId: "t-claude" }, to: "/chat/$threadId" });
        expect(state.openBeside.mock.calls).toStrictEqual([
            ["t-codex", "t-claude"],
            ["t-gemini", "t-codex"],
        ]);
        expect(useFanOutStore.getState()).toMatchObject({ active: undefined, attempt: undefined, pick: undefined });
    });

    it("keeps the draft for the agents that were not started, says which and why, and sends it again to them alone under the same ids", async () => {
        state.refuse.add("codex");
        await send();

        expect(composer.onAllSent).not.toHaveBeenCalled();
        expect(state.showError).toHaveBeenCalledWith(expect.stringContaining("codex: Your computer is offline"), expect.anything());
        expect(useFanOutStore.getState().pick?.agents).toStrictEqual([agents[1]]);

        const first = sentTo().find(({ agentKey }) => agentKey === "codex");

        state.start.mockClear();
        state.refuse.clear();
        await send();

        expect(sentTo()).toMatchObject([{ agentKey: "codex", clientId: first?.clientId, fanOutId: first?.fanOutId }]);
        expect(composer.onAllSent).toHaveBeenCalledTimes(1);
    });

    it("is another send, under other ids, once the words were changed", async () => {
        state.refuse.add("codex");
        await send();

        const first = sentTo().find(({ agentKey }) => agentKey === "codex");

        state.start.mockClear();
        await send("fix it, please");

        expect(sentTo()[0]?.clientId).not.toBe(first?.clientId);
        expect(sentTo()[0]?.fanOutId).not.toBe(first?.fanOutId);
    });

    it("opens nothing for somebody who went to another chat meanwhile, and leaves the draft", async () => {
        composer.isStillHere.mockReturnValue(false);
        await send();

        expect(state.navigate).not.toHaveBeenCalled();
        expect(composer.onAllSent).not.toHaveBeenCalled();
        expect(state.showInfo).toHaveBeenCalledWith(expect.stringContaining("in your chat list"), expect.anything());
    });

    it("says and opens nothing once another account is signed in", async () => {
        state.start.mockImplementation(async () => {
            state.userId = "somebody-else";

            return { started: true, threadId: "t1" };
        });
        await send();

        expect(state.start).toHaveBeenCalledTimes(1);
        expect(state.navigate).not.toHaveBeenCalled();
        expect(state.showInfo).not.toHaveBeenCalled();
        expect(composer.onAllSent).not.toHaveBeenCalled();
    });

    it("turns the split view on only when the person asks for it, and names the list where there is no room", async () => {
        state.splitViewEnabled = false;
        await send();

        expect(state.openBeside).not.toHaveBeenCalled();

        const [, options] = state.showInfo.mock.calls[0] as [string, { action: { onClick: () => void } }];

        await act(async () => options.action.onClick());
        expect(state.splitViewEnabled).toBe(true);
        expect(state.openBeside).toHaveBeenCalled();

        state.showInfo.mockClear();
        state.openBeside.mockResolvedValueOnce("full");
        act(() => useFanOutStore.setState({ pick }));
        await send();
        expect(state.showInfo).toHaveBeenCalledWith("The other chats are in your chat list.", { id: "fan-out-open" });
    });

    it("refuses files, linked chats and a message longer than an agent takes, before anything is sent", () => {
        const { result } = render();

        expect(result.current.refuses({ hasFiles: true, text: "x" })).toBe(true);
        expect(result.current.refuses({ hasFiles: false, text: "x".repeat(30_001) })).toBe(true);
        expect(result.current.refuses({ hasFiles: false, text: "x" })).toBe(false);
    });

    it("has no agents for a temporary chat, another mode, an existing chat or another account", () => {
        const picked = (options?: { isNewThread: boolean; isTextMode: boolean }) => render(options).result.current.pick;

        expect(picked()).toBe(pick);
        expect(picked({ isNewThread: false, isTextMode: true })).toBeUndefined();
        expect(picked({ isNewThread: true, isTextMode: false })).toBeUndefined();

        state.newChatsTemporary = true;
        expect(picked()).toBeUndefined();

        state.newChatsTemporary = false;
        state.userId = "somebody-else";
        expect(picked()).toBeUndefined();
    });
});
