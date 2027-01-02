/**
 * A media run started from the preview dialog ("Run again", "Edit and run") goes through the composer's own send, with what it carries
 * (`options.media`) used INSTEAD of what the stores hold, and without touching the composer: its draft, its references, its image
 * settings and its submit guard stay as they were, a failure is reported in the outcome (no draft to hand back, no chat banner), and a
 * held sign-in never writes the prompt into the composer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openLoginPrompt } from "@/features/auth/stores/login-prompt-store";

import { useChatUIStore } from "../stores/chat-ui-store";
import { useModelStore } from "../stores/model-store";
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
vi.mock("@/features/chat/core/hooks/use-pending-send", () => {
    return { holdForSignIn: vi.fn() };
});

const answer = vi.hoisted(() => {
    return { body: undefined as Record<string, unknown> | undefined, status: 200 };
});

const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => {
    if (answer.status !== 200) {
        return Response.json(answer.body ?? { error: "boom", message: "The server said no" }, { status: answer.status });
    }

    return Response.json(
        {
            contentType: "image",
            gatewayUrl: "https://gateway.test/stream",
            messageId: "m1",
            streamId: "s1",
            streamToken: "tok",
            streamingConfig: { contentType: "image", model: "img" },
            threadId: "t-1",
        },
        { status: 200 },
    );
});

const handleError = vi.fn();
const setError = vi.fn();
const kickOffMedia = vi.fn();

const makeEnv = (): SendMessageEnv =>
    ({
        authGate: { isReady: () => true, wait: async () => true },
        authHeader: () => {
            return {};
        },
        crpc: { chat: { composite: { getThreadWithData: { queryKey: () => ["composite"] } }, functions: { getThread: { queryKey: () => ["thread"] } } } },
        defaultLanguage: "en",
        getChangedSettings: () => null,
        getPendingSettingsFromStore: () => null,
        handleError,
        isMountedRef: { current: true },
        kickOffMedia,
        localTarget: undefined,
        lunora: { mutation: vi.fn() },
        messagesRef: { current: [] },
        model: "img",
        navigate: vi.fn(),
        newChatsTemporary: false,
        pinnedGoalAllowed: false,
        queryClient: { ensureQueryData: vi.fn(), setQueryData: vi.fn() },
        refetchSession: vi.fn(),
        sendLocalTurn: vi.fn(),
        setError,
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
            mediaRunNotSent: () => "not started",
            ownerRequestOpen: () => "",
            pageNotesRefused: () => "page notes refused",
            sessionNotReady: () => "",
        },
        threadDataRef: { current: undefined },
        threadId: "t-1",
        turnRef: { current: 1 },
    }) as unknown as SendMessageEnv;

const sentBody = (): Record<string, unknown> => JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;

const COMPOSER_REFERENCE = { id: "msg:composer:0", mimeType: "image/png", url: "https://x.test/composer.png" };
const DIALOG_REFERENCE = { id: "msg:dialog:1", mimeType: "image/png", url: "https://x.test/dialog.png" };
const COMPOSER_IMAGE = { aspectRatio: "1:1", numImages: 3, quality: "standard" } as const;
const DIALOG_IMAGE = { aspectRatio: "16:9", numImages: 2, quality: "hd", style: "anime" } as const;

beforeEach(() => {
    answer.body = undefined;
    answer.status = 200;
    fetchMock.mockClear();
    handleError.mockClear();
    setError.mockClear();
    kickOffMedia.mockClear();
    vi.mocked(openLoginPrompt).mockClear();
    vi.stubGlobal("fetch", fetchMock);
    useChatUIStore.getState().reset();
    useModelStore.getState().resetGenerationSettings();
    useModelStore.getState().setComposerMode("image", "t-1");
    useModelStore.getState().setImageSettings({ ...COMPOSER_IMAGE });
    useChatUIStore.getState().setComposerText("a half-written thought");
    useChatUIStore.getState().setAttachedReferences([COMPOSER_REFERENCE]);
});

afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
});

describe("a media run that is not the composer's send", () => {
    it("sends its own prompt, settings and references, and leaves the composer's draft, settings and ticked references as they were", async () => {
        const outcome = await runSendMessage(makeEnv(), "a red kite", undefined, {
            media: { imageSettings: { ...DIALOG_IMAGE }, references: [DIALOG_REFERENCE], mode: "image" as const, videoSettings: undefined },
        });

        expect(outcome.started).toBe(true);
        expect(sentBody()).toMatchObject({
            imageSize: "16:9",
            mode: "image",
            numImages: 2,
            prompt: "a red kite",
            quality: "hd",
            referenceIds: ["msg:dialog:1"],
            referenceImages: ["https://x.test/dialog.png"],
            style: "anime",
        });
        expect(useChatUIStore.getState().composerText).toBe("a half-written thought");
        expect(useChatUIStore.getState().attachedReferences).toEqual([COMPOSER_REFERENCE]);
        expect(useModelStore.getState().imageSettings).toMatchObject(COMPOSER_IMAGE);
        expect(kickOffMedia).toHaveBeenCalledOnce();
    });

    it("generates with the tile's own model when it carries one, not the chat's, and with the chat's when it carries none", async () => {
        await runSendMessage(makeEnv(), "a red kite", undefined, {
            media: { imageSettings: { ...DIALOG_IMAGE }, model: "tile/model", references: [], mode: "image" as const, videoSettings: undefined },
        });
        await runSendMessage(makeEnv(), "a red kite", undefined, {
            media: { imageSettings: { ...DIALOG_IMAGE }, references: [], mode: "image" as const, videoSettings: undefined },
        });

        const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);

        expect(bodies[0]).toMatchObject({ model: "tile/model" });
        expect(bodies[1]).toMatchObject({ model: "img" });
    });

    it.each(["text", "video"] as const)(
        "goes out in its own mode when the composer was switched to %s while it waited in the queue: the body has the run's mode, settings and references",
        async (composerMode) => {
            useModelStore.getState().setComposerMode(composerMode, "t-1");

            await runSendMessage(makeEnv(), "a red kite", undefined, {
                media: {
                    imageSettings: { ...DIALOG_IMAGE },
                    mode: "image" as const,
                    model: "tile/model",
                    references: [DIALOG_REFERENCE],
                    videoSettings: undefined,
                },
            });

            expect(sentBody()).toMatchObject({
                imageSize: "16:9",
                mode: "image",
                model: "tile/model",
                numImages: 2,
                referenceIds: ["msg:dialog:1"],
                referenceImages: ["https://x.test/dialog.png"],
            });
            expect(sentBody()).not.toHaveProperty("duration");
        },
    );

    it("sends a video run in the video mode, with its video settings, whatever the composer is in", async () => {
        useModelStore.getState().setComposerMode("text", "t-1");

        await runSendMessage(makeEnv(), "a red kite", undefined, {
            media: { imageSettings: undefined, mode: "video" as const, references: [], videoSettings: { aspectRatio: "9:16", duration: 8 } },
        });

        expect(sentBody()).toMatchObject({ duration: 8, imageSize: "9:16", mode: "video" });
        expect(sentBody()).not.toHaveProperty("numImages");
    });

    it("sends no references when it carries none, even with some ticked in the composer", async () => {
        await runSendMessage(makeEnv(), "a red kite", undefined, {
            media: { imageSettings: { ...DIALOG_IMAGE }, references: [], mode: "image" as const, videoSettings: undefined },
        });

        expect(sentBody()).not.toHaveProperty("referenceIds");
        expect(useChatUIStore.getState().attachedReferences).toEqual([COMPOSER_REFERENCE]);
    });

    it("never fills in what it does not carry from the composer: a run with no image settings sends none", async () => {
        await runSendMessage(makeEnv(), "a red kite", undefined, {
            media: { imageSettings: undefined, references: [], mode: "image" as const, videoSettings: undefined },
        });

        expect(sentBody()).not.toHaveProperty("numImages");
        expect(sentBody()).not.toHaveProperty("imageSize");
        expect(sentBody()).not.toHaveProperty("referenceIds");
    });

    it("leaves the composer's submit guard to the composer: it neither sets nor clears it", async () => {
        useChatUIStore.getState().setIsSubmitting(true);

        await runSendMessage(makeEnv(), "a red kite", undefined, {
            media: { imageSettings: { ...DIALOG_IMAGE }, references: [], mode: "image" as const, videoSettings: undefined },
        });

        expect(useChatUIStore.getState().isSubmitting).toBe(true);
    });

    it("on a refusal keeps the draft where it is, hands nothing back, and reports the failure in the outcome, not the chat's banner", async () => {
        answer.status = 500;

        const outcome = await runSendMessage(makeEnv(), "a red kite", undefined, {
            media: { imageSettings: { ...DIALOG_IMAGE }, references: [], mode: "image" as const, videoSettings: undefined },
        });

        expect(outcome.started).toBe(false);
        expect(outcome.failure).toEqual(expect.any(String));
        expect(outcome.failure).not.toBe("");
        expect(handleError).not.toHaveBeenCalled();
        expect(setError).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toBe("a half-written thought");
        expect(useChatUIStore.getState().attachedReferences).toEqual([COMPOSER_REFERENCE]);
    });

    it("never writes the prompt into the composer when the person must sign in first, and asks them to sign in", () => {
        holdSendForSignIn("a red kite", { media: { imageSettings: { ...DIALOG_IMAGE }, references: [], mode: "image" as const, videoSettings: undefined } });

        expect(openLoginPrompt).toHaveBeenCalledOnce();
        expect(useChatUIStore.getState().composerText).toBe("a half-written thought");
    });
});

describe("the composer's own send is unchanged", () => {
    it("reads the composer's settings and references, clears the draft with the send, and clears the submit guard", async () => {
        useChatUIStore.getState().setIsSubmitting(true);

        await runSendMessage(makeEnv(), "a half-written thought");

        expect(sentBody()).toMatchObject({ imageSize: "1:1", numImages: 3, referenceIds: ["msg:composer:0"] });
        expect(useChatUIStore.getState().composerText).toBe("");
        expect(useChatUIStore.getState().isSubmitting).toBe(false);
    });

    it("hands the draft back after a refusal and shows the chat's banner", async () => {
        answer.status = 500;

        await runSendMessage(makeEnv(), "a half-written thought");

        expect(handleError).toHaveBeenCalledOnce();
        expect(useChatUIStore.getState().composerText).toBe("a half-written thought");
    });
});

/**
 * The server checks a media prompt like a text one (`backend/lunora/chat/lib/media-prompt-safety.ts`): a flagged prompt is the 400
 * `BANNED_CONTENT` the text path answers, and a check that cannot be made is a retryable 503. Both end the send before anything is saved.
 */
const BANNED = { error: "BANNED_CONTENT", message: "Your message contains inappropriate content that cannot be sent." };
const UNAVAILABLE = {
    error: "PROMPT_CHECK_UNAVAILABLE",
    message: "We could not check your prompt right now. Nothing was charged. Please try again in a moment.",
};
const DIALOG_RUN = { media: { imageSettings: { ...DIALOG_IMAGE }, references: [], mode: "image" as const, videoSettings: undefined } };

describe("a media prompt the server refuses", () => {
    it("hands the composer's draft back with the content notice, as a text send does, and starts nothing", async () => {
        answer.status = 400;
        answer.body = BANNED;

        const outcome = await runSendMessage(makeEnv(), "a half-written thought");

        expect(outcome).toMatchObject({ refused: true, started: false });
        expect(useChatUIStore.getState().composerText).toBe("a half-written thought");
        expect(useChatUIStore.getState().composerBannedContent).toEqual({ message: BANNED.message, words: [] });
        expect(handleError).not.toHaveBeenCalled();
        expect(kickOffMedia).not.toHaveBeenCalled();
    });

    it("tells the preview dialog's run the same words in its outcome, leaving the composer and its notice alone", async () => {
        answer.status = 400;
        answer.body = BANNED;

        const outcome = await runSendMessage(makeEnv(), "a red kite", undefined, DIALOG_RUN);

        expect(outcome.started).toBe(false);
        expect(outcome.failure).toBe(BANNED.message);
        expect(useChatUIStore.getState().composerBannedContent).toBeNull();
        expect(useChatUIStore.getState().composerText).toBe("a half-written thought");
        expect(handleError).not.toHaveBeenCalled();
        expect(kickOffMedia).not.toHaveBeenCalled();
    });

    it("tells the dialog's run that the check was unavailable, in the server's words, so it can be run again", async () => {
        answer.status = 503;
        answer.body = UNAVAILABLE;

        const outcome = await runSendMessage(makeEnv(), "a red kite", undefined, DIALOG_RUN);

        expect(outcome.started).toBe(false);
        expect(outcome.failure).toBe(UNAVAILABLE.message);
        expect(kickOffMedia).not.toHaveBeenCalled();
    });

    it("shows the chat's banner for the composer's send when the check was unavailable, with the draft handed back", async () => {
        answer.status = 503;
        answer.body = UNAVAILABLE;

        await runSendMessage(makeEnv(), "a half-written thought");

        expect(handleError).toHaveBeenCalledOnce();
        expect(useChatUIStore.getState().composerText).toBe("a half-written thought");
    });
});
