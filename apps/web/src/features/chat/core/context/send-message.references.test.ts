/**
 * An image send carries the composer's references as the server reads them: each one's id and URL, in the order they were
 * attached, a gallery tick (`msg:<message>:<n>`) beside a picker's (`file:<id>`).
 */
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
        texts: { bannedContent: () => "", guestNoteNotLocal: () => "", localTextOnly: () => "", ownerRequestOpen: () => "", sessionNotReady: () => "" },
        threadDataRef: { current: undefined },
        threadId: "t-1",
        turnRef: { current: 1 },
        ...overrides,
    }) as unknown as SendMessageEnv;

const sentBody = (): Record<string, unknown> => JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;

beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    useChatUIStore.getState().reset();
    useModelStore.getState().setComposerMode("image", "t-1");
});

afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
});

describe("runSendMessage in image mode with references", () => {
    it("sends the attached references' ids and URLs in the order they were attached", async () => {
        useChatUIStore.getState().setAttachedReferences([
            { id: "msg:m2:1", mimeType: "image/png", url: "https://x.test/second.png" },
            { id: "file:abc", mimeType: "image/png", url: "https://x.test/picked.png" },
            { id: "msg:m1:0", mimeType: "image/webp", url: "https://x.test/first.png" },
        ]);

        await runSendMessage(makeEnv(), "a red kite");

        expect(sentBody()).toMatchObject({
            mode: "image",
            referenceIds: ["msg:m2:1", "file:abc", "msg:m1:0"],
            referenceImages: ["https://x.test/second.png", "https://x.test/picked.png", "https://x.test/first.png"],
        });
    });

    it("sends no reference fields when none is attached", async () => {
        await runSendMessage(makeEnv(), "a red kite");

        expect(sentBody()).not.toHaveProperty("referenceIds");
        expect(sentBody()).not.toHaveProperty("referenceImages");
    });
});
