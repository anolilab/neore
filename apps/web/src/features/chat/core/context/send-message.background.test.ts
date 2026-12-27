/**
 * A queued message sent while its chat is not on screen (`options.background`, from the tab-wide sender) is the composer's own send
 * with the composer left alone: it carries what the composer's send carries (its files, a voice note's words, the chat's pinned
 * goal), and touches nothing of the draft, the armed goal, the unsent settings or the notices of the chat that IS on screen. A refusal or
 * a failure comes back in the outcome, never as a draft handed back or a banner.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useGoalComposer } from "@/features/chat/goal/goal-store";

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
vi.mock("@/features/chat/core/hooks/use-pending-send", () => {
    return { holdForSignIn: vi.fn() };
});
vi.mock("@/lib/toast", () => {
    return { showError: vi.fn(), showInfo: vi.fn(), showWarning: vi.fn() };
});

const answer = vi.hoisted(() => {
    return { body: undefined as Record<string, unknown> | undefined, status: 200 };
});

const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => {
    if (answer.status !== 200) {
        return Response.json(answer.body ?? { error: "boom", message: "The server said no" }, { status: answer.status });
    }

    return Response.json(
        { contentType: "text", gatewayUrl: "https://gateway.test/stream", messageId: "m1", streamId: "s1", streamToken: "tok", threadId: "t-1" },
        { status: 200 },
    );
});

const handleError = vi.fn();
const setError = vi.fn();
const getChangedSettings = vi.fn(() => {
    return { model: "changed-in-the-composer-on-screen" };
});

const PIN_OPTIONS = { queryKey: ["pin"] };

const makeEnv = (): SendMessageEnv =>
    ({
        authGate: { isReady: () => true, wait: async () => true },
        authHeader: () => {
            return {};
        },
        crpc: { chat: { goals: { functions: { getPinnedGoal: { queryOptions: () => PIN_OPTIONS } } } } },
        defaultLanguage: "en",
        getChangedSettings,
        getPendingSettingsFromStore: () => null,
        handleError,
        isMountedRef: { current: false },
        kickOffMedia: vi.fn(),
        localTarget: undefined,
        lunora: { mutation: vi.fn() },
        messagesRef: { current: [] },
        model: "chat/model",
        navigate: vi.fn(),
        newChatsTemporary: false,
        pinnedGoalAllowed: true,
        queryClient: {
            ensureQueryData: vi.fn(async () => {
                return { maxRounds: 4, text: "ship the thing" };
            }),
            setQueryData: vi.fn(),
        },
        refetchSession: vi.fn(),
        sendLocalTurn: vi.fn(),
        setError,
        setGatewayInfo: vi.fn(),
        setIsRegenerating: vi.fn(),
        setOptimisticMessages: vi.fn(),
        setTransitioningMessage: vi.fn(),
        startTurn: () => 0,
        streamingMessageRef: { current: null },
        texts: { sendInProgress: () => "still being sent" },
        threadDataRef: { current: { model: "chat/model" } },
        threadId: "t-1",
        turnRef: { current: 0 },
    }) as unknown as SendMessageEnv;

const sentBody = (): Record<string, unknown> => JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;

const uploaded: PendingAttachment = {
    file: new File([], "notes.png", { type: "image/png" }),
    fileId: "file-1",
    id: "restored-0-file-1",
    name: "notes.png",
    status: "complete",
    type: "image",
    voiceNote: { isCut: false, transcript: "and the second part" },
};

beforeEach(() => {
    answer.body = undefined;
    answer.status = 200;
    fetchMock.mockClear();
    handleError.mockClear();
    setError.mockClear();
    getChangedSettings.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    useChatUIStore.getState().reset();
    useModelStore.getState().resetGenerationSettings();
    useModelStore.getState().setComposerMode("text", "t-1");
    useChatUIStore.getState().setComposerText("the chat on screen's draft");
    useGoalComposer.setState({ enabled: true, maxRounds: 9 });
});

afterEach(() => {
    vi.unstubAllGlobals();
    useGoalComposer.setState({ enabled: false });
    sessionStorage.clear();
});

describe("a queued message sent while its chat is off screen", () => {
    it("carries its files, its voice note's words and the chat's pinned goal, as the composer's send does", async () => {
        const outcome = await runSendMessage(makeEnv(), "next question", [uploaded], { background: true, model: "picked/model" });

        expect(outcome.started).toBe(true);
        expect(sentBody()).toMatchObject({
            fileIds: ["file-1"],
            goal: { maxRounds: 4, text: "ship the thing" },
            mode: "text",
            model: "picked/model",
            prompt: "next question",
            threadId: "t-1",
            voiceTranscript: "and the second part",
        });
    });

    it("reads the person's composer-wide choices as the composer does: search mode, research depth and MCP servers are theirs, not a chat's", async () => {
        useModelStore.getState().setSearchMode("web");
        useModelStore.getState().setResearchDepth("thorough");
        useModelStore.getState().setMCPServerNames(["docs"]);

        await runSendMessage(makeEnv(), "next question", undefined, { background: true });

        expect(sentBody()).toMatchObject({ language: "en", mcpServerNames: ["docs"], researchDepth: "thorough", searchMode: "web" });
    });

    it("leaves the composer on screen alone: its draft, its armed goal, its unsent settings", async () => {
        await runSendMessage(makeEnv(), "next question", undefined, { background: true });

        expect(useChatUIStore.getState().composerText).toBe("the chat on screen's draft");
        // The armed goal is the chat on screen's: not read for this send (the chat's pin applies) and not spent by it.
        expect(useGoalComposer.getState().enabled).toBe(true);
        expect(sentBody()).toMatchObject({ goal: { maxRounds: 4, text: "ship the thing" } });
        expect(getChangedSettings).not.toHaveBeenCalled();
        expect(sentBody()).not.toHaveProperty("model", "changed-in-the-composer-on-screen");
    });

    it("reports a failure in the outcome: no banner, no draft handed back to the composer on screen", async () => {
        answer.status = 500;

        const outcome = await runSendMessage(makeEnv(), "next question", undefined, { background: true });

        expect(outcome.started).toBe(false);
        expect(outcome.failure).toBeTruthy();
        expect(handleError).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toBe("the chat on screen's draft");
    });

    it("reports a send still being taken in as such when its caller keeps it queued: no error, no draft handed back", async () => {
        answer.status = 409;
        answer.body = { error: "CHAT_START_IN_PROGRESS", message: "This message is still being sent." };

        const background = await runSendMessage(makeEnv(), "next question", undefined, {
            background: true,
            clientMessageId: "queued-1",
            keepWhenInProgress: true,
        });

        expect(background).toMatchObject({ inProgress: true, started: false });
        expect(background.failure).toBeUndefined();

        const composer = await runSendMessage(makeEnv(), "next question", undefined, { clientMessageId: "queued-1", keepWhenInProgress: true });

        expect(composer).toMatchObject({ inProgress: true, started: false });
        expect(handleError).not.toHaveBeenCalled();
    });

    it("still reports it as an error in the app's words when the caller does not keep the message", async () => {
        answer.status = 409;
        answer.body = { error: "CHAT_START_IN_PROGRESS", message: "This message is still being sent." };

        const outcome = await runSendMessage(makeEnv(), "next question", undefined, { background: true, clientMessageId: "offer-1" });

        expect(outcome).toMatchObject({ failure: "still being sent", started: false });
        expect(outcome.inProgress).toBeUndefined();
    });

    it("reports a refusal, and shows no notice on the composer on screen", async () => {
        answer.status = 400;
        answer.body = { bannedWords: ["x"], error: "BANNED_CONTENT", message: "no" };

        const outcome = await runSendMessage(makeEnv(), "next question", undefined, { background: true });

        expect(outcome).toMatchObject({ refused: true, started: false });
        expect(useChatUIStore.getState().composerBannedContent).toBeNull();
        expect(useChatUIStore.getState().composerText).toBe("the chat on screen's draft");
    });
});
