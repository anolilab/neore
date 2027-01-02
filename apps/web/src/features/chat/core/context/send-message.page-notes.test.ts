/**
 * A send with a note on a place of a page carries the page's words as the page context, and is refused where they would be dropped.
 */
import { quotePullRequestLines } from "@neore/client-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "../stores/chat-ui-store";
import { useModelStore } from "../stores/model-store";
import { clearPromptQueues } from "../stores/prompt-queue-session";
import { fromStoredAttachment, toStoredAttachment } from "../stores/prompt-queue-store";
import { samplePageNote } from "../utils/page-note.test-kit";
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

const sentBody = (): Record<string, unknown> => JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;

/** A note's picture as it is kept, queued or stored. */
const noted = () => [
    fromStoredAttachment({ fileId: "file-1", kind: "image", mediaType: "image/jpeg", name: "page-note-1.jpg", pageNote: samplePageNote(1), size: 10 }, 0),
];

beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    useChatUIStore.getState().reset();
    useModelStore.getState().setComposerMode("text", "t-1");
});

afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
    clearPromptQueues();
});

describe("a send with a note on a page", () => {
    it("carries the page's words as the page context beside the picture, also after it was kept", async () => {
        const [attachment] = noted();
        const kept = toStoredAttachment(attachment as never);

        await runSendMessage(makeEnv(), "1. Too close", [fromStoredAttachment(kept as never, 0)]);

        expect(sentBody()).toMatchObject({
            fileIds: ["file-1"],
            pageContext: { title: "Cart", url: "https://shop.example/cart", text: expect.stringContaining("Picture 1 (page-note-1.jpg)") },
            prompt: "1. Too close",
        });
    });

    it("sends lines of a pull request that stand in the text in the same page, and loses neither", async () => {
        const quote = quotePullRequestLines({ sha: "abcdef0", url: "https://github.com/octo/hello/pull/12" }, "src/a.ts", {
            from: 1,
            hunk: "@@ -0,0 +1 @@",
            lineIds: [],
            quoted: ["+one"],
            side: "new",
            to: 1,
        });

        await runSendMessage(makeEnv(), `${quote}\n\n1. Too close`, noted());

        const { pageContext, prompt } = sentBody() as { pageContext: { text: string }; prompt: string };

        expect(prompt).toBe("1. Too close");
        expect(pageContext.text).toContain(quote);
        expect(pageContext.text).toContain("Picture 1 (page-note-1.jpg)");
    });

    it("has no page context without one", async () => {
        await runSendMessage(makeEnv(), "hello", []);

        expect(sentBody()).not.toHaveProperty("pageContext");
    });

    it.each(["image", "video"] as const)("is refused once the composer makes %s", async (mode) => {
        useModelStore.getState().setComposerMode(mode, "t-1");

        const env = makeEnv();

        await runSendMessage(env, "1. Too close", noted());

        expect(fetchMock).not.toHaveBeenCalled();
        expect(env.setIsRegenerating).toHaveBeenLastCalledWith(false);
    });

    it("is refused in a chat that keeps no history", async () => {
        await runSendMessage(makeEnv({ threadDataRef: { current: { _id: "t-1", statelessMode: true } } }), "1. Too close", noted());

        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("is not given to a local model, which would get the picture without the words", async () => {
        const sendLocalTurn = vi.fn(async () => {});

        await runSendMessage(makeEnv({ localTarget: { endpoint: "local" }, sendLocalTurn }), "1. Too close", noted());

        expect(sendLocalTurn).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
