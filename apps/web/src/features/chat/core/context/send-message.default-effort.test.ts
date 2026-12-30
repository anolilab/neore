/** A new chat on a saved default that is a retired, always reasoning model starts with medium effort, or its successor would not think. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "../stores/chat-ui-store";
import { useModelStore } from "../stores/model-store";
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
        model: "openai/gpt-5.1",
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
        texts: { bannedContent: () => "", guestNoteNotLocal: () => "", localTextOnly: () => "", ownerRequestOpen: () => "", sessionNotReady: () => "" },
        threadDataRef: { current: undefined },
        threadId: undefined,
        turnRef: { current: 1 },
        ...overrides,
    }) as unknown as SendMessageEnv;

const sentBody = (): Record<string, unknown> => JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;

beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    useChatUIStore.getState().reset();
    useModelStore.getState().setPendingSettings(undefined);
    useModelStore.getState().resetForNewThread(undefined);
    useModelStore.getState().setActualDefaultModel("openai/gpt-5.1", 50);
});

afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
});

describe("the first send of a new chat", () => {
    it("asks for the effort of the saved default", async () => {
        await runSendMessage(makeEnv(), "hello", []);

        expect(sentBody()).toMatchObject({ model: "openai/gpt-5.1", reasoningEffort: 50 });
    });

    it("lets an effort set in the composer stand", async () => {
        await runSendMessage(
            makeEnv({
                getPendingSettingsFromStore: () => {
                    return { reasoningEffort: 100 };
                },
            }),
            "hello",
            [],
        );

        expect(sentBody()).toMatchObject({ reasoningEffort: 100 });
    });

    it.each([
        [
            "a model picked for this chat",
            () => {
                useModelStore.getState().setSelectedModel("openai/gpt-5.1", undefined);
            },
            {},
        ],
        [
            "Auto",
            () => {},
            {
                getPendingSettingsFromStore: () => {
                    return { autoModel: true };
                },
            },
        ],
        ["another model", () => {}, { model: "openai/gpt-5" }],
    ])("asks for none with %s", async (_name, arrange, overrides) => {
        arrange();
        await runSendMessage(makeEnv(overrides), "hello", []);

        expect(sentBody()).not.toHaveProperty("reasoningEffort");
    });
});
