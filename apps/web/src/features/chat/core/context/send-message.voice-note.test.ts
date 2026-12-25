/** A voice note goes out as its uploaded file with its words beside it, so a model that cannot hear is not sent nothing. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PendingAttachment } from "../stores/chat-ui-store";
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
    useModelStore.getState().setComposerMode("text", "t-1");
});

afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
});

const note: PendingAttachment = {
    file: new File(["sound"], "voice-note.wav", { type: "audio/wav" }),
    fileId: "file-note",
    id: "a1",
    name: "voice-note.wav",
    status: "complete",
    type: "file",
    voiceNote: { transcript: "Move the review to Thursday" },
};

describe("runSendMessage with a voice note", () => {
    it("sends the recording's id and its transcript, and no typed text the person did not type", async () => {
        await runSendMessage(makeEnv(), "", [note]);

        expect(sentBody()).toMatchObject({ fileIds: ["file-note"], prompt: "", voiceTranscript: "Move the review to Thursday" });
    });

    it("sends no transcript without a note", async () => {
        await runSendMessage(makeEnv(), "hello", [{ ...note, voiceNote: undefined }]);

        expect(sentBody()).not.toHaveProperty("voiceTranscript");
    });

    it("gives the note back with its words when the send fails", async () => {
        fetchMock.mockResolvedValueOnce(Response.json({ error: "down" }, { status: 500 }));

        await runSendMessage(makeEnv(), "", [note]);

        expect(useChatUIStore.getState().composerAttachments).toStrictEqual([note]);
    });
});
