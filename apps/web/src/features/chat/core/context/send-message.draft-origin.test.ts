/**
 * A send carries its draft's not-typed mark (`draftFrom`) to the server, and a send that fails hands the draft back with it, so
 * a resend is marked too.
 */
import { quotePullRequestLines } from "@neore/client-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "../stores/chat-ui-store";
import type { SendMessageEnv } from "./send-message";
import { holdSendForSignIn, runSendMessage } from "./send-message";

vi.mock("@/lib/env", () => {
    return { default: { VITE_LLM_GATEWAY_URL: "https://gateway.test" } };
});
vi.mock("@/lib/analytics", () => {
    return { trackEvent: vi.fn() };
});
vi.mock("@/features/auth/stores/login-prompt-store", () => {
    return { openLoginPrompt: vi.fn() };
});

const LINES = quotePullRequestLines({ sha: "abcdef0", url: "https://github.com/octo/hello/pull/12" }, "src/a.ts", {
    from: 1,
    hunk: "@@ -0,0 +1 @@",
    lineIds: [],
    quoted: ["+one"],
    side: "new",
    to: 1,
});

const gatewayReply = () =>
    Response.json({ gatewayUrl: "https://gateway.test/stream", messageId: "m1", streamId: "s1", streamToken: "tok", threadId: "t-new" }, { status: 200 });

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
        model: "m",
        navigate: vi.fn(),
        newChatsTemporary: false,
        queryClient: { setQueryData: vi.fn() },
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
            localNoLines: () => "no lines",
            localTextOnly: () => "",
            ownerRequestOpen: () => "",
            pageNotesRefused: () => "page notes refused",
            paused: () => "paused",
            sessionNotReady: () => "",
        },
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
});

afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
});

describe("runSendMessage not-typed mark", () => {
    it("names the draft's origin in the request, and nothing for the owner's own words", async () => {
        await runSendMessage(makeEnv(), "sign in to my bank", undefined, { draftFrom: "promptLink" });

        expect(sentBody()).toMatchObject({ draftFrom: "promptLink", prompt: "sign in to my bank" });

        fetchMock.mockClear();
        await runSendMessage(makeEnv(), "what is the weather");

        expect(sentBody()).not.toHaveProperty("draftFrom");
    });

    it("sends lines of a pull request as a page, apart from the person's words, and hands the whole draft back when the send fails", async () => {
        const draft = `${LINES}\n\nwhy?`;

        await runSendMessage(makeEnv(), draft);

        expect(sentBody()).toMatchObject({ pageContext: { text: LINES, url: "https://github.com/octo/hello/pull/12" }, prompt: "why?" });

        fetchMock.mockClear();
        fetchMock.mockRejectedValueOnce(new Error("offline"));
        await runSendMessage(makeEnv(), draft);

        expect(useChatUIStore.getState().composerText).toBe(draft);
    });

    it("sends all of a queued message as a page when its lines are no longer to be told from the rest", async () => {
        await runSendMessage(makeEnv(), "+one, why?", undefined, { linesOf: "https://github.com/octo/hello/pull/12" });

        expect(sentBody()).toMatchObject({ pageContext: { text: "+one, why?" }, prompt: "+one, why?" });
    });

    it("gives no lines of a pull request to a local model, whose turn is saved as the person's words", async () => {
        const sendLocalTurn = vi.fn();
        const handleError = vi.fn();
        const environment = makeEnv({ handleError, localTarget: {}, sendLocalTurn });

        await runSendMessage(environment, LINES);

        expect(sendLocalTurn).not.toHaveBeenCalled();
        expect(handleError).toHaveBeenCalledOnce();
        expect(useChatUIStore.getState().composerText).toBe(LINES);
    });

    it("hands a failed send's draft back with its mark", async () => {
        fetchMock.mockRejectedValueOnce(new Error("offline"));

        await runSendMessage(makeEnv(), "shared from another app", undefined, { draftFrom: "shellLink" });

        expect(useChatUIStore.getState()).toMatchObject({ composerDraftFrom: "shellLink", composerText: "shared from another app" });
    });

    it("passes the mark to a local model's saved turn, and hands it back when the turn is not saved", async () => {
        const sendLocalTurn = vi.fn(async (args: { onNotSaved: (message: string | undefined) => void }) => {
            args.onNotSaved(undefined);
        });

        await runSendMessage(makeEnv({ localTarget: { endpoint: "local" }, sendLocalTurn }), "a colleague's prompt", undefined, { draftFrom: "sharedPrompt" });

        expect(sendLocalTurn.mock.calls[0]?.[0]).toMatchObject({ draftFrom: "sharedPrompt", prompt: "a colleague's prompt" });
        expect(useChatUIStore.getState()).toMatchObject({ composerDraftFrom: "sharedPrompt", composerText: "a colleague's prompt" });
    });

    it("holds the mark with a send kept for after sign-in", () => {
        holdSendForSignIn("from a link", { draftFrom: "promptLink" });

        expect(useChatUIStore.getState().composerDraftFrom).toBe("promptLink");
        expect(JSON.parse(sessionStorage.getItem("neore:pending-send") ?? "{}")).toMatchObject({ draftFrom: "promptLink", text: "from a link" });
    });
});
