/**
 * A queued message edited to another model or search mode sends with them, for that send only: the next send, and the
 * composer's own choice, are as they were.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "../stores/chat-ui-store";
import { useModelStore } from "../stores/model-store";
import { clearPromptQueues } from "../stores/prompt-queue-session";
import { draftKeyOf, keepRecoveredPicks, takeRecoveredPicks } from "../utils/recovered-queue-picks";
import type { SendMessageEnv } from "./send-message";
import { runSendMessage } from "./send-message";

vi.mock("@/lib/env", () => {
    return { default: { VITE_LLM_GATEWAY_URL: "https://gateway.test" } };
});
vi.mock("@/lib/analytics", () => {
    return { trackEvent: vi.fn() };
});
vi.mock("@/features/auth/stores/login-prompt-store", () => {
    return { openLoginPrompt: vi.fn() };
});

const gatewayReply = () =>
    Response.json({ gatewayUrl: "https://gateway.test/stream", messageId: "m1", streamId: "s1", streamToken: "tok", threadId: "t-1" }, { status: 200 });

const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => gatewayReply());

const makeEnv = (overrides: Record<string, unknown> = {}): SendMessageEnv =>
    ({
        authGate: { isReady: () => true, wait: async () => true },
        authHeader: () => {
            return {};
        },
        crpc: {
            chat: {
                composite: { getThreadWithData: { queryKey: () => ["composite"] } },
                functions: { getThread: { queryKey: () => ["thread"] } },
                goals: {
                    functions: {
                        getPinnedGoal: {
                            queryOptions: () => {
                                return { queryKey: ["goal"] };
                            },
                        },
                    },
                },
            },
        },
        defaultLanguage: "en",
        getChangedSettings: () => null,
        getPendingSettingsFromStore: () => null,
        handleError: vi.fn(),
        isMountedRef: { current: true },
        kickOffMedia: vi.fn(),
        localTarget: undefined,
        lunora: { mutation: vi.fn() },
        messagesRef: { current: [] },
        model: "chat/model",
        navigate: vi.fn(),
        newChatsTemporary: false,
        pinnedGoalAllowed: false,
        queryClient: { ensureQueryData: vi.fn(), setQueryData: vi.fn() },
        refetchSession: vi.fn(),
        sendLocalTurn: vi.fn(),
        setError: vi.fn(),
        setGatewayInfo: vi.fn(),
        setIsRegenerating: vi.fn(),
        setOptimisticMessages: vi.fn(),
        setTransitioningMessage: vi.fn(),
        startTurn: () => 1,
        streamingMessageRef: { current: null },
        texts: {
            bannedContent: () => "",
            guestNoteNotLocal: () => "",
            localTextOnly: () => "",
            ownerRequestOpen: () => "",
            pageNotesRefused: () => "page notes refused",
            paused: () => "paused",
            sessionNotReady: () => "",
        },
        threadDataRef: { current: undefined },
        threadId: "t-1",
        turnRef: { current: 1 },
        ...overrides,
    }) as unknown as SendMessageEnv;

/** The loaded chat a send runs in: a plain hosted text chat, which takes a queued message's picks. */
const THREAD = { _id: "t-1", model: "chat/model" };

const DRAFT = draftKeyOf("dig deeper", []);

const sentBody = (): Record<string, unknown> => JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;

beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    useChatUIStore.getState().reset();
    useModelStore.getState().setSearchMode("chat");
    useModelStore.getState().setComposerMode("text", "t-1");
});

afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
});

describe("runSendMessage with a queued message's own model and search mode", () => {
    it("sends the model and search mode the message was edited to", async () => {
        await runSendMessage(makeEnv(), "dig deeper", undefined, { model: "other/model", searchMode: "academic" });

        expect(sentBody()).toMatchObject({ model: "other/model", prompt: "dig deeper", searchMode: "academic", threadId: "t-1" });
    });

    it("follows the chat's model and the composer's search mode when the message has none", async () => {
        useModelStore.getState().setSearchMode("web");

        await runSendMessage(makeEnv(), "dig deeper", undefined, {});

        expect(sentBody()).toMatchObject({ model: "chat/model", searchMode: "web" });
    });

    it("leaves the composer's search mode as it was, so the next send is not changed by this one", async () => {
        await runSendMessage(makeEnv(), "dig deeper", undefined, { model: "other/model", searchMode: "academic" });

        expect(useModelStore.getState().searchMode).toBe("chat");

        fetchMock.mockClear();
        await runSendMessage(makeEnv(), "and then");

        expect(sentBody()).toMatchObject({ model: "chat/model", searchMode: "chat" });
    });

    it("runs a local model's turn on the chat's model, whatever the message names", async () => {
        const sendLocalTurn = vi.fn(async () => {});
        const localTarget = { endpoint: "local" };

        await runSendMessage(makeEnv({ localTarget, sendLocalTurn }), "dig deeper", undefined, { model: "other/model" });

        expect(fetchMock).not.toHaveBeenCalled();
        expect(sendLocalTurn).toHaveBeenCalledOnce();
    });

    it("runs the recovered draft of a queued send that failed on the picks it was queued with, once", async () => {
        keepRecoveredPicks("t-1", DRAFT, { model: "other/model", searchMode: "academic" });

        await runSendMessage(makeEnv({ threadDataRef: { current: THREAD } }), "dig deeper");

        expect(sentBody()).toMatchObject({ model: "other/model", searchMode: "academic" });
        // Neither the composer's settings nor the next send carry them on.
        expect(useModelStore.getState().searchMode).toBe("chat");

        fetchMock.mockClear();
        await runSendMessage(makeEnv({ threadDataRef: { current: THREAD } }), "dig deeper");

        expect(sentBody()).toMatchObject({ model: "chat/model", searchMode: "chat" });
    });

    it("does not carry recovered picks into a chat that no longer takes them: Auto, or the composer in Audio", async () => {
        keepRecoveredPicks("t-1", DRAFT, { model: "other/model", searchMode: "academic" });

        await runSendMessage(makeEnv({ threadDataRef: { current: { ...THREAD, autoModel: true } } }), "dig deeper");

        expect(sentBody()).toMatchObject({ model: "chat/model", searchMode: "chat" });

        fetchMock.mockClear();
        keepRecoveredPicks("t-1", DRAFT, { model: "other/model", searchMode: "academic" });
        useModelStore.getState().setComposerMode("audio", "t-1");
        await runSendMessage(makeEnv({ threadDataRef: { current: THREAD } }), "dig deeper");

        expect(sentBody()).toMatchObject({ model: "chat/model", searchMode: "chat" });
    });

    it("drops the recovered picks when another text is sent, or another chat sends", async () => {
        keepRecoveredPicks("t-1", DRAFT, { model: "other/model" });

        await runSendMessage(makeEnv(), "something else");

        expect(sentBody()).toMatchObject({ model: "chat/model" });

        fetchMock.mockClear();
        await runSendMessage(makeEnv(), "something else");
        keepRecoveredPicks("t-2", DRAFT, { model: "other/model" });
        fetchMock.mockClear();
        await runSendMessage(makeEnv(), "dig deeper");

        expect(sentBody()).toMatchObject({ model: "chat/model" });
    });

    it("drops a pick that reached the request under a chat that has turned on Auto while the session was awaited", async () => {
        const threadDataRef = { current: THREAD as Record<string, unknown> };
        const authGate = {
            isReady: () => false,
            wait: async () => {
                threadDataRef.current = { ...THREAD, autoModel: true };

                return true;
            },
        };

        await runSendMessage(makeEnv({ authGate, threadDataRef }), "dig deeper", undefined, { model: "other/model", searchMode: "academic" });

        expect(sentBody()).toMatchObject({ model: "chat/model", searchMode: "chat" });
    });

    it("keeps the picks again when the resubmitted draft fails too, so a second retry still runs on them", async () => {
        keepRecoveredPicks("t-1", DRAFT, { model: "other/model", searchMode: "academic" });
        useChatUIStore.setState({ composerAttachments: [], composerText: "dig deeper" });
        fetchMock.mockRejectedValueOnce(new Error("offline"));

        await runSendMessage(makeEnv({ threadDataRef: { current: THREAD } }), "dig deeper");

        expect(takeRecoveredPicks("t-1", DRAFT)).toEqual({ model: "other/model", searchMode: "academic" });
    });

    it("keeps no picks for a failed send whose draft is not the one in the composer", async () => {
        // The person types a newer draft while the request is out; the failed one is not handed back over it.
        fetchMock.mockImplementationOnce(async () => {
            useChatUIStore.setState({ composerAttachments: [], composerText: "a newer draft" });

            throw new Error("offline");
        });

        await runSendMessage(makeEnv({ threadDataRef: { current: THREAD } }), "dig deeper", undefined, { model: "other/model" });

        expect(takeRecoveredPicks("t-1", DRAFT)).toEqual({});
    });

    it("keeps nothing for a send that fails after the session ended, and no picks reach the next account's matching send", async () => {
        useChatUIStore.setState({ composerAttachments: [], composerText: "dig deeper" });
        // The account switches while the request is out; the request then fails.
        fetchMock.mockImplementationOnce(async () => {
            clearPromptQueues();

            throw new Error("offline");
        });

        await runSendMessage(makeEnv({ threadDataRef: { current: THREAD } }), "dig deeper", undefined, { model: "other/model", searchMode: "academic" });

        expect(takeRecoveredPicks("t-1", DRAFT)).toEqual({});
    });
});
