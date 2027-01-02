import { stripHiddenText } from "@neore/ai/utils";
import { api } from "@neore/backend/api";
import { OWNER_REQUEST_OPEN_CODE } from "@neore/backend/chat/owner-guard-codes";
import { PAUSED_CODE } from "@neore/backend/chat/paused-code";
import type { Id } from "@neore/backend/dataModel";
import { currentUnlockProof, withUnlockProofBody } from "@neore/client-runtime";
import type { QueryClient } from "@tanstack/react-query";
import type { HistoryState, useNavigate } from "@tanstack/react-router";
import type { Dispatch, RefObject, SetStateAction } from "react";

import { openLoginPrompt } from "@/features/auth/stores/login-prompt-store";
import type { ReferenceSelection } from "@/features/chat/components/reference-picker/types";
import { holdForSignIn } from "@/features/chat/core/hooks/use-pending-send";
import type { PinnedGoal } from "@/features/chat/goal/goal-store";
import { goalForMessage, pinOverrideFor, useGoalComposer } from "@/features/chat/goal/goal-store";
import { draftGeneration, peekComposerDraft } from "@/features/chat/split/composer-drafts";
import {
    clearSentDraft,
    isOwnerLive,
    paneFocusEpoch,
    parkSettingsFor,
    restoreComposerFor,
    restoreTextFor,
    takePendingSettingsFor,
} from "@/features/chat/split/pane-state";
import type useLocalModelTurn from "@/features/local-models/hooks/use-local-model-turn";
import type { AttachedImages } from "@/features/local-models/lib/prompt-images";
import { attachedImages } from "@/features/local-models/lib/prompt-images";
import type { UIMessage } from "@/lib/agent";
import { trackEvent } from "@/lib/analytics";
import { AppError } from "@/lib/errors";
import { providerLogger } from "@/lib/logger";
import type { useCRPC, useLunora } from "@/lib/lunora/crpc";
import { showWarning } from "@/lib/toast";

import { DEFAULT_MESSAGE_OPTS } from "../constants/query-options";
import { fetchWithDeadline } from "../lib/fetch-with-deadline";
import type { PendingAttachment } from "../stores/chat-ui-store";
import { useChatUIStore } from "../stores/chat-ui-store";
import type { ImageGenerationSettings, PendingSettings, SearchMode, VideoGenerationSettings } from "../stores/model-store";
import { useModelStore } from "../stores/model-store";
import type { DraftOrigin } from "../utils/draft-origin";
import { draftFromField } from "../utils/draft-origin";
import { newChatTemporaryFields } from "../utils/new-chat-temporary";
import { pageContextOf, pageNoteRefusal } from "../utils/page-note";
import type { QueuedOverrides } from "../utils/prompt-queue";
import { withPages, withPullRequestPage } from "../utils/pull-request-page";
import { threadTakesQueuedPicks } from "../utils/queued-picks-eligibility";
import type { ReadinessGate } from "../utils/readiness-gate";
import { draftKeyOf, keepRecoveredPicks, recoveredPicksGeneration, takeRecoveredPicks } from "../utils/recovered-queue-picks";
import { clearSendStarting, markSendStarting } from "../utils/send-in-flight";
import { voiceTranscriptOf } from "../utils/voice-note";
import type { ChangedSettings, ChatActionBase } from "./chat-action-shared";
import { afterLastContextReset, localModelError, toAppError, withoutMessage } from "./chat-action-shared";
import type { ThreadData, ThreadRow } from "./chat-context-types";
import type { GatewayErrorBody, GatewayInfo } from "./chat-gateway";
import { CHAT_STREAM_URL, gatewayError, pendingGatewayInfo, validateGatewayUrl } from "./chat-gateway";
import type { KickOffMedia } from "./media-kickoff";
import { streamErrorType } from "./stream-error-type";

/** How long a send waits for the session before handing the text back. */
const AUTH_READY_TIMEOUT_MS = 10_000;

/** The message for `/chat/start`'s refusal of a guest note (`chat/http.ts`), by its code; `undefined` for any other refusal. */
const guestRefusalText = (texts: SendMessageTexts, code: GatewayErrorBody["error"]): string | undefined => {
    const byCode: Record<string, () => string> = {
        GUEST_LINK_ENDED: texts.guestLinkEnded,
        GUEST_NOTE_ALREADY_SENT: texts.guestNoteAlreadySent,
        GUEST_NOTE_AS_GOAL: texts.guestNoteAsGoal,
        GUEST_NOTE_BEING_SENT: texts.guestNoteBeingSent,
        GUEST_NOTE_NEEDS_TEXT_MODEL: texts.guestNoteNeedsTextModel,
        GUEST_NOTE_NOT_SENDABLE: texts.guestNoteNotSendable,
    };

    return typeof code === "string" && Object.hasOwn(byCode, code) ? byCode[code]?.() : undefined;
};

/**
 * The words for the two answers a send under its own id can get: it was used before for another message (422), or its first send is
 * still being taken in (409). Their server messages are English, so the app says them itself.
 */
const startClaimRefusal = (texts: SendMessageTexts, status: number, code: GatewayErrorBody["error"]): AppError | undefined => {
    if (code === "CLIENT_MESSAGE_ID_REUSED") {
        return new AppError(texts.messageIdReused(), { code, statusCode: status });
    }

    return code === "CHAT_START_IN_PROGRESS" ? new AppError(texts.sendInProgress(), { code, statusCode: status }) : undefined;
};

/** How long a send waits for its chat's pin. Past it the send fails visibly (draft kept) instead of hanging before the gateway deadline starts. */
const PIN_LOOKUP_DEADLINE_MS = 5000;

const withPinDeadline = async <T>(lookup: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            reject(new Error("The chat's pinned goal did not load in time"));
        }, PIN_LOOKUP_DEADLINE_MS);
    });

    try {
        return await Promise.race([lookup, deadline]);
    } finally {
        clearTimeout(timer);
    }
};

/** User-facing strings the send body needs, as thunks so the `t` templates stay in the provider where Lingui compiles them. */
export interface SendMessageTexts {
    bannedContent: () => string;
    guestLinkEnded: () => string;
    guestNoteAlreadySent: () => string;
    guestNoteAsGoal: () => string;
    guestNoteBeingSent: () => string;
    guestNoteNeedsTextModel: () => string;
    guestNoteNotLocal: () => string;
    guestNoteNotSendable: () => string;
    guestNoteSessionNotReady: () => string;
    /** A file that is not an image, or that cannot be read any more: a local model takes text and images only. */
    localImagesOnly: () => string;
    /** A local model's turn is saved as the person's own words, which lines of a pull request are not. */
    localNoLines: () => string;
    /** A media run started from the preview dialog did not start (no session in time, or a local turn): nothing was sent and the dialog keeps its edits. */
    mediaRunNotSent: () => string;
    /** `/chat/start` answered 422 `CLIENT_MESSAGE_ID_REUSED`: a send under this message's id was made before, with something else in it. */
    messageIdReused: () => string;
    /** The owner has a request open that only they can answer (`OWNER_REQUEST_OPEN`): the message stays in the composer. */
    ownerRequestOpen: () => string;
    /** Notes on a page that cannot go with this request. */
    pageNotesRefused: () => string;
    /** Everything, or the chat's bot, is paused (`PAUSED`): the message stays in the composer. */
    paused: () => string;
    /** `/chat/start` answered 409 `CHAT_START_IN_PROGRESS`: an earlier send of this message, whose answer was lost, is still being taken in. */
    sendInProgress: () => string;
    sessionNotReady: () => string;
}

export interface SendMessageEnv extends ChatActionBase {
    authGate: ReadinessGate;
    crpc: ReturnType<typeof useCRPC>;
    defaultLanguage: string;
    getChangedSettings: (currentThreadData: ThreadData | ThreadRow | null | undefined) => ChangedSettings | null;
    getPendingSettingsFromStore: () => PendingSettings | null;
    isMountedRef: RefObject<boolean>;
    kickOffMedia: KickOffMedia;
    localTarget: ReturnType<typeof useLocalModelTurn>["target"];
    lunora: ReturnType<typeof useLunora>;
    model: string;
    navigate: ReturnType<typeof useNavigate>;
    newChatsTemporary: boolean;
    /** False while an admin acts as the owner: the owner's pinned goal does not apply then (`chat/http.ts` refuses a goal too). */
    pinnedGoalAllowed: boolean;
    queryClient: QueryClient;
    refetchSession: () => unknown;
    sendLocalTurn: ReturnType<typeof useLocalModelTurn>["send"];
    setGatewayInfo: Dispatch<SetStateAction<GatewayInfo>>;
    setOptimisticMessages: Dispatch<SetStateAction<UIMessage[]>>;
    setTransitioningMessage: (message: { text: string; threadId: string }) => void;
    startTurn: () => number;
    texts: SendMessageTexts;
    threadDataRef: RefObject<ThreadRow | null | undefined>;
    turnRef: RefObject<number>;
}

interface SendMessageBase {
    /**
     * The send is the composer's message, made while the composer is NOT on screen (the tab-wide sender of a queue, `thread/offscreen-queue-sender.tsx`):
     * it carries what the composer's send carries (files, voice transcript, the chat's pinned goal), but touches nothing of the composer: no draft is
     * cleared or handed back, no armed goal is spent or read (it is the chat on screen's), no unsent settings are sent, and no notice is shown.
     * Every refusal and failure comes back in the outcome for the caller to put the message back and pause its queue.
     */
    background?: boolean;

    /** The send's idempotency key (`/chat/start`): a second send under it saves and charges nothing. */
    clientMessageId?: string;
    draftFrom?: DraftOrigin;

    /**
     * The caller puts the message back in its queue under `clientMessageId` when `/chat/start` answers 409 `CHAT_START_IN_PROGRESS` (an
     * earlier send of it, whose answer was lost, is still being taken in): nothing is handed back to the composer or shown as an error,
     * and the outcome says `inProgress`. A draft sent again would carry no id, and a retry of it could be saved beside the first.
     */
    keepWhenInProgress?: boolean;
    /** The pull request whose lines a queued message held (`QueuedPrompt.linesOf`). */
    linesOf?: string;
    /** A queued message's own model (`QueuedPrompt.model`) for this send, in place of the chat's. A local model's turn ignores it. */
    model?: string;
    /** A queued message's own search mode for this send, in place of the composer's. */
    searchMode?: SearchMode;

    /**
     * A send that is not the composer's draft (a stopped prompt run again): a text turn of the given text alone. The draft, its files and
     * reference images, unsent setting changes and an armed goal all stay as they are, sent or not.
     */
    standalone?: boolean;
}

/**
 * What a send carries besides its text. A send is the composer's own, or ONE of the two that are not (never both): a held guest note,
 * whose id only the Guests tab's Send sets, or a media run started from the preview dialog (`media`: what it generates with, used for
 * this send INSTEAD of what the stores hold, which stay as they are). Neither of those clears the composer, hands a draft back on a
 * failure (which is reported in the outcome, not the chat's error banner), or lets a sign-in hold put its prompt into the composer.
 */
export type SendMessageOptions = SendMessageBase & ({ guestMessageId?: string; media?: undefined } | { guestMessageId?: undefined; media?: MediaRunOverrides });

/** What a media run carries when it does not come from the composer; the composer's own settings and references are not read for it. */
export interface MediaRunOverrides {
    /** What an image run generates with; `undefined` for a video run. Never filled in from the composer's. */
    imageSettings: ImageGenerationSettings | undefined;

    /**
     * The mode of the run, whatever the composer is in when it is sent (a queued run goes out later): the body's `mode`, and which of the two
     * settings and the references it carries. Required, so a run that sits in the queue never takes the composer's mode at the time.
     */
    mode: "image" | "video";
    /** The model the run generates with, in place of the chat's: a tile's own, from the run's record. Absent: the chat's. */
    model?: string;
    /** The reference images of this run, in order (`msg:` ids of this chat's images, or the picker's); none for an empty list. */
    references: ReadonlyArray<ReferenceSelection>;
    /** What a video run generates with; `undefined` for an image run. Never filled in from the composer's. */
    videoSettings: VideoGenerationSettings | undefined;
}

/**
 * How a send ended, for its caller. `started`: the gateway took it and its reply is on. `refused`: banned words sent the
 * text back to the composer. A guest note's failure never reaches the chat's error banner, whose Retry would rerun the
 * owner's last reply: `failure` carries its message to the Guests tab instead (empty for none in particular), and
 * `signIn` says the owner was asked to sign in first.
 */
export interface SendOutcome {
    failure?: string;
    /** The send was answered "still being taken in" (`keepWhenInProgress`): not started, and not lost either. */
    inProgress?: boolean;
    refused: boolean;
    signIn?: boolean;
    started: boolean;
}

/** What the send body reports as it goes; `runSendMessage` gathers it into the `SendOutcome`. */
interface SendReport {
    failed: (message: string) => void;
    inProgress: () => void;
    /** The send ran on picks recovered from a failed queued send: if it does not start, they are kept for the draft again. */
    picks: (picks: QueuedOverrides) => void;
    refused: () => void;
    started: () => void;
}

/** A guest note's own refusal (`guestRefusalText`), its message already in the app's words. */
class GuestNoteRefusal extends Error {}

/**
 * Whether the send is the composer's own: its draft, references and pending settings leave the composer with it and come back when it
 * fails. A held guest note, a standalone send and a media run started from the preview dialog (`options.media`) are not: each carries
 * what it sends, and none clears the composer, hands anything back to it, nor reads the composer's references.
 */
const isComposerSend = ({ guestMessageId, media, standalone }: SendMessageOptions): boolean =>
    guestMessageId === undefined && media === undefined && standalone !== true;

/** What a send that is not the composer's tells its caller when it did not start: a guest note's own wording, or a media run's. */
const notSentText = (texts: SendMessageTexts, { media }: SendMessageOptions, reason: "local" | "session"): string => {
    const guestNote = { local: texts.guestNoteNotLocal, session: texts.guestNoteSessionNotReady };

    return media ? texts.mediaRunNotSent() : guestNote[reason]();
};

/** The reference images a send carries: a media run's own, a guest's or standalone note none, the composer's send the composer's list. */
const referencesOf = (options: SendMessageOptions): ReferenceSelection[] => {
    if (options.media) {
        return [...(options.media.references ?? [])];
    }

    return isComposerSend(options) ? useChatUIStore.getState().attachedReferences : [];
};

/** The send is the composer's and the composer is where it came from: its draft, settings and notices are the send's to touch. */
const touchesComposer = (options: SendMessageOptions): boolean => isComposerSend(options) && options.background !== true;

/** The composer's submit guard is global and the composer's: a send that is not the composer's never set it, so it never clears it. */
const endComposerSubmit = (options: SendMessageOptions): void => {
    if (touchesComposer(options)) {
        useChatUIStore.getState().setIsSubmitting(false);
    }
};

/**
 * A send by someone who must sign in first (invite-only): the owner's own text goes back to the composer and is held for
 * after sign-in. A guest's note is not the composer's draft: it is neither put there nor held to go out as the owner's words.
 */
export const holdSendForSignIn = (text: string, options: SendMessageOptions = {}): void => {
    endComposerSubmit(options);

    if (isComposerSend(options)) {
        restoreTextFor(undefined, text, options.draftFrom);
        holdForSignIn(text, options.draftFrom);
    } else {
        openLoginPrompt();
    }
};

/**
 * Files a new thread in the project the composer chip picked. A failed move leaves the thread outside the project; the
 * send itself has already started and is not held for it.
 */
const fileNewThreadInProject = (lunora: ReturnType<typeof useLunora>, threadId: string, projectId: string, onFailure?: (error: unknown) => void): void => {
    void lunora
        .mutation(api.projects.functions.moveThreadToProject, { projectId: projectId as Id<"projects">, threadId: threadId as Id<"threads"> })
        .catch((error: unknown) => {
            providerLogger.error("[ChatProvider] Could not file the new thread in its project", error);
            onFailure?.(error);
        });
};

/**
 * One user turn, local or through the gateway; `runSendMessage` marks the thread around it and gathers its `report`.
 */
const runSendMessageBody = async (
    env: SendMessageEnv,
    rawText: string,
    attachments: PendingAttachment[] | undefined,
    options: SendMessageOptions,
    report: SendReport,
) => {
    // Every caller (the composer, voice, a queued prompt) ends here, and the local branch never reaches the server's
    // filter, so hidden characters leave the text before either branch sees it.
    const { removed, text } = stripHiddenText(rawText);

    // Only hidden characters is not a message (the server refuses it the same way).
    if (removed > 0 && text.trim() === "" && !attachments?.length) {
        endComposerSubmit(options);

        if (!touchesComposer(options)) {
            report.failed("");
        }

        return;
    }

    const {
        authGate,
        authHeader,
        crpc,
        defaultLanguage,
        getChangedSettings,
        getPendingSettingsFromStore,
        handleError,
        isMountedRef,
        kickOffMedia,
        localTarget,
        lunora,
        messagesRef,
        model: chatModel,
        navigate,
        newChatsTemporary,
        queryClient,
        refetchSession,
        sendLocalTurn,
        setError,
        setGatewayInfo,
        setIsRegenerating,
        setOptimisticMessages,
        setTransitioningMessage,
        startTurn,
        streamingMessageRef,
        texts,
        threadDataRef,
        threadId,
        turnRef,
    } = env;

    // The chat that sends: every write-back of this send (the draft, the settings) goes to it, whichever pane has focus by then.
    const owner = threadId || undefined;
    // Read now, before the auth wait: the wait can end after focus has moved to another pane, and this send is still this chat's.
    // A write-back is dropped when a sign-out or an account switch cleared the parked state since (the generation has moved on).
    const generationAtStart = draftGeneration();
    const focusAtStart = paneFocusEpoch();
    const sameSession = (): boolean => draftGeneration() === generationAtStart;
    // A held guest note the owner sends on from the Guests tab: the server saves its own text, marked as the guest's. Only
    // that send carries the id, never one of the composer's or the queue's. It goes alone: never through the composer (the
    // owner's draft stays, on every path out), with no goal, no reference images and none of the composer's files.
    const { clientMessageId, draftFrom, guestMessageId, standalone } = options;
    const composerSend = isComposerSend(options);
    const background = options.background === true;
    const attachedReferences = referencesOf(options);
    const modelAtStart = useModelStore.getState();
    // A media run carries its own mode: sent from the queue it must not take the composer's at that time. A standalone send is text.
    const currentMode = standalone === true ? "text" : (options.media?.mode ?? modelAtStart.getComposerMode(threadId || undefined));
    // A queued message's own choice, when it has one, or the picks of a failed queued send whose draft is submitted again, if
    // the chat still takes them (Auto, an agent or a media mode may have come on since). The local branch below runs on the
    // chat's model whatever they name.
    const recoveredPicks = owner !== undefined && composerSend && !background ? takeRecoveredPicks(owner, draftKeyOf(text, attachments)) : {};
    const recovered = threadTakesQueuedPicks(threadDataRef.current, currentMode) ? recoveredPicks : {};
    // A media run's own model (a tile run again as it was) outranks the queue's picks, which a media chat does not take.
    const model = options.media?.model ?? options.model ?? recovered.model ?? chatModel;

    report.picks({
        ...((options.model ?? recovered.model) !== undefined && { model: options.model ?? recovered.model }),
        ...((options.searchMode ?? recovered.searchMode) !== undefined && { searchMode: options.searchMode ?? recovered.searchMode }),
    });
    // The thread the composer showed when the settings were taken: a late failure must not hand them to another thread,
    // nor to another new-chat composer (which has no thread id either; this provider is gone by then).
    const consumedFromThread = modelAtStart.selectedModelThreadId;

    // Clear any previous error when starting a new send. Not for a guest's note: the owner's failed turn keeps its banner and
    // its Retry.
    if (composerSend && !background) {
        setError(null);
    }

    // Never drop the input: wait for the session (the composer stays in
    // its submitting state meanwhile) and, if it never comes, hand the
    // text back with an error instead of returning silently.
    if (!authGate.isReady()) {
        void refetchSession();

        if (!(await authGate.wait(AUTH_READY_TIMEOUT_MS))) {
            providerLogger.error("[ChatProvider] Session not ready after waiting; send not delivered");

            if (touchesComposer(options) && sameSession()) {
                restoreTextFor(owner, text, draftFrom);
            }

            endComposerSubmit(options);

            if (background) {
                report.failed("");
            } else if (composerSend) {
                handleError(new AppError(texts.sessionNotReady(), { code: "AUTH_NOT_READY", statusCode: 401 }));
            } else {
                report.failed(notSentText(texts, options, "session"));
            }

            return;
        }
    }

    // Create optimistic user message immediately for instant feedback
    const optimisticId = `optimistic-${Date.now()}`;
    const optimisticMessage: UIMessage = {
        _creationTime: Date.now(),
        id: optimisticId,
        key: optimisticId,
        order: Number.MAX_SAFE_INTEGER,
        parts: [{ text, type: "text" }],
        role: "user",
        status: "pending" as const,
        stepOrder: 0,
        text,
    };

    setOptimisticMessages((previous) => [...previous, optimisticMessage]);

    const turn = startTurn();
    const isCreatingNewThread = !threadId;

    // A standalone send runs on the model it names: a local model picked in the composer is the draft's, not its.
    if (localTarget && standalone !== true) {
        // A local turn is saved as the owner's own words, so a guest's note goes only through the hosted path, and a media run
        // (no local model makes media) never starts here.
        if (!composerSend) {
            setOptimisticMessages(withoutMessage(optimisticId));
            report.failed(notSentText(texts, options, "local"));

            return;
        }

        // A local turn never carries a goal: clear one that is armed, so it cannot ride the next gateway send.
        useGoalComposer.getState().setEnabled(false);

        const restoreComposer = (message: string | undefined) => {
            setOptimisticMessages(withoutMessage(optimisticId));

            if (sameSession()) {
                restoreTextFor(owner, text, draftFrom);
            }

            if (message) {
                handleError(localModelError(message));
            }
        };

        if (withPullRequestPage(text, options.linesOf).pageContext !== undefined) {
            restoreComposer(texts.localNoLines());

            return;
        }

        // A local model takes no page context, and the words of the notes would be left behind without a sign.
        if (pageContextOf(attachments) !== undefined) {
            restoreComposer(texts.pageNotesRefused());

            return;
        }

        let attached: AttachedImages | undefined;

        if (attachments && attachments.length > 0) {
            try {
                const unlockProof = threadId ? currentUnlockProof(threadId) : undefined;

                attached = await attachedImages(
                    attachments,
                    async (fileId) =>
                        await lunora.query(api.file.getChatFileImageUrl, {
                            fileId: fileId as Id<"chatFiles">,
                            ...(threadId && { threadId: threadId as Id<"threads"> }),
                            ...(unlockProof && { unlockProof }),
                        }),
                );
            } catch (error) {
                providerLogger.error("[ChatProvider] Could not read the attached images", error);
            }

            if (!attached) {
                restoreComposer(texts.localImagesOnly());

                return;
            }
        }

        const pendingSettings = isCreatingNewThread ? takePendingSettingsFor(owner, getPendingSettingsFromStore) : null;

        // Taken out of the store above: a local send that is not saved puts them back with the draft, as the gateway send does.
        const restorePendingSettings = () => {
            if (!pendingSettings || !sameSession()) {
                return;
            }

            if (owner && !isOwnerLive(owner)) {
                parkSettingsFor(owner, pendingSettings);

                return;
            }

            if (!isMountedRef.current) {
                return;
            }

            useModelStore.getState().setPendingSettings((previous) => {
                return { ...pendingSettings, ...previous };
            });
        };

        clearSentDraft(owner, text, focusAtStart);
        useChatUIStore.getState().setIsSubmitting(false);
        trackEvent("message_sent", {
            attachment_count: attached?.images.length ?? 0,
            has_attachments: attached !== undefined,
            model: chatModel,
            thread_mode: "text",
        });

        await sendLocalTurn({
            ...attached,
            history: afterLastContextReset(messagesRef.current.filter((m) => m.id !== optimisticId)),
            language: isCreatingNewThread ? pendingSettings?.language || defaultLanguage : undefined,
            onNotSaved: (message) => {
                restoreComposer(message);
                restorePendingSettings();
            },
            onSaved: ({ isNewThread: createdThread, message, threadId: savedThreadId }) => {
                if (message) {
                    handleError(localModelError(message));
                }

                if (createdThread) {
                    trackEvent("thread_created", { mode: "text", model: chatModel });

                    if (pendingSettings?.projectId && !newChatTemporaryFields(pendingSettings, newChatsTemporary)) {
                        fileNewThreadInProject(lunora, savedThreadId, pendingSettings.projectId, (error) => {
                            handleError(error instanceof Error ? error : new Error(String(error)));
                        });
                    }

                    setTransitioningMessage({ text, threadId: savedThreadId });
                    void navigate({ params: { threadId: savedThreadId }, state: { isNewThread: true } as HistoryState, to: "/chat/$threadId" });
                }
            },
            draftFrom,
            prompt: text,
            systemPrompt: isCreatingNewThread ? pendingSettings?.customSystemPrompt : threadDataRef.current?.customSystemPrompt,
            temporary: isCreatingNewThread ? newChatTemporaryFields(pendingSettings, newChatsTemporary) : undefined,
            threadId,
        });

        return;
    }

    // The pending settings are taken out of the store before the request; a send that fails puts them back with the draft.
    let consumedSettings: PendingSettings | null = null;
    const restoreSettings = () => {
        const consumed = consumedSettings;

        if (!consumed || !sameSession()) {
            return;
        }

        // The chat that sent it may have lost focus since: its settings go back to what is parked for it, even when this provider is
        // gone; only the store write below needs the provider mounted.
        if (owner && !isOwnerLive(owner)) {
            parkSettingsFor(owner, consumed);

            return;
        }

        if (!isMountedRef.current) {
            return;
        }

        if (useModelStore.getState().selectedModelThreadId !== consumedFromThread) {
            return;
        }

        useModelStore.getState().setPendingSettings((previous) => {
            return { ...consumed, ...previous };
        });
    };

    // A send that did not go through hands the draft back: the composer was cleared with its files and references before the request,
    // so the whole draft returns (unless a new one is there), with the pending settings, and the thinking state ends. A guest's note
    // has no composer draft. Each failure adds its own notice and report.
    const handBackDraft = ({ keepDraft = false, textOnly = false }: { keepDraft?: boolean; textOnly?: boolean } = {}) => {
        setIsRegenerating(false);
        setOptimisticMessages(withoutMessage(optimisticId));

        if (!keepDraft && touchesComposer(options) && sameSession()) {
            if (textOnly) {
                restoreTextFor(owner, text, draftFrom);
            } else {
                restoreComposerFor(owner, { attachedReferences, composerAttachments: attachments ?? [], composerDraftFrom: draftFrom, composerText: text });
            }
        }

        restoreSettings();
    };

    try {
        // For new threads: send all pending settings
        // For existing threads: only send settings that have changed from cached values
        const pendingSettings = isCreatingNewThread ? takePendingSettingsFor(owner, getPendingSettingsFromStore) : null;
        // The changed settings are read from the store, which describes the focused chat: only while this send's chat is the live one.
        // A guest's note sends none of them (system prompt, features, language, reasoning, stateless), so the thread's saved
        // ones apply and the owner's unsent changes stay for the owner's next send. Model, mode, search, MCP and the media
        // settings still come from the composer, as for any send.
        const changedSettings = isCreatingNewThread || !composerSend || background || !isOwnerLive(owner) ? null : getChangedSettings(threadDataRef.current);

        consumedSettings = pendingSettings ?? changedSettings;

        // Notes on a page go with a text message of a chat that keeps its history only: anywhere else their words would be dropped without a
        // sign. Checked here too, for a queued message sent after the mode or the chat's history was changed.
        const notesPage = composerSend ? pageContextOf(attachments) : undefined;
        const isStateless = (consumedSettings?.statelessMode ?? threadDataRef.current?.statelessMode) === true;

        if (notesPage !== undefined && pageNoteRefusal({ isStateless, isTextMode: currentMode === "text" }) !== undefined) {
            handBackDraft();

            if (!background) {
                showWarning(texts.pageNotesRefused());
            }

            report.refused();

            return;
        }

        let fileIds: string[] | undefined;

        if (attachments && composerSend) {
            fileIds = [];

            for (const a of attachments) {
                if (a.status === "complete" && typeof a.fileId === "string" && a.fileId) fileIds.push(a.fileId);
            }
        }

        // Build request body — always include model, mode, and language
        // so the backend can persist them on the thread
        // A media run from the preview dialog generates with what it carries, not with what the composer holds.
        const runSettings = options.media ?? { imageSettings: modelAtStart.imageSettings, videoSettings: modelAtStart.videoSettings };
        const imageSettings = currentMode === "image" ? runSettings.imageSettings : undefined;
        const videoSettings = currentMode === "video" ? runSettings.videoSettings : undefined;

        // Get selected MCP server names (empty array = all enabled)
        const { mcpServerNames } = modelAtStart;

        // Get search mode and research depth from model store
        const { researchDepth } = modelAtStart;
        const searchMode = options.searchMode ?? recovered.searchMode ?? modelAtStart.searchMode;

        // Only a text run reads a page, and only that has tools to hold back.
        const { pageContext, prompt } = currentMode === "text" ? withPages(text, options.linesOf, notesPage) : { prompt: text };

        const requestBody: Record<string, unknown> = {
            ...(clientMessageId !== undefined && { clientMessageId }),
            fileIds,
            language: pendingSettings?.language || defaultLanguage,
            mcpServerNames: mcpServerNames.length > 0 ? mcpServerNames : undefined,
            mode: currentMode,
            model,
            ...(pageContext && { pageContext }),
            prompt,
            ...draftFromField(draftFrom),
            ...(composerSend && { voiceTranscript: voiceTranscriptOf(attachments) }),
            researchDepth: searchMode === "chat" ? undefined : researchDepth,
            searchMode,
            threadId: threadId || undefined, // undefined triggers thread creation
        };

        // "Run until done": this message is a goal (text turns only). A goal armed for it wins; otherwise the chat's pinned goal
        // applies, unless an admin is acting as the owner. The pin is what this tab last saved, else the cache the composer keeps live.
        let pinnedGoal: PinnedGoal | null = null;

        // A background send never reads the armed goal (the chat on screen's), so the chat's pin applies whatever is armed.
        if (currentMode === "text" && composerSend && threadId && text.trim() && (background || !useGoalComposer.getState().enabled) && env.pinnedGoalAllowed) {
            const pinOverride = pinOverrideFor(threadId);
            const pinOptions = crpc.chat.goals.functions.getPinnedGoal.queryOptions({
                threadId: threadId as Id<"threads">,
                unlockProof: currentUnlockProof(threadId),
            });

            pinnedGoal = pinOverride === undefined ? await withPinDeadline(queryClient.ensureQueryData(pinOptions)) : pinOverride;
        }

        const goal = currentMode === "text" && composerSend ? goalForMessage(prompt, pinnedGoal, { ignoreArmed: background }) : undefined;

        if (goal) {
            requestBody.goal = goal;
        }

        if (guestMessageId !== undefined) {
            requestBody.guestMessageId = guestMessageId;
        }

        // Add image generation settings
        if (imageSettings) {
            requestBody.quality = imageSettings.quality;
            requestBody.style = imageSettings.style;
            requestBody.cinemaSettings = imageSettings.cinema;
            requestBody.numImages = imageSettings.numImages ?? 1;
            requestBody.seed = imageSettings.seed;
            requestBody.negativePrompt = imageSettings.negativePrompt;
            // The composer's aspect-ratio picker was never sent, so the
            // backend's "1:1" fallback won every time and choosing any
            // other ratio did nothing at all.
            requestBody.imageSize = imageSettings.aspectRatio;

            // Multi-reference image picker payload. Order matters — the index
            // is the "1, 2, 3..." badge the user sees in the composer strip,
            // and downstream tools forward this order to providers that
            // support multi-ref (FAL Nano-Banana et al.).
            if (attachedReferences.length > 0) {
                requestBody.referenceImages = attachedReferences.map((ref) => ref.url);
                // The picker's id for each one, which the backend checks against the caller's own rows (`chat/reference-gate.ts`).
                requestBody.referenceIds = attachedReferences.map((ref) => ref.id);
            }
        }

        // Add video generation settings
        if (videoSettings) {
            requestBody.duration = videoSettings.duration;
            requestBody.cinemaSettings = videoSettings.cinema;
            // Same field, same omission: the backend forwards `imageSize`
            // to the video path as `aspectRatio` (see chat/http.ts).
            requestBody.imageSize = videoSettings.aspectRatio;
        }

        if (isCreatingNewThread) {
            // New thread: send all pending settings
            if (pendingSettings) {
                requestBody.autoModel = pendingSettings.autoModel;
                requestBody.customSystemPrompt = pendingSettings.customSystemPrompt;
                requestBody.enabledFeatures = pendingSettings.enabledFeatures;
                requestBody.reasoningEffort = pendingSettings.reasoningEffort;
                requestBody.statelessMode = pendingSettings.statelessMode;
            }

            // A new chat on the saved default, which nobody picked here, starts with the effort that default asks for.
            if (requestBody.autoModel !== true && !modelAtStart.userChangedModel && model === modelAtStart.actualDefaultModel) {
                requestBody.reasoningEffort ??= modelAtStart.actualDefaultEffort;
            }

            Object.assign(requestBody, newChatTemporaryFields(pendingSettings, newChatsTemporary));

            // The chip's project is filed with the thread by the backend, so the first run already sees it. Text mode only: the
            // chip is not shown in image or video mode. Not for a temporary chat, which the backend keeps out of every project.
            if (pendingSettings?.projectId && currentMode === "text" && requestBody.temporary !== true) {
                requestBody.projectId = pendingSettings.projectId;
            }
        } else if (changedSettings) {
            // Existing thread: also send changed settings
            Object.assign(requestBody, changedSettings);
        }

        // Auto, an agent or a media mode may have come on while the session or the pinned goal was awaited: a pick that reached
        // this point under the earlier state is dropped, and the request goes out on the chat's own model and the composer's mode.
        // A standalone send named its model for this thread as it stands: the composer's picks are the draft's, not its.
        if (
            standalone !== true &&
            (options.model !== undefined || options.searchMode !== undefined || recovered.model !== undefined || recovered.searchMode !== undefined) &&
            threadDataRef.current &&
            !threadTakesQueuedPicks(threadDataRef.current, useModelStore.getState().getComposerMode(threadId || undefined))
        ) {
            requestBody.model = chatModel;
            requestBody.searchMode = useModelStore.getState().searchMode;
        }

        // Clear composer and show thinking state immediately — before the network round-trip
        // so the UI feels instant and non-frozen while the server processes the request
        if (touchesComposer(options)) {
            clearSentDraft(owner, text, focusAtStart);
        }

        endComposerSubmit(options);
        setIsRegenerating(true);

        // Call gateway /v1/chat — creates thread + message, schedules agent, returns metadata
        const response = await fetchWithDeadline(CHAT_STREAM_URL, {
            body: JSON.stringify(withUnlockProofBody(requestBody, threadId)),
            headers: {
                "Content-Type": "application/json",
                ...authHeader(),
            },
            method: "POST",
        });

        if (!response.ok) {
            const errorData = (await response.json().catch(() => {
                return {};
            })) as GatewayErrorBody;

            // A guest note's own refusal, by its code (the body's `error`), never by status alone: another 409 (a host-run
            // thread's) is not "already sent". Any other code is reported as for any send.
            const guestRefusal = guestMessageId === undefined ? undefined : guestRefusalText(texts, errorData.error);

            if (guestRefusal !== undefined) {
                throw new GuestNoteRefusal(guestRefusal);
            }

            // A guest's note is not in the composer, so its refusal shows as an error, not as the composer's banner.
            if (composerSend && errorData.error === "BANNED_CONTENT") {
                // Restore composer text so the user can edit their message
                handBackDraft({ textOnly: true });

                // The notice sits on the live composer, so it shows only when the chat that sent the text still owns it.
                if (!background && isOwnerLive(owner)) {
                    useChatUIStore.getState().setComposerBannedContent({
                        message: errorData.message ?? texts.bannedContent(),
                        words: errorData.bannedWords ?? [],
                    });
                }

                report.refused();

                return;
            }

            // A collaborator's message while the owner has a request open that only they can answer: nothing was saved, so the text
            // goes back to the composer to send once the owner has answered.
            if (composerSend && errorData.error === OWNER_REQUEST_OPEN_CODE) {
                handBackDraft();

                if (!background) {
                    showWarning(texts.ownerRequestOpen());
                }

                report.refused();

                return;
            }

            if (errorData.error === PAUSED_CODE) {
                handBackDraft();

                if (!background) {
                    showWarning(texts.paused());
                }

                report.refused();

                return;
            }

            // The caller keeps the message in its queue under its id: no draft handed back, no error shown.
            if (options.keepWhenInProgress === true && errorData.error === "CHAT_START_IN_PROGRESS") {
                handBackDraft({ keepDraft: true });
                report.inProgress();

                return;
            }

            throw startClaimRefusal(texts, response.status, errorData.error) ?? gatewayError(response.status, errorData);
        }

        const data = (await response.json()) as {
            contentType?: "text" | "image" | "audio" | "video";
            gatewayUrl: string;
            messageId?: string;
            streamId?: string;
            streaming?: boolean;
            streamingConfig?: {
                contentType: string;
                imageSize?: string;
                model: string;
            };
            streamToken?: string;
            threadId?: string;
        };

        if (data.messageId && data.threadId) {
            const safeGatewayUrl = validateGatewayUrl(data.gatewayUrl);

            streamingMessageRef.current = {
                gatewayUrl: safeGatewayUrl ?? undefined,
                messageId: data.messageId,
                streamId: data.streamId,
                streamToken: data.streamToken,
                threadId: data.threadId,
            };

            report.started();

            // Update gateway info state so it propagates through context — unless
            // another turn started while this request was in flight.
            if (turn === turnRef.current) {
                setGatewayInfo({ gatewayUrl: safeGatewayUrl, streamId: data.streamId ?? null, streamToken: data.streamToken ?? null });
            }

            const composerMode = currentMode;

            // A goal is spent by the message that carried it; one armed in text mode does not wait out an image or video send.
            // A guest's note carries none, so the owner's armed goal waits for their own next message.
            if (touchesComposer(options)) {
                useGoalComposer.getState().setEnabled(false);
            }

            trackEvent("stream_started", { model });
            trackEvent("message_sent", {
                attachment_count: attachments?.length ?? 0,
                has_attachments: (attachments?.length ?? 0) > 0,
                model,
                thread_mode: composerMode,
            });

            if (isCreatingNewThread) {
                trackEvent("thread_created", { mode: composerMode, model });
            }

            // Navigate to new thread if we just created one
            if (isCreatingNewThread && data.threadId) {
                // Prime caches for both individual thread query AND composite query
                // This prevents expensive re-fetches during route loading
                const optimisticThread = {
                    _id: data.threadId,
                    autoModel: requestBody.autoModel === true,
                    language: requestBody.language,
                    mode: composerMode,
                    model,
                    status: "running",
                };

                // Prime getThread cache (used by ChatProvider)
                // Keys derived from the references. The hand-written literals
                // matched nothing under Lunora, so neither optimistic write was
                // ever read back — the new thread still round-tripped.
                queryClient.setQueryData(crpc.chat.functions.getThread.queryKey({ threadId: data.threadId as Id<"threads"> }), optimisticThread);

                // Prime composite query cache (used by route loader)
                queryClient.setQueryData(
                    crpc.chat.composite.getThreadWithData.queryKey({ messageOpts: DEFAULT_MESSAGE_OPTS, threadId: data.threadId as Id<"threads"> }),
                    {
                        messages: { continueCursor: "", isDone: true, page: [] },
                        permission: "admin",
                        suggestions: { suggestions: [] },
                        thread: optimisticThread,
                        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                    },
                );

                // Set transitioning message for smooth visual transition
                setTransitioningMessage({ text, threadId: data.threadId });

                pendingGatewayInfo.set(data.threadId, {
                    gatewayUrl: safeGatewayUrl,
                    streamId: data.streamId ?? null,
                    streamToken: data.streamToken ?? null,
                });

                // Navigate immediately with isNewThread flag - stream is already started server-side
                // IMPORTANT: Don't cast state to undefined - we need it for route loader skip logic
                // TanStack's `HistoryState` is an empty interface meant to be augmented from
                // `@tanstack/history`, which is not a direct dependency of this app — so custom
                // keys can only reach it through an assertion. `/chat/$threadId`'s loader reads
                // this back with the mirrored `{ isNewThread?: boolean }` shape.
                void navigate({ params: { threadId: data.threadId }, state: { isNewThread: true } as HistoryState, to: "/chat/$threadId" });
            }

            // Handle non-text content types (image/audio/video)
            // Fire-and-forget to avoid waterfall - we don't need to wait for this
            if (data.contentType && data.contentType !== "text" && data.streamingConfig) {
                // `threadId` routes the call to the thread owner's shard.
                void kickOffMedia(
                    { messageId: data.messageId, streamingConfig: data.streamingConfig, threadId: data.threadId },
                    () => {
                        setIsRegenerating(false);
                    },
                    turn,
                );
            }
        }
    } catch (error_) {
        trackEvent("stream_error", {
            error_type: streamErrorType(error_),
            model,
        });

        // Removes the optimistic message on a send failure and hands the draft back. After a deadline the backend may still
        // have saved the prompt, so the draft returns for the user to resend on purpose (never automatically) and the
        // timeout message says to check the conversation first.
        handBackDraft();

        // A guest note's failure goes to the Guests tab in the app's words, never to the chat's error banner: its Retry reruns
        // the owner's last reply.
        if (touchesComposer(options)) {
            handleError(error_);
        } else {
            report.failed(error_ instanceof GuestNoteRefusal ? error_.message : toAppError(error_).message);
        }

        if (error_ instanceof Error && (error_.message.includes("401") || error_.message.includes("403"))) {
            refetchSession();
        }
    }
};

/**
 * The body of the provider's `sendMessage`: one user turn, local or through the gateway. Until it returns (the reply
 * streams, or the send failed), the thread counts a send starting (`isSendStarting`): a queued prompt or a guest note waits.
 */
export const runSendMessage = async (
    env: SendMessageEnv,
    rawText: string,
    attachments?: PendingAttachment[],
    options: SendMessageOptions = {},
): Promise<SendOutcome> => {
    markSendStarting(env.threadId);

    const outcome: SendOutcome = { refused: false, started: false };
    let applied: QueuedOverrides = {};
    // The session this send began under: a failure that lands after the session has ended keeps nothing.
    const startedIn = recoveredPicksGeneration();

    try {
        await runSendMessageBody(env, rawText, attachments, options, {
            failed: (message) => {
                outcome.failure = message;
            },
            inProgress: () => {
                outcome.inProgress = true;
            },
            picks: (picks) => {
                applied = picks;
            },
            refused: () => {
                outcome.refused = true;
            },
            started: () => {
                outcome.started = true;
            },
        });
    } finally {
        // A send that ended without starting hands its draft back to the composer: the picks it ran on wait for that draft.
        if (!outcome.started && !outcome.inProgress && touchesComposer(options) && env.threadId) {
            const held = isOwnerLive(env.threadId) ? useChatUIStore.getState() : peekComposerDraft(env.threadId);
            const stripped = stripHiddenText(rawText).text;

            // Only a draft the composer now holds is the one that was handed back; a newer draft there keeps what it has.
            if (draftKeyOf(held?.composerText ?? "", held?.composerAttachments) === draftKeyOf(stripped, attachments)) {
                keepRecoveredPicks(env.threadId, draftKeyOf(stripped, attachments), applied, startedIn);
            }
        }

        // A refused send holds what queued behind it, as an error does: the owner is fixing its text.
        clearSendStarting(env.threadId, { refused: outcome.refused });
    }

    return outcome;
};
