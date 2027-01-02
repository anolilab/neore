"use client";

/**
 * ComposerInput - Chat-specific input component
 *
 * Wraps ComposerInputArea with chat context integration:
 * - Attachment upload via Lunora
 * - Chat actions (sendMessage, cancelStream)
 * - Drag and drop support
 * - Prompt history (ArrowUp/ArrowDown recall of this thread's prompts)
 * - Queueing while a turn streams (`composer-prompt-queue.tsx`), or steering it:
 *   sending the text INTO the running reply (`chat_steering.steerRun`)
 * - "Restore to input" requests from the message list (`core/utils/composer-restore.ts`)
 */

import { useLingui } from "@lingui/react/macro";
import { followUpControl } from "@neore/ai/capabilities";
import { MAX_PROMPT_CHARS } from "@neore/ai/constants";
import { secretSpans, settleSecretToken, stripHiddenText } from "@neore/ai/utils";
import { api } from "@neore/backend/api";
import { normalizeTeammateSteer } from "@neore/backend/chat/held-steer";
import type { Id } from "@neore/backend/dataModel";
import { DOCUMENT_JOBS_FLAG, MAX_ATTACHED_FILES } from "@neore/backend/document-limits";
import { isThreadLockedError, pullRequestOfLines } from "@neore/client-runtime";
import { Progress } from "@neore/ui/components/progress";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { formatNumber } from "@neore/ui/utils/locale-format";
import { InfoIcon, NotePencilIcon, PencilSimpleIcon, WarningIcon, XIcon } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import type { ChangeEvent, DragEvent, FC, ReactNode } from "react";
import {
    lazy,
    memo,
    startTransition,
    Suspense,
    useCallback,
    useEffect,
    useEffectEvent,
    useImperativeHandle,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import useInviteOnly from "@/features/auth/hooks/use-invite-only";
import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { isCompactCommand } from "@/features/chat/compaction/compaction-logic";
import useCompactThread from "@/features/chat/compaction/use-compact-thread";
import ReferenceStrip from "@/features/chat/components/reference-picker/reference-strip";
import { clearsDraftAfterReset, isClearCommand } from "@/features/chat/context-reset/context-reset-logic";
import useClearContext from "@/features/chat/context-reset/use-clear-context";
import {
    ATTACHMENT_ACCEPT,
    attachmentAcceptHere,
    attachmentSizeLimit,
    attachmentTextChars,
    AttachmentTooLargeError,
    AttachmentUploadError,
    createLunoraAttachmentAdapter,
    uploadedAttachment,
} from "@/features/chat/core/adapters/lunora-attachment-adapter";
import { useChatActions, useChatIsStreaming, useChatLunora, useChatThread } from "@/features/chat/core/context/chat-context";
import type { SendOutcome } from "@/features/chat/core/context/send-message";
import useComparisonChat from "@/features/chat/core/hooks/use-comparison-chat";
import usePendingSend, { holdForSignIn } from "@/features/chat/core/hooks/use-pending-send";
import useRunnerCapabilities from "@/features/chat/core/hooks/use-runner-capabilities";
import type { PendingAttachment } from "@/features/chat/core/stores/chat-ui-store";
import { selectAttachedReferences, selectRemoveAttachedReference, useChatUIStore, useComposerState } from "@/features/chat/core/stores/chat-ui-store";
import { MAX_SECRET_SCAN_CHARS, wouldHold } from "@/features/chat/core/stores/held-secrets-store";
import { MIN_COMPARISON_MODELS, useModelStore } from "@/features/chat/core/stores/model-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { captureScreenFrame, isScreenCaptureSupported } from "@/features/chat/core/utils/capture-screen";
import type { ComposerRestoreFile } from "@/features/chat/core/utils/composer-restore";
import { loadRestoreFile, onComposerRestore, takenByCloudComposer, textAfterRestore } from "@/features/chat/core/utils/composer-restore";
import { onComposerAttachRequest, onComposerSubmitRequest, SIGNED_OUT } from "@/features/chat/core/utils/composer-submit";
import type { DraftOrigin } from "@/features/chat/core/utils/draft-origin";
import { composerDraftFrom, draftFromField, isComposerTyped, markComposerDraft, noteComposerFilled } from "@/features/chat/core/utils/draft-origin";
import { pageNoteRefusal } from "@/features/chat/core/utils/page-note";
import { fitsPage } from "@/features/chat/core/utils/pull-request-page";
import { draftRefusal, sendRoute } from "@/features/chat/core/utils/send-guard";
import { clearSendStarting, fanOutKeyOf, isSendStarting, markSendStarting } from "@/features/chat/core/utils/send-in-flight";
import { voiceNoteRefusal } from "@/features/chat/core/utils/voice-note";
import { useFanOutStore } from "@/features/chat/fan-out/fan-out-store";
import useFanOutSend from "@/features/chat/fan-out/use-fan-out-send";
import type { ForkCommandState } from "@/features/chat/fork/fork-command-source";
import ForkCommandSource from "@/features/chat/fork/fork-command-source";
import { clearsDraftAfterFork, isForkAttempt, isForkCommand } from "@/features/chat/fork/fork-logic";
import ComposerPromptImprovementButton from "@/features/chat/prompt-improvement/components/composer-prompt-improvement-button";
import type { UserOptimizerStyle } from "@/features/chat/prompt-improvement/lib/optimizer-client";
import RequestTray from "@/features/chat/requests/request-tray";
import { draftOwnership } from "@/features/chat/split/composer-drafts";
import { COMPOSER_ONLY, focusComposerWhenMounted } from "@/features/chat/split/focus-composer";
import { paneFocusEpoch, restoreLiveComposerFor } from "@/features/chat/split/pane-state";
import { showThreadInSplitView, undoShowThreadInSplitView } from "@/features/chat/split/split-layout-store";
import type { NextThread } from "@/features/chat/thread-list/lib/next-thread";
import { pickNextThread } from "@/features/chat/thread-list/lib/next-thread";
import { useSidebarThreadOrderStore } from "@/features/chat/thread-list/stores/sidebar-thread-order-store";
import AutoReadReplies from "@/features/chat/voice-mode/auto-read-replies";
import VoiceModeButton from "@/features/chat/voice-mode/voice-mode-button";
import { useConnectionView } from "@/features/connection/hooks/use-connection";
import { holdComposerAutofocusOff } from "@/features/keyboard/lib/send-and-next-binding";
import { useUserPreferences } from "@/features/layout/hooks/use-ui-state";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import LocalComposerNotice from "@/features/local-models/components/local-composer-notice";
import LocalModelGoneNotice from "@/features/local-models/components/local-model-gone-notice";
import { trackEvent } from "@/lib/analytics";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useAction, useCRPC } from "@/lib/lunora/crpc";
import { showError, showInfo } from "@/lib/toast";
import { hasNativeHeic, isHeicFile } from "@/lib/upload/heic-convert";
import { originalImageMegabytes } from "@/lib/upload/original-image-limits";

import { AttachmentExtractionNotice, AttachmentReadingAnnouncement, AttachmentReadingProgress, useExtractionNoticeId } from "./attachment-extraction-notice";
import type { ChatReference } from "./chat-reference";
import { buildChatTranscript, chatReferenceFileName } from "./chat-reference";
import CompletionSound from "./completion-sound";
import type { TextFileResult } from "./composer-draft-file";
import { appendPastedText, attachLongPaste, draftFitsAsFile, insertPastedText, moveDraftToFile, pasteHasText, undoLongPaste } from "./composer-draft-file";
import { isAnnotatableImage } from "./composer-draw-ops";
import { FoldAway } from "./composer-fold";
import type { ComposerInputAreaRef } from "./composer-input-area";
import ComposerInputArea from "./composer-input-area";
import ComposerLongTextPrompt from "./composer-long-text-prompt";
import { breaksBefore, inOpenFence, isLongPaste, onOwnLines, planPaste, planSecretPaste, planText } from "./composer-paste/paste-plan";
import { takesPaste } from "./composer-paste/paste-target";
import { prefillThreadOf, useComposerPrefill } from "./composer-prefill";
import ComposerPromptQueue from "./composer-prompt-queue";
import type { PickedPrompt } from "./composer-prompt-search";
import ComposerPromptSearch from "./composer-prompt-search";
import { ComposerSecretNotice } from "./composer-secret-notice";
import { composerSubmitIntent } from "./composer-submit-intent";
import { isEditable, TextAttachmentEditorDialog } from "./composer-text-attachment-editor";
import { forgetPrompts, pastesOwnPrompt, promptChipDraft } from "./composer-tiptap/extensions/prompt-chip";
import { quoteRestoreDraft } from "./composer-tiptap/extensions/quote-chip";
import useComposerAutocomplete from "./composer-tiptap/use-composer-autocomplete";
import ConnectorSignInNotice from "./connector-sign-in-notice";
import { canCaptureRealtime } from "./dictation/web-speech";
import FlaggedPromptNote from "./flagged-prompt-note";
import interruptAndSend from "./interrupt-and-send";
import { queuedBehindTextReply } from "./offscreen-queue";
import PageNoteChip from "./page-note-chip";
import { readChatMessages } from "./read-chat-messages";
import ReplyCompleteAnnouncement from "./reply-complete-announcement";
import TeammateSteerPanel from "./teammate-steer-panel";
import TurnStepAnnouncement from "./turn-step-announcement";
import type { UploadWait } from "./upload-send-wait";
import { settleUploadWait, startUploadWait } from "./upload-send-wait";
import { isExtractionSettled, useAttachmentExtraction, useFocusAfterChipPress, useRetryExtraction, useStopExtraction } from "./use-attachment-extraction";
import type { HeldPress } from "./use-composer-secret-guard";
import { useComposerSecretGuard } from "./use-composer-secret-guard";
import { secretChipsOf, useComposerSecretReview } from "./use-composer-secret-review";
import useNextPromptSuggestion from "./use-next-prompt-suggestion";
import { draftPageNotes, refusePageNotes, useComposerPageNotes } from "./use-page-notes";
import { usePasteGuard } from "./use-paste-guard";
import { PromptHistorySource, usePromptHistory } from "./use-prompt-history";
import type { NoteTarget } from "./voice-note/note-target-source";
import NoteTargetSource, { UNKNOWN_NOTE_TARGET } from "./voice-note/note-target-source";
import { useVoiceNoteRecording } from "./voice-note/use-voice-note-recording";

// Context window limits (in characters, roughly 4 chars per token)
const CONTEXT_WARNING_THRESHOLD = 100_000; // ~25k tokens - show warning
const CONTEXT_ERROR_THRESHOLD = 400_000; // ~100k tokens - strong warning

/**
 * Downloads a vault file into a `File`; throws when the download fails. Outside
 * the component because the React Compiler skips any component that throws
 * inside a `try`.
 */
const fetchVaultFile = async (url: string, fileName: string, fileType: string): Promise<File> => {
    const response = await fetch(url);

    if (!response.ok) {
        throw new Error("Failed to fetch vault file");
    }

    return new File([await response.blob()], fileName, { type: fileType });
};

/** Messages already toasted (no second announcement), and those a retry cannot fix (too large, unsupported, content mismatch). */
const toastedMessages = new Set<string>();
const permanentMessages = new Set<string>();

/**
 * Also outside the component: a conditional inside a `catch` makes the React Compiler skip it.
 * An upload failure the adapter recognised (too large, unsupported, expired,
 * failed transfer) is worded by `describe` (translated) and also toasted — the
 * attachment chip only turns red, it has no room for the reason.
 */
const errorMessage = (error: unknown, fallback: string, describe?: (error: AttachmentTooLargeError | AttachmentUploadError) => string): string => {
    if ((error instanceof AttachmentTooLargeError || error instanceof AttachmentUploadError) && describe) {
        const message = describe(error);

        toastedMessages.add(message);

        if (error instanceof AttachmentTooLargeError || error.reason === "unsupported" || error.reason === "content-mismatch") {
            permanentMessages.add(message);
        }

        showError(message);

        return message;
    }

    return error instanceof Error ? error.message : fallback;
};

/**
 * The server answered with an error code, so it did not queue the steer. An error
 * without one (a dropped connection, a timeout) leaves it unknown whether it did.
 * A locked chat's rejection counts as unknown too: the chip stays a steer, and the
 * queue's withdrawal hits the same lock and pauses with the text kept, where a
 * plain send would take it out of the queue before the same lock failed it.
 */
const wasRefused = (error: unknown): boolean => {
    if (typeof error !== "object" || error === null || isThreadLockedError(error)) {
        return false;
    }

    const { code, data } = error as { code?: unknown; data?: { code?: unknown } | null };

    return typeof data?.code === "string" || typeof code === "string";
};

/**
 * How long a `steerRun` call may stay unanswered before its chip stops holding the queue. The outcome is then
 * unknown, like a dropped connection: the withdrawal reconciles by id, and closes the id on the run, so a call
 * that lands late queues nothing (`withdrawQueuedSteer`).
 */
const STEER_ANSWER_MS = 15_000;

/** The translated sentence for one upload failure; outside the component for the React Compiler. */
const uploadErrorText = (
    error: AttachmentTooLargeError | AttachmentUploadError,
    texts: {
        contentMismatch: (fileName: string) => string;
        expired: (fileName: string) => string;
        failed: (fileName: string) => string;
        tooLarge: (error: AttachmentTooLargeError) => string;
        unsupported: (fileName: string) => string;
    },
): string => {
    if (error instanceof AttachmentTooLargeError) {
        return texts.tooLarge(error);
    }

    switch (error.reason) {
        case "content-mismatch": {
            return texts.contentMismatch(error.fileName);
        }
        case "expired": {
            return texts.expired(error.fileName);
        }
        case "unsupported": {
            return texts.unsupported(error.fileName);
        }
        default: {
            return texts.failed(error.fileName);
        }
    }
};

/**
 * One screen frame as a PNG, or `null` when cancelled; a failure is reported
 * here, outside the component, for the same reason. The browser's own error
 * text is English whatever the locale, so the user sees `failedText` and the
 * detail goes to the console.
 */
const captureScreenOrReport = async (failedText: string): Promise<File | null> => {
    try {
        return await captureScreenFrame();
    } catch (error) {
        console.error("Screen capture failed:", error);
        showError(failedText);

        return null;
    }
};

// The dialog is rarely opened: it stays out of the composer's own chunk.
const AttachSecretDialog = lazy(async () => await import("./attach-secret-dialog"));
const ReviewSecretsDialog = lazy(async () => await import("./review-secrets-dialog"));

const noopSubscribe = () => () => {};
const getServerSupport = () => false;

interface ComposerInputProps {
    /** Stands in for the plus as the attachment control, see `ComposerInputArea`. */
    attachFrame?: ReactNode;
    autoFocus?: boolean;
    className?: string;
    /** Compact mode - hides attachment button */
    compact?: boolean;
    disabled?: boolean;
    /** Whether the improve-prompt button may show here: text and image mode (its panel exists nowhere else). */
    improvePrompt?: boolean;
    /** The style the button improves with, in place of the person's chosen one: the image style in image mode. */
    improveStyle?: UserOptimizerStyle;
    /** A control beside the text, see `ComposerInputArea`. */
    leading?: ReactNode;
    maxRows?: number;
    /** Whether a new chat's message can go to coding agents on a computer from here: only where they are chosen, not on a page of the public site. */
    offersAgents?: boolean;
    /** Called when the draw button is clicked — caller controls the draw panel visibility */
    onOpenDraw?: () => void;

    onSubmit?: () => void;

    /**
     * Override the default send logic entirely.
     * Used by comparison parent threads to fan-out the message to all child threads.
     * When set, neither sendMessage nor sendComparisonMessage is called.
     * Resolving `false` keeps the draft: the override has said why.
     */
    onSubmitOverride?: (text: string, attachments: PendingAttachment[], draftFrom?: DraftOrigin) => Promise<boolean | undefined>;
    placeholder?: string;
    /** Whether the suggested next prompt may show here: text chats only. */
    suggestPrompt?: boolean;
}

export interface ComposerInputRef {
    addFile: (file: File) => void;
    clear: () => void;
    focus: () => void;
    setText: (text: string) => void;
}

/**
 * Attachment preview component - inner component with translations.
 */
const FanOutBar = lazy(() => import("@/features/chat/fan-out/fan-out-bar"));
const ComposerImageDrawDialog = lazy(() => import("./composer-image-draw-dialog"));

const VoiceNoteBar = lazy(() => import("./voice-note/voice-note-bar"));
const VoiceNoteCard = lazy(() => import("./voice-note/voice-note-card"));

const AttachmentPreviewInner: FC<{
    attachment: PendingAttachment;
    onEdit?: () => void;
    onRemove: () => void;
    onRetry?: () => void;
}> = ({ attachment, onEdit, onRemove, onRetry }) => {
    const { t } = useLingui();
    const isImage = attachment.type === "image";
    // A queued attachment restored after a reload is an uploaded file id with an empty stand-in `File`: there are no bytes to preview or edit.
    const hasBytes = attachment.restoredSize === undefined;
    const canEdit = hasBytes && isEditable(attachment.file);
    const isText = canEdit;
    const isUploading = attachment.status === "uploading";
    const isError = attachment.status === "error";
    // An empty file is a placeholder whose fetch failed, and some failures repeat identically.
    const canRetry = attachment.file.size > 0 && !permanentMessages.has(attachment.error ?? "");
    // Documents only: an image goes to the model as itself.
    const readsDocument = !isImage && attachment.status === "complete";
    const extractionState = useAttachmentExtraction(attachment.fileId, readsDocument);
    const extraction = extractionState?.status;
    const isReading = extraction === "pending" || extraction === "processing";
    // A failed reading is said under the chip; a message still goes out, with a note that the document could not be read.
    const hasReadFailed = extraction === "failed";
    const noticeId = useExtractionNoticeId();
    const { isPending: isRetrying, retry: retryReading } = useRetryExtraction(attachment.fileId);
    const { isError: stopFailed, isPending: isStopping, stop: stopReading } = useStopExtraction(attachment.fileId);
    const { markPressed, removeButtonRef, retryButtonRef } = useFocusAfterChipPress({
        isReadEnded: isExtractionSettled(extraction),
        isRunning: isStopping || isRetrying,
        stopFailed,
    });
    // Named, so the translators see `{attachmentName}` rather than `{0}`.
    const attachmentName = attachment.name;

    // A HEIC photo waiting to be converted cannot be drawn by a browser without HEIC: the file placeholder stands in until its JPEG does.
    const canShow = isImage && hasBytes && (!isHeicFile(attachment.file) || hasNativeHeic());
    // Only create a blob URL when file reference changes, not on every render.
    const imageUrl = useMemo(() => (canShow ? URL.createObjectURL(attachment.file) : undefined), [canShow, attachment.file]);
    const canDrawOn = Boolean(onEdit) && isImage && !isUploading && attachment.file.size > 0;

    useEffect(
        () => () => {
            if (imageUrl) {
                URL.revokeObjectURL(imageUrl);
            }
        },
        [imageUrl],
    );

    return (
        <div
            aria-describedby={hasReadFailed ? noticeId : undefined}
            aria-label={hasReadFailed ? attachment.name : undefined}
            className="relative"
            data-attachment-name={attachment.name}
            data-attachment-status={attachment.status}
            data-extraction-status={extraction}
            role={hasReadFailed ? "group" : undefined}
        >
            {isText ? (
                // Text file preview - expanded card with edit capability
                <div
                    className={cn(
                        "relative w-full max-w-md rounded-lg border p-3 transition-colors",
                        isError ? "border-destructive/30 bg-destructive/10" : "border-border bg-muted/50",
                        isUploading && "animate-pulse",
                        canEdit && !isUploading && "hover:border-input hover:bg-muted cursor-pointer",
                    )}
                    onClick={() => {
                        if (canEdit && !isUploading && onEdit) {
                            onEdit();
                        }
                    }}
                    onKeyDown={(e) => {
                        if (!((e.key === "Enter" || e.key === " ") && canEdit && !isUploading && onEdit)) {
                            return;
                        }

                        e.preventDefault();
                        onEdit();
                    }}
                    role="button"
                    tabIndex={canEdit && !isUploading ? 0 : -1}
                >
                    <div className="flex items-start gap-2">
                        <div className="bg-muted flex size-10 shrink-0 items-center justify-center rounded-md">
                            <span className="text-xl">📝</span>
                        </div>
                        <div className="min-w-0 flex-1">
                            <div className="text-foreground truncate text-sm font-medium">{attachment.name}</div>
                            <div className="text-muted-foreground mt-0.5 text-xs">{canEdit ? t`Click to edit` : t`Text document`}</div>
                        </div>
                        {canEdit && !isUploading && (
                            <Tooltip>
                                <TooltipTrigger
                                    render={
                                        <button
                                            aria-label={t`Edit content`}
                                            className="text-muted-foreground hover:bg-accent hover:text-foreground shrink-0 rounded-md p-1.5"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                onEdit?.();
                                            }}
                                            type="button"
                                        >
                                            <NotePencilIcon aria-hidden="true" className="size-3.5" />
                                        </button>
                                    }
                                />
                                <TooltipContent>{t`Edit content`}</TooltipContent>
                            </Tooltip>
                        )}
                        <Tooltip>
                            <TooltipTrigger
                                render={
                                    <button
                                        aria-label={t`Remove`}
                                        className="text-muted-foreground hover:bg-accent hover:text-foreground shrink-0 rounded-full p-1"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            onRemove();
                                        }}
                                        ref={removeButtonRef}
                                        type="button"
                                    >
                                        <XIcon aria-hidden="true" className="size-3.5" />
                                    </button>
                                }
                            />
                            <TooltipContent>{t`Remove`}</TooltipContent>
                        </Tooltip>
                    </div>
                    {isUploading && (
                        <div className="mt-2 flex items-center gap-2">
                            <Progress aria-label={t`Uploading ${attachmentName}`} value={attachment.progress || 0} />
                            <span aria-hidden="true" className="text-muted-foreground shrink-0 text-xs tabular-nums">
                                {`${attachment.progress || 0}%`}
                            </span>
                        </div>
                    )}
                </div>
            ) : (
                // Image/other file preview - compact thumbnail
                <div
                    className={cn(
                        "relative size-14 overflow-hidden rounded-lg border",
                        isError ? "border-destructive/30 bg-destructive/10" : "border-border bg-muted",
                        isUploading && "animate-pulse",
                    )}
                >
                    {isImage && imageUrl ? (
                        <img alt={attachment.name} className="h-full w-full object-cover" src={imageUrl} />
                    ) : (
                        <div className="flex h-full w-full items-center justify-center">
                            <span className="text-2xl">📄</span>
                        </div>
                    )}
                    {canDrawOn && (
                        <Tooltip>
                            <TooltipTrigger
                                render={
                                    <button
                                        aria-label={t`Draw on ${attachmentName}`}
                                        className="group focus-visible:ring-ring absolute inset-0 flex items-end justify-start rounded-lg p-0.5 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                                        onClick={onEdit}
                                        type="button"
                                    >
                                        <span className="bg-background/90 text-foreground group-hover:bg-background rounded p-0.5 shadow-sm">
                                            <PencilSimpleIcon aria-hidden="true" className="size-3" />
                                        </span>
                                    </button>
                                }
                            />
                            <TooltipContent>{t`Draw on image`}</TooltipContent>
                        </Tooltip>
                    )}
                    {isUploading && (
                        <div className="absolute inset-0 flex items-center justify-center bg-black/30">
                            <span className="text-xs text-white">{attachment.progress ? `${attachment.progress}%` : "..."}</span>
                        </div>
                    )}
                    {isReading && (
                        <div aria-hidden="true" className="absolute inset-0 flex items-center justify-center bg-black/30">
                            <span className="animate-pulse text-xs text-white">…</span>
                        </div>
                    )}
                    <Tooltip>
                        <TooltipTrigger
                            render={
                                <button
                                    aria-label={t`Remove`}
                                    className="bg-card hover:bg-muted absolute -top-1 -right-1 rounded-full p-0.5 shadow-sm"
                                    onClick={onRemove}
                                    ref={removeButtonRef}
                                    type="button"
                                >
                                    <XIcon aria-hidden="true" className="size-3" />
                                </button>
                            }
                        />
                        <TooltipContent>{t`Remove`}</TooltipContent>
                    </Tooltip>
                </div>
            )}
            {extraction === "processing" && !isError && (
                <AttachmentReadingProgress
                    cancellable={extractionState?.cancellable}
                    isStopping={isStopping}
                    name={attachmentName}
                    onStop={() => {
                        markPressed("stop");
                        stopReading();
                    }}
                    progress={extractionState?.progress}
                />
            )}
            {/* Mounted before anything is said in it: a live region that appears together with its text is often skipped. */}
            {readsDocument && (
                // repo-rule-disable-next-line live-region-mounted-with-its-message -- it is mounted as soon as a document is attached, before the reading starts
                <div role="status">
                    {isReading && <AttachmentReadingAnnouncement name={attachmentName} progress={extractionState?.progress} />}
                    {hasReadFailed && !isError && (
                        <AttachmentExtractionNotice
                            id={noticeId}
                            isRetrying={isRetrying}
                            name={attachmentName}
                            onRetry={() => {
                                markPressed("retry");
                                retryReading();
                            }}
                            reason={extractionState?.reason}
                            retryButtonRef={retryButtonRef}
                        />
                    )}
                </div>
            )}
            {isError && (
                <div className="text-destructive mt-1 flex max-w-md items-center gap-1.5 text-xs">
                    <span>{t`Upload failed`}</span>
                    {onRetry && canRetry && (
                        <button
                            aria-label={t`Retry upload of ${attachmentName}`}
                            className="focus-visible:ring-ring rounded-sm font-medium underline underline-offset-2 hover:no-underline focus-visible:ring-2 focus-visible:outline-none"
                            onClick={onRetry}
                            type="button"
                        >
                            {t`Retry upload`}
                        </button>
                    )}
                </div>
            )}
        </div>
    );
};

// Memoized wrapper
const AttachmentPreview = memo(AttachmentPreviewInner);

AttachmentPreview.displayName = "AttachmentPreview";

/**
 * Memoized per-attachment item that creates stable onRemove/onEdit callbacks.
 * Avoids passing inline arrow functions to the memo-wrapped AttachmentPreview.
 */
const AttachmentItem = memo<{
    attachment: PendingAttachment;
    noteTarget: NoteTarget;
    removeAttachment: (id: string) => void;
    retryAttachment: (attachment: PendingAttachment) => void;
    setEditingAttachmentId: (id: string) => void;
}>(({ attachment, noteTarget, removeAttachment, retryAttachment, setEditingAttachmentId }) => {
    const handleRemove = useCallback(() => removeAttachment(attachment.id), [removeAttachment, attachment.id]);
    const handleEdit = useCallback(() => setEditingAttachmentId(attachment.id), [setEditingAttachmentId, attachment.id]);
    const handleRetry = useCallback(() => retryAttachment(attachment), [retryAttachment, attachment]);
    const canEdit = attachment.restoredSize === undefined && (isEditable(attachment.file) || isAnnotatableImage(attachment.file));

    if (attachment.voiceNote) {
        return (
            <Suspense fallback={null}>
                <VoiceNoteCard
                    attachment={{ ...attachment, voiceNote: attachment.voiceNote }}
                    onRemove={handleRemove}
                    onRetry={handleRetry}
                    target={noteTarget}
                />
            </Suspense>
        );
    }

    const preview = <AttachmentPreview attachment={attachment} onEdit={canEdit ? handleEdit : undefined} onRemove={handleRemove} onRetry={handleRetry} />;

    return attachment.pageNote ? <PageNoteChip note={attachment.pageNote}>{preview}</PageNoteChip> : preview;
});

AttachmentItem.displayName = "AttachmentItem";

/** Whether the chat keeps no history: as picked in the composer, else as saved. Read when asked, never from a render. */
const isStatelessChat = (thread: { statelessMode?: boolean } | null | undefined): boolean =>
    (useModelStore.getState().pendingSettings?.statelessMode ?? thread?.statelessMode) === true;

/** How often a pending navigation is checked for a blocker that cancelled it. */
const CANCEL_POLL_MS = 500;

/** How many polls in a row the router must be idle, with the navigation still unsettled, before it counts as cancelled. */
const CANCEL_IDLE_POLLS = 2;

/** The new-chat route, with or without a trailing slash. */
const NEW_CHAT_PATH = /^\/chat\/?$/u;

/** The page's thread area (the single view's chat, or the split view's panes): where the composer of the thread just opened mounts. */
const threadFocusArea = {
    get current(): HTMLElement | null {
        // A locked chat's gate replaces the thread area at the route, so it stands in for it.
        return document.querySelector<HTMLElement>('[data-focus-area="thread"]') ?? document.querySelector<HTMLElement>("[data-locked-gate]");
    },
};

/**
 * The navigation watch of one send-and-next press. `started` is set when any navigation begins, `handedOff` once the command is
 * opening the next thread (the composer may unmount meanwhile, and the watch must outlive it), and `stop` releases the subscription.
 */
interface NavigationWatch {
    /** How many navigations have begun since the key press. The command's own is one of them, so more than one is the person's. */
    events: number;
    handedOff: boolean;
    /** The split view's pane-focus count at the key press (or at the command's own pane selection): a later change is the person's. */
    paneEpoch: number;
    started: boolean;
    stop: () => void;
    /** Takes the split view's current pane-focus count as the new baseline. */
    syncPaneEpoch: () => void;
}

/** How long the wait for the next thread's composer may last before autofocus comes back anyway (a locked or missing composer never mounts). */
const AUTOFOCUS_RELEASE_MS = 30_000;

/**
 * Lets composers autofocus again once the one in the thread just opened has mounted (it loads lazily, and may take a while): a person who
 * moved focus while the route changed must not have it taken by an editor that mounts after the guarded request gave up. `onReleased` gets
 * the editor that mounted, or null when the wait ran out. The caller ends the wait early when a later navigation replaces the handoff's.
 */
const releaseAutofocusWhenMounted = (area: { current: HTMLElement | null }, onReleased: (editor: HTMLElement | null) => void): (() => void) => {
    const deadline = Date.now() + AUTOFOCUS_RELEASE_MS;
    let frame = 0;
    const tick = (): void => {
        // A destination that cannot show a composer (a locked chat, an ended session) marks the element to start from, such as its Unlock
        // button. A composer that is disabled cannot take focus, so it is not the target.
        const editor =
            [...(area.current?.querySelectorAll<HTMLElement>(`${COMPOSER_ONLY}, [data-focus-fallback]`) ?? [])].find(
                (element) =>
                    !(element instanceof HTMLTextAreaElement && element.disabled) &&
                    element.getAttribute("aria-disabled") !== "true" &&
                    element.getAttribute("contenteditable") !== "false",
            ) ?? null;

        if (editor || Date.now() >= deadline) {
            onReleased(editor);

            return;
        }

        frame = requestAnimationFrame(tick);
    };

    tick();

    return () => cancelAnimationFrame(frame);
};

/**
 * Opens the thread `send and next` chose, then moves focus into the composer that follows: the one typed in is gone or hidden by then
 * (the single view mounts a new composer, the split view swaps the pane). `focusedAtPress` is the element that had focus when the shortcut
 * fired: a focus the person moved elsewhere since, while the navigation was pending, is left alone.
 * `isCurrent` says the press is still the person's latest intent: the layout read can take a while, and a chat they open meanwhile wins.
 * `watch` counts the navigations since the key press: it stays on while the command's own navigation is pending, and a second one (the
 * person opened another chat, even this one's URL again) cancels the handoff once the first settles.
 * `router` tells of any later navigation: the person went elsewhere (Back, another chat) while the destination composer was still
 * loading, so the focus retry ends and no composer is pulled into focus.
 */
const openNextThread = async (
    navigate: ReturnType<typeof useNavigate>,
    next: Exclude<NextThread, { type: "stay" }>,
    focusedAtPress: Element | null,
    isCurrent: () => boolean,
    watch: NavigationWatch,
    router: ReturnType<typeof useRouter>,
): Promise<void> => {
    // The composer that mounts in the next thread must not autofocus: the guarded request below is the only owner of focus for this handoff.
    const releaseHold = holdComposerAutofocusOff();
    // Whether the person pressed a key or a pointer button since the handoff began: focus on the pane's button after that is theirs. A held
    // key's repeats are the press that ran the command, not a new one.
    let interacted = false;
    let stopFocusRetry = (): void => {};
    const markInteraction = (event: Event): void => {
        if (event instanceof KeyboardEvent && event.repeat) {
            return;
        }

        interacted = true;
        // The person is moving focus themselves: the retry ends here, and nothing is taken from them later.
        stopFocusRetry();
    };

    globalThis.addEventListener("keydown", markInteraction, { capture: true });
    globalThis.addEventListener("pointerdown", markInteraction, { capture: true });

    const releaseAutofocus = (): void => {
        globalThis.removeEventListener("keydown", markInteraction, true);
        globalThis.removeEventListener("pointerdown", markInteraction, true);
        releaseHold();
    };

    let focusPending = false;
    const isSplit = next.type === "thread" && useUIStateStore.getState().preferences.splitViewEnabled === true;
    // In the split view the sending pane stays mounted until the layout commits, with its own (possibly hidden) editor: only the
    // destination chat's pane counts as the next composer. Elsewhere the thread area holds a single composer.
    const area =
        isSplit && next.type === "thread"
            ? {
                  get current(): HTMLElement | null {
                      // A route-level lock replaces the whole split view, so there is no pane: that gate (not one inside another pane) stands in.
                      return (
                          document.querySelector<HTMLElement>(`[data-pane-thread-id="${CSS.escape(next.threadId)}"]`) ??
                          document.querySelector<HTMLElement>("[data-locked-gate]:not([data-pane-thread-id] [data-locked-gate])")
                      );
                  },
              }
            : threadFocusArea;

    try {
        // With the split view on, the chat's pane is selected first: a route that already names the chat would leave focus in the sending pane.
        let shown: Awaited<ReturnType<typeof showThreadInSplitView>>;

        if (isSplit && next.type === "thread") {
            try {
                shown = await showThreadInSplitView(next.threadId, isCurrent);
                // The pane the command selected is its own doing, not the person's.
                watch.syncPaneEpoch();
            } catch {
                // A saved layout that cannot be read leaves the pane hidden, and the route still opens the chat.
            }
        }

        if (!isCurrent()) {
            return;
        }

        // A navigation the router refuses (a blocker, a guard) leaves the route where it was: the pane the command selected goes back too, so
        // a refused send-and-next does not change the split view.
        const putPanesBack = (): void => {
            // Only while the layout is still the one the selection left: a change the person made since stays.
            if (shown !== undefined && undoShowThreadInSplitView(shown)) {
                watch.syncPaneEpoch();
            }
        };

        const isDestination = (pathname: string): boolean => (next.type === "new" ? NEW_CHAT_PATH.test(pathname) : pathname.endsWith(`/${next.threadId}`));

        // A blocker (the update dialog) that cancels the navigation leaves its promise pending and announces nothing: the router is then idle,
        // wherever the route is (in the split view it can already be on the destination chat, so a different pathname is no sign). A router
        // that is not loading, with the promise still unsettled for a few polls in a row, has dropped the navigation.
        let stopWatchingCancel = (): void => {};
        const cancelled = new Promise<"cancelled">((resolve) => {
            let idlePolls = 0;
            const timer = setInterval(() => {
                const { state } = router;

                idlePolls = state && state.status !== "pending" ? idlePolls + 1 : 0;

                if (idlePolls >= CANCEL_IDLE_POLLS) {
                    resolve("cancelled");
                }
            }, CANCEL_POLL_MS);

            stopWatchingCancel = () => clearInterval(timer);
        });

        try {
            const outcome = await Promise.race([
                Promise.resolve(
                    navigate(next.type === "new" ? { search: {}, to: "/chat" } : { params: { threadId: next.threadId }, to: "/chat/$threadId" }),
                ).then(() => "settled" as const),
                cancelled,
            ]);

            stopWatchingCancel();

            if (outcome === "cancelled") {
                putPanesBack();
                watch.stop();

                return;
            }
        } catch {
            stopWatchingCancel();
            putPanesBack();
            watch.stop();

            return;
        }

        const landedOn = router.state?.location?.pathname;

        if (landedOn !== undefined && !isDestination(landedOn)) {
            putPanesBack();
            watch.stop();

            return;
        }

        const navigatedAgain = watch.events > 1;

        watch.stop();

        if (navigatedAgain) {
            return;
        }

        focusPending = true;

        let finished = false;
        let unsubscribe = (): void => {};
        let cancelRelease = (): void => {};
        // Autofocus comes back when the next composer has mounted, or when the person navigates again before it does.
        const finish = (editor: HTMLElement | null = null): void => {
            finished = true;
            unsubscribe();
            cancelRelease();
            releaseAutofocus();

            // A composer that mounted after the focus request gave up takes focus now, unless the person moved it meanwhile.
            const current = document.activeElement;
            // The split view parks focus on the destination pane's focus button when its own short wait for the composer runs out: that is
            // where the view put it, unless the person has pressed a key or button since (then they chose it).
            const parked = interacted ? null : (area.current?.querySelector("[data-pane-focus]") ?? null);

            if (editor && !interacted && [document.body, focusedAtPress, null, parked].includes(current)) {
                editor.focus();
            }
        };
        let releasing = false;
        // The bounded wait for the next composer, which lifts the autofocus hold when it mounts (or the wait runs out).
        const startRelease = (): void => {
            if (releasing || finished) {
                return;
            }

            releasing = true;
            cancelRelease = releaseAutofocusWhenMounted(area, finish);
        };
        let cancelFocus = (): void => {};

        // A person who pressed a key or button while the navigation was pending has chosen where focus is: no retry, only the wait.
        if (interacted) {
            startRelease();
        } else {
            cancelFocus = focusComposerWhenMounted(area, startRelease, focusedAtPress, COMPOSER_ONLY);
        }

        // From here an interaction ends the retry but still starts the wait, so the hold is not left on.
        stopFocusRetry = () => {
            cancelFocus();
            startRelease();
        };

        if (!finished) {
            unsubscribe = router.subscribe("onBeforeNavigate", () => {
                cancelFocus();
                finish();
            });
        }
    } finally {
        watch.stop();

        if (!focusPending) {
            releaseAutofocus();
        }
    }
};

/**
 * Main ComposerInput component.
 */
const ComposerInput = ({
    attachFrame,
    autoFocus = true,
    className,
    compact = false,
    offersAgents = false,
    suggestPrompt = true,
    disabled = false,
    improvePrompt = true,
    improveStyle,
    leading,
    maxRows = 5,
    onOpenDraw,
    onSubmit: onSubmitProp,
    onSubmitOverride,
    placeholder,
    ref,
}: ComposerInputProps & { ref?: React.RefObject<ComposerInputRef | null> }) => {
    const { i18n, t } = useLingui();
    const inputAreaRef = useRef<ComposerInputAreaRef>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const mentionFileInputRef = useRef<HTMLInputElement>(null);
    const [isDragging, setIsDragging] = useState(false);
    const [editingAttachmentId, setEditingAttachmentId] = useState<string | null>(null);
    const announcedFailures = useRef(new Set<string>());
    const [failureAnnouncement, setFailureAnnouncement] = useState("");

    // Context
    const { cancelStream, jwtToken, sendMessage } = useChatActions();
    const { isMediaRunStoppable, isStreaming, sseStreamState, takesTeammates } = useChatIsStreaming();
    const lunora = useChatLunora();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { isNewThread, thread, threadId, threadLoad } = useChatThread();
    const { compact: compactThread } = useCompactThread(threadId);
    const { clear: clearThreadContext } = useClearContext(threadId);
    // `/fork`: `ForkCommandSource` reads the replies and the person's access and hands back what runs the command. Only whether the
    // command can run is state (the menu shows it); the function is read when the command runs.
    const forkRef = useRef<ForkCommandState | null>(null);
    const [forkReady, setForkReady] = useState(false);
    const onForkChange = useCallback((state: ForkCommandState) => {
        forkRef.current = state;
        setForkReady(state.hasTarget);
    }, []);
    // The chat this composer shows now, and whether it is still mounted: a `/clear` that finishes after the person moved to
    // another chat must leave that chat's draft alone.
    // `visits` counts the chats this composer has shown, so a send-and-next that began in one chat can tell the person left and came back.
    const composerStateRef = useRef({ mounted: true, threadId, visits: 0 });

    useEffect(() => {
        composerStateRef.current = { mounted: true, threadId, visits: composerStateRef.current.visits + 1 };

        return () => {
            composerStateRef.current = { ...composerStateRef.current, mounted: false };
        };
    }, [threadId]);
    // Read by a paste once its conversion is done: the composer may have been disabled meanwhile. Synced in the commit
    // itself: a passive effect runs later, and a conversion that resumes in between would still read `false`.
    const disabledRef = useRef(disabled);

    useLayoutEffect(() => {
        disabledRef.current = disabled;
    }, [disabled]);
    // The thread a draft was last checked against, so the check below runs when the chat changes, not on every keystroke.
    const draftThread = useRef<string | null | undefined>(undefined);
    // The fix prompts added while a comparison send runs (`null` when none runs): they were not sent, so they outlast it.
    const prefillsDuringSend = useRef<string[] | null>(null);
    // Invite-only: a guest's comparison send is held for sign-in (a plain send is held in `ChatProvider`).
    const { mustSignIn } = useInviteOnly();
    const { getChatKey, isMounted, trackToast } = usePasteGuard(threadId);

    // Opt-in ghost text; `undefined` (off) unless the user enabled it in settings.
    const requestCompletion = useComposerAutocomplete();
    const nextPromptSuggestion = useNextPromptSuggestion();

    // Comparison mode
    const comparisonMode = useModelStore((state) => state.comparisonMode);
    const selectedModelsForComparison = useModelStore((state) => state.selectedModelsForComparison);
    const { isLoading: isComparisonLoading, sendComparisonMessage } = useComparisonChat({ jwtToken });
    const isComparisonValid = comparisonMode && selectedModelsForComparison.length >= MIN_COMPARISON_MODELS;
    // Where a send goes: the compared models, or empty for an ordinary send. A waiting send keeps the one it was pressed for.
    const sendTarget = isComparisonValid ? selectedModelsForComparison.join("\n") : "";

    // SSE streaming in progress
    const isSSEStreaming = !!sseStreamState;

    // Composer state from store
    const { addAttachment, attachments, clear, editText, removeAttachment, setText, text, updateAttachment } = useComposerState();

    // Several coding agents on the person's computer take the new chat's message instead, while some are chosen (`fan-out/`).
    const isTextMode = useModelStore((state) => state.getComposerMode(threadId) === "text");
    const fanOut = useFanOutSend({ isNewThread: isNewThread && offersAgents, isTextMode, text });

    const hasVoiceNote = attachments.some((attachment) => attachment.voiceNote !== undefined);
    const [noteTarget, setNoteTarget] = useState(UNKNOWN_NOTE_TARGET);

    // `/fork`, from every way the draft is sent: the typed command and the menu's run this one. It forks or says why not and never sends
    // anything, so no path may queue it or hand it to the model. The command leaves the draft only when the fork is made, and only the
    // draft of the chat it was run from: another chat's `/fork`, typed meanwhile, is not this one's to clear.
    const runForkCommand = useCallback(
        async (forkText: string): Promise<boolean> => {
            // Only a chat's own composer (and a new chat's) has the source that can fork. Any other, a model comparison's included,
            // would fan the text out as a message, so it refuses and keeps the draft.
            if (forkRef.current === null) {
                showInfo(t`/fork cannot be used here. Open the chat itself to fork it.`, { id: "composer-fork-unavailable" });

                return false;
            }

            const startedThreadId = threadId;
            const { attachedReferences, composerAttachments } = useChatUIStore.getState();
            const forked =
                (await forkRef.current?.fork({
                    hasFiles: composerAttachments.length > 0 || attachedReferences.length > 0,
                    isStreaming: isStreaming || isMediaRunStoppable || isSendStarting(threadId),
                    text: forkText,
                })) ?? false;

            if (forked) {
                const { mounted, threadId: currentThreadId } = composerStateRef.current;

                if (clearsDraftAfterFork({ currentThreadId, draft: useChatUIStore.getState().composerText, mounted, startedThreadId })) {
                    setText("");
                }
            }

            return forked;
        },
        [isMediaRunStoppable, isStreaming, setText, t, threadId],
    );
    const forkFromMenu = useCallback(async (): Promise<boolean> => await runForkCommand("/fork"), [runForkCommand]);
    const {
        allow: allowSecretDraft,
        hasSecret,
        holdsSend: guardHoldsSend,
        notePaste: noteSecretPaste,
        remove: removeSecret,
    } = useComposerSecretGuard({ setText: editText, text });
    const {
        attached: secretAttached,
        closeAttach: closeAttachSecret,
        closeReview: closeSecretReview,
        holdDraft: holdDraftSecrets,
        holdPaste: holdPastedSecrets,
        holdsSend: reviewHoldsSend,
        isAttaching: isAttachingSecret,
        isEnabled: canAttachSecret,
        openAttach: openAttachSecret,
        openReview: openSecretReview,
        reopenReview: reopenSecretReview,
        review: secretReview,
        settle: settleSecret,
    } = useComposerSecretReview({ getChatKey, setText: editText, threadId });
    // Whether the press being handled is "send and open the next chat", so a held one goes on as that (`sendAndNextThread`).
    const isNextPressRef = useRef(false);
    // A secret held out of the draft is decided first; then the draft itself is checked for one that was typed into it.
    const holdsSecretSend = useCallback(
        (draft: string, press?: HeldPress): boolean => {
            const held = isNextPressRef.current ? "next" : press;

            if (reviewHoldsSend(held)) {
                return true;
            }

            // A line about a saved key after its label (`API_KEY=I saved …`) reads as a value too; the person decided about it.
            return (!canAttachSecret || wouldHold(draft)) && guardHoldsSend(draft, held);
        },
        [canAttachSecret, guardHoldsSend, reviewHoldsSend],
    );
    // Ctrl+R opens the search over the person's sent prompts (`composer-prompt-search.tsx`). Only a thread composer has one.
    // The chat the search was opened in; `null` while it is closed. It belongs to that chat: the composer stays mounted when
    // another chat opens, and a pick must not land in that chat's draft.
    const [promptSearchThread, setPromptSearchThread] = useState<string | null>(null);
    const promptSearchOpen = promptSearchThread !== null;
    const promptSearchLocked = disabled || isComparisonLoading;

    // A composer that locks, or moves to another chat, while the search is open closes it: a pick must not change a draft
    // that is locked or another chat's. Adjusted during render, as `useDebouncedValue` does, so it never shows again.
    if (promptSearchOpen && (promptSearchLocked || promptSearchThread !== (threadId ?? ""))) {
        setPromptSearchThread(null);
    }

    const openPromptSearch = useCallback((): boolean => {
        setPromptSearchThread(threadId ?? "");

        return true;
    }, [threadId]);
    // Escape, the close button or the backdrop: the search opened from the editor without a trigger, so focus goes back to
    // the editor, as after a pick. A close forced by a locked composer or another chat does not come through here.
    const closePromptSearch = useCallback(() => {
        setPromptSearchThread(null);
        inputAreaRef.current?.focus();
    }, []);

    // A `/compact` typed in one chat is not carried into the next: submitting it there would compact the chat that is open.
    useEffect(() => {
        if (draftThread.current === threadId) {
            return;
        }

        draftThread.current = threadId;

        const draft = useChatUIStore.getState().composerText;

        if (isCompactCommand(draft) || isClearCommand(draft) || isForkCommand(draft)) {
            clear();
        }
    }, [threadId, clear]);

    // The editor's key handler reads the send preference from the UI-state store at key time; the account
    // setting (server-backed) is mirrored there so a new device honours it too.
    const { sendBehavior } = useUserPreferences();

    useEffect(() => {
        if (useUIStateStore.getState().preferences.sendBehavior !== sendBehavior) {
            useUIStateStore.getState().setUserPreferences({ sendBehavior });
        }
    }, [sendBehavior]);

    // Prompt history and queue-while-streaming: only for a plain thread composer.
    // The comparison parent fans out through `onSubmitOverride`, and the compact
    // landing bar has no thread to recall from or queue against.
    const isThreadComposer = !onSubmitOverride && !compact && Boolean(threadId);
    // Sending needs the network; offline the draft stays where it is, and the send says why instead of hanging. A dropped
    // live socket alone ("reconnecting") does not block: messages go over HTTP.
    const isOffline = useConnectionView() === "offline";

    const getComposerText = useCallback(() => useChatUIStore.getState().composerText, []);
    const promptHistory = usePromptHistory(getComposerText);

    // The prompt becomes the draft, and is never sent. Text already typed stays, with the prompt below it.
    const pickSentPrompt = useCallback(
        ({ draftFrom, text: prompt }: PickedPrompt) => {
            const draft = useChatUIStore.getState().composerText;

            // A picked prompt is a new draft: an ArrowUp recall ends here, so Escape keeps the picked text.
            promptHistory.reset();

            if (draft.trim() === "") {
                setText(prompt);
                // The prompt is the whole draft now, so it carries its own mark: none for the person's own words, whatever
                // the blank draft held before (`noteSavedPrompt` treats a saved prompt that replaced the draft the same way).
                useChatUIStore.getState().setComposerDraftFrom(draftFrom);
            } else {
                const addition = `\n${prompt}`;
                const editor = inputAreaRef.current?.getEditor();
                const shown = editor?.getEditor();

                // While the editor shows the store's draft, the prompt goes in only through an editor transaction, so the draft's
                // quote chips stay chips; a rebuild from the text would flatten them. Otherwise the store takes the whole draft.
                const appendedInEditor =
                    editor &&
                    shown &&
                    !shown.isDestroyed &&
                    shown.state.doc.textBetween(0, shown.state.doc.content.size, "\n") === draft &&
                    editor.appendText(addition);

                if (!appendedInEditor) {
                    setText(`${draft}${addition}`);
                }

                noteComposerFilled();

                // A prompt saved as not typed by the person goes out marked again, as an ArrowUp recall does. An admin's writing
                // (`impersonated`) replaces a weaker mark the draft already has; the person's own prompt keeps the draft's mark.
                if (draftFrom !== undefined && (composerDraftFrom() === undefined || draftFrom === "impersonated")) {
                    markComposerDraft(draftFrom);
                }
            }

            setPromptSearchThread(null);
            inputAreaRef.current?.focus();
        },
        [promptHistory, setText],
    );

    // Reference images attached for the next outgoing message — rendered as a numbered strip
    // above the attachments row so the user can see (and the model will receive) them in order.
    const attachedReferences = useChatUIStore(selectAttachedReferences);
    const removeAttachedReference = useChatUIStore(selectRemoveAttachedReference);

    // True while any attachment is still uploading: the input area shows the send-when-uploads-finish tooltip and holds
    // back steer, queue and voice. Send stays enabled; a send pressed now waits through `uploadWait` below.
    const hasUploadingAttachments = attachments.some((a) => a.status === "pending" || a.status === "uploading");
    // A send pressed while uploads run waits for them here; `settleUploadWait` decides when it goes out or stops.
    const [uploadWait, setUploadWait] = useState<UploadWait | null>(null);
    // Whether the draft's text is being converted to a file; it leaves the draft once that upload succeeds.
    const [conversionsRunning, setConversionsRunning] = useState(0);
    const isConverting = conversionsRunning > 0;
    // That text as the draft has it now (a secret decided meanwhile changes both), and what stays of it once the file has it: what
    // took the place of its secrets, since the file holds their tokens alone.
    // One entry for each conversion that runs: a second can start before the first upload has ended.
    const conversions = useRef(new Set<{ rest: string; text: string }>());
    const settleDraftSecret = useCallback(
        (id: string, replacement: "typed" | { line: string }): void => {
            const line = settleSecret(id, replacement);

            for (const conversion of conversions.current) {
                conversion.rest = settleSecretToken(conversion.rest, id, line);
                conversion.text = settleSecretToken(conversion.text, id, line);
            }
        },
        [settleSecret],
    );
    // bannedContent is subscribed because it drives render output (word highlights + error message).
    // isSubmitting / setIsSubmitting / setComposerBannedContent are only read inside callbacks
    // so we access them via getState() to avoid unnecessary re-renders (rerender-defer-reads).
    const bannedContent = useChatUIStore((state) => state.composerBannedContent);
    const hiddenRemoved = useChatUIStore((state) => state.composerHiddenRemoved);

    // Compute word-highlight positions from server-returned banned words using cheap indexOf.
    // This avoids running the expensive 16k-pattern regex on the client.
    const bannedWordMatches = useMemo(() => {
        if (!bannedContent || bannedContent.words.length === 0) {
            return [];
        }

        const lower = text.toLowerCase();
        const matches: { endIndex: number; language: string; startIndex: number; word: string }[] = [];

        for (const word of bannedContent.words) {
            const lowerWord = word.toLowerCase();
            let index = lower.indexOf(lowerWord);

            while (index !== -1) {
                matches.push({ endIndex: index + word.length, language: "unknown", startIndex: index, word });
                index = lower.indexOf(lowerWord, index + 1);
            }
        }

        return matches;
    }, [bannedContent, text]);

    // Attachment adapter — rebuilt only when the account changes: it holds no state, and it reads that account's own image-resizing choice.
    const { data: sessionData, isPending: sessionPending } = useAuthSession();
    const sessionUserId = sessionData?.user?.id;
    // A hint only: the server decides whether a document over 25 MB is taken. Off while the flags load.
    const readsLargeDocuments = useFeatureFlagEnabled(DOCUMENT_JOBS_FLAG) === true;
    const attachmentAdapter = useMemo(
        () =>
            createLunoraAttachmentAdapter(
                lunora,
                () => sessionUserId,
                () => readsLargeDocuments,
            ),
        [lunora, sessionUserId, readsLargeDocuments],
    );

    const describeUploadError = useCallback(
        (error: AttachmentTooLargeError | AttachmentUploadError): string =>
            uploadErrorText(error, {
                contentMismatch: (fileName) => t`"${fileName}" could not be attached: its contents do not match its file type.`,
                expired: (fileName) => t`The upload of "${fileName}" expired. Please attach it again.`,
                failed: (fileName) => t`"${fileName}" could not be uploaded. Check your connection and try again.`,
                tooLarge: (tooLargeError) => {
                    const { fileName, isDocument, maxMegabytes, refusal } = tooLargeError;

                    // Image resizing is off and the original is over what a model provider takes: the limit is named, and what helps.
                    if (refusal?.limit === "edge") {
                        const { maxEdge } = refusal;

                        return refusal.resizable
                            ? t`"${fileName}" is too large to send as it is. With image resizing off, an image can be at most ${maxEdge} pixels on its longest side. Turn image resizing back on in Settings to shrink it automatically.`
                            : t`"${fileName}" is too large to send. An image can be at most ${maxEdge} pixels on its longest side, and image resizing cannot shrink this one. Attach a smaller version of it.`;
                    }

                    if (refusal?.limit === "bytes") {
                        const originalMegabytes = originalImageMegabytes(refusal.maxBytes);

                        return refusal.resizable
                            ? t`"${fileName}" is too large to send as it is. With image resizing off, an image can be at most ${originalMegabytes} MB. Turn image resizing back on in Settings to shrink it automatically.`
                            : t`"${fileName}" is too large to send. An image can be at most ${originalMegabytes} MB, and image resizing cannot shrink this one. Attach a smaller version of it.`;
                    }

                    return isDocument
                        ? t`"${fileName}" is too large. Documents can be at most ${maxMegabytes} MB.`
                        : t`"${fileName}" is too large. Files of this type can be at most ${maxMegabytes} MB.`;
                },
                unsupported: (fileName) => t`"${fileName}" cannot be attached: this file type is not supported.`,
            }),
        [t],
    );

    // Handle file selection
    const handleFileSelect = useCallback(
        // `describe` adds what an attachment carries beside its file, as soon as its chip is there.
        async (files: FileList | File[], describe?: (attachmentId: string, index: number) => void) => {
            const fileArray = [...files];

            // The uploads are independent, so run them together instead of one after another.
            // `addAttachment` still runs in file order because each callback's body is
            // synchronous up to the first await.
            await Promise.all(
                fileArray.map(async (file, index) => {
                    const attachmentId = addAttachment(file);

                    describe?.(attachmentId, index);
                    // Outside the `try`, where a logical expression makes the React Compiler skip the component.
                    const fileType = file.type || "unknown";

                    try {
                        updateAttachment(attachmentId, { status: "uploading" });

                        const result = await attachmentAdapter.upload({
                            file,
                            onProgress: (progress) => {
                                updateAttachment(attachmentId, { progress });
                            },
                        });

                        updateAttachment(attachmentId, {
                            ...uploadedAttachment(result),
                            progress: 100,
                            status: "complete",
                        });

                        trackEvent("file_uploaded", { file_type: fileType });
                    } catch (error) {
                        console.error("Failed to upload attachment:", error);
                        updateAttachment(attachmentId, {
                            error: errorMessage(error, t`Upload failed`, describeUploadError),
                            status: "error",
                        });
                    }
                }),
            );
        },
        [addAttachment, attachmentAdapter, updateAttachment, t, describeUploadError],
    );

    // Expose ref methods
    useImperativeHandle(ref, () => {
        return {
            addFile: (file: File) => {
                void handleFileSelect([file]);
            },
            clear: () => clear(),
            focus: () => inputAreaRef.current?.focus(),
            setText: (newText: string) => setText(newText),
        };
    }, [setText, clear, handleFileSelect]);

    // Calculate total input size and check context limits
    const contextStats = useMemo(() => {
        const textChars = text.length;
        // A text attachment's bytes roughly are its characters. A binary one's
        // are not: a 3 MB PDF read as ~786k tokens and blocked sending, while
        // the model receives only its extracted text (or the media itself).
        // A restored attachment's `File` is an empty stand-in: the uploaded file's size counts in its place.
        const attachmentChars = attachments.reduce(
            (total, att) =>
                total + attachmentTextChars(att.restoredSize === undefined ? att.file : { name: att.name, size: att.restoredSize, type: att.file.type }),
            0,
        );
        const totalChars = textChars + attachmentChars;
        const estimatedTokens = Math.ceil(totalChars / 4);

        return { estimatedTokens, totalChars };
    }, [text, attachments]);

    // The file the over-the-cap notice offers has to stay inside the attachment and context limits too.
    const draftFitsFile = useMemo(() => {
        if (text.length <= MAX_PROMPT_CHARS) {
            return true;
        }

        const otherChars = contextStats.totalChars - text.length;

        return draftFitsAsFile(text, otherChars, {
            contextChars: CONTEXT_ERROR_THRESHOLD,
            maxFileBytes: attachmentSizeLimit({ name: "pasted-text.txt", type: "text/plain" }).maxBytes,
        });
    }, [text, contextStats.totalChars]);

    const contextWarning = useMemo(() => {
        if (contextStats.totalChars >= CONTEXT_ERROR_THRESHOLD) {
            return {
                level: "error" as const,
                message: t`Your input is too large (~${formatNumber(contextStats.estimatedTokens, i18n.locale)} tokens) and exceeds the model's context window. Please reduce the message length or remove attachments to submit.`,
            };
        }

        if (contextStats.totalChars >= CONTEXT_WARNING_THRESHOLD) {
            return {
                level: "warning" as const,
                message: t`Your input is large (~${formatNumber(contextStats.estimatedTokens, i18n.locale)} tokens) and will consume a significant portion of the model's context window.`,
            };
        }

        return null;
    }, [contextStats, i18n.locale, t]);

    // Handle file input change
    const handleFileInputChange = useCallback(
        (e: ChangeEvent<HTMLInputElement>) => {
            const { files } = e.target;

            if (files && files.length > 0) {
                void handleFileSelect(files);
            }

            e.target.value = "";
        },
        [handleFileSelect],
    );

    // Handle drag events
    const handleDragEnter = useCallback((e: DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragging(true);
    }, []);

    const handleDragLeave = useCallback((e: DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragging(false);
    }, []);

    const handleDragOver = useCallback((e: DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
    }, []);

    const handleDrop = useCallback(
        (e: DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            setIsDragging(false);

            const { files } = e.dataTransfer;

            if (files && files.length > 0) {
                void handleFileSelect(files);
            }
        },
        [handleFileSelect],
    );

    // Moves text into a text-file attachment. Never throws: a failed upload comes back as `error`, the chip red.
    const attachTextAsFile = useCallback(
        async (content: string): Promise<TextFileResult> => {
            const blob = new Blob([content], { type: "text/plain" });
            const timestamp = new Date().toISOString().split("T", 1)[0];
            const file = new File([blob], `pasted-text-${timestamp}.txt`, { type: "text/plain" });
            const attachmentId = addAttachment(file);

            try {
                updateAttachment(attachmentId, { status: "uploading" });

                const result = await attachmentAdapter.upload({
                    file,
                    onProgress: (progress) => {
                        updateAttachment(attachmentId, { progress });
                    },
                });

                updateAttachment(attachmentId, {
                    ...uploadedAttachment(result),
                    progress: 100,
                    status: "complete",
                });
            } catch (error) {
                console.error("Failed to convert pasted text:", error);

                const message = errorMessage(error, t`Conversion failed`, describeUploadError);

                updateAttachment(attachmentId, { error: message, status: "error" });

                return { attachmentId, error: message };
            }

            return { attachmentId };
        },
        [addAttachment, attachmentAdapter, updateAttachment, t, describeUploadError],
    );

    // The draft is over the cap (voice, an edit, a link): offer to keep all of it as a file instead of failing the send.
    const attachingDraftRef = useRef(false);
    const handleAttachDraftAsFile = useCallback(() => {
        if (attachingDraftRef.current) {
            return;
        }

        attachingDraftRef.current = true;
        // A file is not looked at again: what is a secret in the text leaves it first.
        holdDraftSecrets();
        void moveDraftToFile({
            attach: attachTextAsFile,
            // The chips of the text's secrets stay: the file holds their tokens, and a send has to ask about them.
            clearDraft: () => editText(secretChipsOf(useChatUIStore.getState().composerText)),
            discard: removeAttachment,
            getAttachmentIds: () => useChatUIStore.getState().composerAttachments.map((attachment) => attachment.id),
            getDraft: () => useChatUIStore.getState().composerText,
            // A recognised failure was toasted where it was worded; the draft is still in the composer.
            onFailure: (error) => {
                if (!toastedMessages.has(error)) {
                    showError(error);
                }
            },
        }).finally(() => {
            attachingDraftRef.current = false;
        });
    }, [attachTextAsFile, editText, holdDraftSecrets, removeAttachment]);

    // The paste position as offsets into the plain draft text (the editor joins blocks with "\n"); the end when unknown.
    // `textBefore` and `textAfter`: whether the caret's line has text on that side of it.
    const pasteSelection = useCallback((): {
        end: number;
        lineAfter?: boolean;
        lineBefore?: boolean;
        start: number;
        textAfter: boolean;
        textBefore: boolean;
    } => {
        const editor = inputAreaRef.current?.getEditor()?.getEditor();

        if (!editor || editor.isDestroyed) {
            const draft = useChatUIStore.getState().composerText;

            return { end: draft.length, start: draft.length, textAfter: false, textBefore: draft !== "" && !draft.endsWith("\n") };
        }

        const { doc, selection } = editor.state;
        const isText = (node: { type: { name: string } } | null): boolean => node !== null && node.type.name !== "hardBreak";

        const { $from, $to } = selection;
        // The line just above or below the caret's own: the block before or after its paragraph, when that has text.
        const lineBefore = $from.parentOffset === 0 && $from.depth > 0 && Boolean(doc.resolve($from.before()).nodeBefore?.textContent);
        const lineAfter = $to.parentOffset === $to.parent.content.size && $to.depth > 0 && Boolean(doc.resolve($to.after()).nodeAfter?.textContent);

        return {
            end: doc.textBetween(0, selection.to, "\n").length,
            lineAfter,
            lineBefore,
            start: doc.textBetween(0, selection.from, "\n").length,
            textAfter: isText($to.nodeAfter),
            textBefore: isText($from.nodeBefore),
        };
    }, []);

    // The paste did not land in the draft, so say where it went and let the person take it back.
    const announcePasteAttached = useCallback(
        (attachmentId: string, pastedText: string, converted: boolean, chips: string) => {
            const toastId = showInfo(t`Long text was attached as a file.`, {
                action: {
                    label: t`Undo`,
                    // The file may have been sent or removed since: then the text is no longer ours to put back.
                    onClick: () => {
                        // The composer is gone (another chat is open): the draft and files now are not this paste's.
                        if (!isMounted()) {
                            return;
                        }

                        undoLongPaste({
                            attachmentId,
                            converted,
                            getAttachmentIds: () => useChatUIStore.getState().composerAttachments.map((attachment) => attachment.id),
                            // The chips that stood for the file's secrets go with it: the text put back holds its own.
                            getDraft: () => useChatUIStore.getState().composerText.replace(chips, ""),
                            pastedText,
                            removeAttachment,
                            setDraft: editText,
                        });
                    },
                },
                duration: 8000,
            });

            trackToast(toastId);
        },
        [editText, isMounted, removeAttachment, t, trackToast],
    );

    // Handle paste - auto-convert long text to attachment
    const handlePaste = useCallback(
        async (e: React.ClipboardEvent) => {
            const { items } = e.clipboardData;
            const files: File[] = [];

            const plainText = e.clipboardData.getData("text/plain");

            // With chips off, a secret in the pasted text shows its notice now, before any send, and the paste goes on as it would.
            if (!canAttachSecret) {
                noteSecretPaste(plainText);
            }

            // Check for files first
            for (const item of items) {
                if (item.kind !== "file") {
                    continue;
                }

                const file = item.getAsFile();

                if (file) {
                    files.push(file);
                }
            }

            if (files.length > 0) {
                void handleFileSelect(files);

                // A paste of files alone is the composer's to take. Office apps put a picture of the copied text next to the
                // text itself: the picture is attached, and the text goes on to the long-text check below like any paste.
                if (!pasteHasText(e.clipboardData, files)) {
                    e.preventDefault();

                    return;
                }
            }

            const editorHandle = inputAreaRef.current?.getEditor();
            const editor = editorHandle?.getEditor();

            // A disabled composer takes no paste: left to the editor, which refuses it.
            if (!takesPaste(disabled, editor)) {
                return;
            }

            const plainOnly = editorHandle?.isPlainPaste(e) ?? false;

            // A prompt chip copied from this composer: the editor puts it back, however long its prompt is.
            if (editor && !plainOnly && pastesOwnPrompt(editor, e.clipboardData.getData("text/html"))) {
                return;
            }

            const live = editor && !editor.isDestroyed ? editor.state : undefined;
            const textBeforePaste = live ? live.doc.textBetween(0, live.selection.from, "\n") : useChatUIStore.getState().composerText;
            // A value can be a secret only because of the label it is pasted after.
            const holdsSecret = (copied: string): boolean => canAttachSecret && wouldHold(stripHiddenText(copied).text, textBeforePaste);
            const plan =
                planSecretPaste(e.clipboardData, holdsSecret) ??
                planPaste(e.clipboardData, {
                    inFence: inOpenFence(textBeforePaste),
                    plainOnly,
                    selectedText: live ? live.doc.textBetween(live.selection.from, live.selection.to, "\n") : "",
                });

            // Plain text the editor can paste itself: it does, as it always has.
            if (plan.kind === "default" && !isLongPaste(stripHiddenText(plainText).text)) {
                return;
            }

            e.preventDefault();

            // Read before the conversion and the upload: the caret moves while they run.
            const selection = pasteSelection();
            const stateAtPaste = editor?.state;
            const draftAtPaste = useChatUIStore.getState().composerText;
            const chatKey = getChatKey();
            // Converted text is measured as it lands: a short web page can be a long table.
            // Converted Markdown that opens or ends with a table, fence, heading, list or quote keeps it off the text beside the
            // caret; text as copied, including a conversion's plain-text fallback, goes in as it is.
            const { markdown: converted, text: planned } = plan.kind === "default" ? { markdown: false, text: plainText } : await planText(plan);
            const { removed: pasteRemoved, text: visibleText } = stripHiddenText(planned);
            // From here on the text has a token for each secret in it: the draft, or the file a long paste becomes, never holds a value.
            const { text: pastedText, tokens: secretTokens } = holdPastedSecrets(visibleText, textBeforePaste);

            if (!pastedText) {
                return;
            }

            // Another chat opened while the paste was converted: it is not written there, and the user is told so.
            if (getChatKey() !== chatKey) {
                showError(t`The chat changed before the paste was ready, so it was not inserted.`);

                return;
            }

            // The composer was disabled while the paste was converted: nothing is written, through the editor or the store,
            // and the user is told so.
            if (!takesPaste(disabledRef.current, inputAreaRef.current?.getEditor()?.getEditor())) {
                showInfo(t`The composer was locked before the paste was ready, so it was not inserted.`);

                return;
            }

            if (pasteRemoved > 0) {
                useChatUIStore.getState().noteComposerHiddenRemoved(pasteRemoved);
            }

            if (!isLongPaste(pastedText)) {
                const draft = useChatUIStore.getState().composerText;
                const inserted = converted ? onOwnLines(pastedText, selection.textBefore, selection.textAfter, selection) : pastedText;
                const appended = appendPastedText(draft, pastedText, converted ? breaksBefore(pastedText) : 1);
                const now = inputAreaRef.current?.getEditor();
                const shown = now?.getEditor();

                // While the editor shows the store's draft, the paste goes in only through an editor transaction, so its quote
                // chips stay chips; a rebuild from the text would flatten them. Over the paste-time selection while the document
                // is the one the paste was made in, otherwise at the end, on a line of its own: an edit meanwhile moved the text
                // the caret was in, and the first line gets the breaks it needs there rather than those worked out for the caret.
                if (now && shown && !shown.isDestroyed && shown.state.doc.textBetween(0, shown.state.doc.content.size, "\n") === draft) {
                    if (!(stateAtPaste && now.pasteText(inserted, stateAtPaste)) && !now.appendText(appended.slice(draft.length))) {
                        showInfo(t`The composer was locked before the paste was ready, so it was not inserted.`);
                    }

                    return;
                }

                // No editor, or one the store's draft has not reached yet (it is rebuilt from that text next): the store takes
                // it. A draft changed since the paste would otherwise be written over by the stale document's next change.
                editText(draft === draftAtPaste ? insertPastedText(draft, inserted, selection.start, selection.end) : appended);

                return;
            }

            // The file names its secrets by token. Their chips go in the draft now, not once the file is up: a send pressed meanwhile
            // finds them and asks.
            const before = useChatUIStore.getState().composerText;
            const chips = secretTokens.length === 0 ? "" : appendPastedText(before, secretTokens.join(" ")).slice(before.length);

            if (chips !== "" && inputAreaRef.current?.getEditor()?.appendText(chips) !== true) {
                editText(before + chips);
            }

            // Not read, so it stays a file: neither a failed upload nor Undo puts it in the draft.
            const isUnread = canAttachSecret && pastedText.length > MAX_SECRET_SCAN_CHARS;

            if (isUnread) {
                showInfo(t`This text is too long to check for secrets. Look through the file before you send it.`);
            }

            await attachLongPaste({
                attach: attachTextAsFile,
                canInsert: () => !isUnread && takesPaste(disabledRef.current, inputAreaRef.current?.getEditor()?.getEditor()),
                converted,
                discard: removeAttachment,
                draftAtPaste,
                getAttachmentIds: () => useChatUIStore.getState().composerAttachments.map((attachment) => attachment.id),
                getChatKey,
                // Without the chips: they are this paste's, and a file that fails puts the text back with its own.
                getDraft: () => useChatUIStore.getState().composerText.replace(chips, ""),
                onAttached: (attachmentId) => {
                    if (!isUnread) {
                        announcePasteAttached(attachmentId, pastedText, converted, chips);
                    }
                },
                onNotInserted: () => {
                    showError(t`The pasted text could not be attached and was not inserted.`);
                },
                // A recognised failure was toasted where it was worded; the text is back in the composer.
                onFailure: (error) => {
                    if (!toastedMessages.has(error)) {
                        showError(error);
                    }
                },
                pastedText,
                selection,
                setDraft: editText,
            });
        },
        [
            handleFileSelect,
            announcePasteAttached,
            attachTextAsFile,
            disabled,
            getChatKey,
            canAttachSecret,
            holdPastedSecrets,
            pasteSelection,
            noteSecretPaste,
            removeAttachment,
            editText,
            t,
        ],
    );

    // Handle text change — clear banned content error when user edits.
    // Read bannedContent and setter via getState() so this callback doesn't subscribe
    // to store changes and doesn't need to be recreated when bannedContent changes.
    const handleTextChange = useCallback(
        (value: string) => {
            editText(value);
            promptHistory.onTextChange(value);

            if (useChatUIStore.getState().composerBannedContent) {
                useChatUIStore.getState().setComposerBannedContent(null);
            }
        },
        [editText, promptHistory],
    );

    // Steer: while a reply streams, send the text INTO it; the run takes it at its
    // next step boundary (`chat/steering.ts`). Text only — attachments and
    // reference images go through the queue. The steer shows as a chip in the
    // queue until the reply takes it; one the reply never took (a text-only
    // reply has no step boundary) is sent after it, like a queued message. A
    // refused steer (a group chat, a reply that just ended) is simply queued.
    const { mutateAsync: steerRun } = useMutation(crpc.chat.steering.steerRun.mutationOptions());
    // Into someone else's reply the text is proposed to its owner instead (`chat/teammate-steering.ts`).
    const proposeSteer = useAction(api.chat.teammate_steering.proposeSteer);
    const followUp = followUpControl(useRunnerCapabilities());
    const canSteer = isThreadComposer && !isComparisonValid && Boolean(sseStreamState) && attachments.length === 0 && attachedReferences.length === 0;
    // The person's default for a send during a reply: on, a text-only send joins the reply as a steer. Absent means queue.
    const followUpSteerDefault = useUserSettings().data?.followUpSteer === true;

    const handleSteer = useCallback(() => {
        const streamId = sseStreamState;
        // From the store, as the mark below is: a key pressed right after an edit runs the previous render's handler.
        const steerText = useChatUIStore.getState().composerText;

        if (
            !canSteer ||
            (followUp !== "steer" && followUp !== "steer-restart") ||
            !threadId ||
            !streamId ||
            !steerText.trim() ||
            steerText.length > MAX_PROMPT_CHARS ||
            disabled
        ) {
            return;
        }

        // `/fork` is a command: it never joins the reply as a steer or restarts it, and the draft stays unless the fork is made.
        if (isForkAttempt(steerText)) {
            void runForkCommand(steerText);

            return;
        }

        // A draft that looks like a secret waits for the person's answer first, as a send does.
        if (holdsSecretSend(steerText, "steer")) {
            return;
        }

        if (isOffline) {
            showInfo(t`You are offline. Your message stays here; send it once you are back online.`, { id: "composer-offline-send" });

            return;
        }

        promptHistory.reset();

        // Read before the draft is cleared: the steer, or the queued message it may become, carries it.
        const draftFrom = composerDraftFrom();

        clear();

        if (followUp === "steer-restart") {
            interruptAndSend(threadId, steerText, cancelStream, draftFrom);

            return;
        }

        const { enqueue, settleSteer } = usePromptQueueStore.getState();

        // A message of its own carries them as others' words; added to a running reply they would be the person's.
        if (pullRequestOfLines(steerText) !== undefined) {
            enqueue(threadId, { attachments: [], ...(draftFrom !== undefined && { draftFrom }), text: steerText });
            showInfo(t`These lines are sent as a message of their own, after the reply.`);

            return;
        }

        const proposed = takesTeammates === true;

        // The owner is shown all of a proposed message, so a longer one waits for the reply instead.
        if (proposed && normalizeTeammateSteer(steerText).text === undefined) {
            enqueue(threadId, { attachments: [], ...(draftFrom !== undefined && { draftFrom }), text: steerText });
            showInfo(t`Your message is too long to add to someone else's reply. It will be sent after it.`);

            return;
        }

        // The id is ours, so a call whose answer never came back can still be told
        // apart from a refusal: the chip stays as a steer and the queue's withdrawal
        // (`composer-prompt-queue.tsx`) learns whether the run took it before anything is sent.
        const steerId = crypto.randomUUID();

        // The chip exists before the call is made: the text is in the (persisted)
        // queue the moment it leaves the draft, and a prompt queued while the call
        // is out lands behind it. `pending` keeps the queue from acting on it.
        enqueue(threadId, {
            attachments: [],
            ...(draftFrom !== undefined && { draftFrom }),
            steer: { id: steerId, pending: true, streamId, ...(proposed && { teammate: true }) },
            text: steerText,
        });

        const unanswered = setTimeout(settleSteer, STEER_ANSWER_MS, threadId, steerId, "accepted");

        const target = { steerId, streamId: streamId as Id<"persistentStreams">, text: steerText, threadId: threadId as Id<"threads"> };

        void (proposed ? proposeSteer(target) : steerRun({ ...draftFromField(draftFrom), ...target }))
            .then(() => settleSteer(threadId, steerId, "accepted"))
            .catch((error: unknown) => settleSteer(threadId, steerId, wasRefused(error) ? "refused" : "accepted"))
            .finally(() => clearTimeout(unanswered));
    }, [
        canSteer,
        cancelStream,
        clear,
        isOffline,
        disabled,
        followUp,
        holdsSecretSend,
        promptHistory,
        proposeSteer,
        runForkCommand,
        sseStreamState,
        steerRun,
        t,
        takesTeammates,
        threadId,
    ]);

    const notifyFailedUpload = useCallback(
        (fileName: string) => {
            showError(t`"${fileName}" could not be uploaded, so the message was not sent.`);
        },
        [t],
    );

    // Handle submit — fully synchronous, fire-and-forget network call.
    // Optimistic state (user message + Thinking...) is shown immediately inside
    // sendMessage before the first await. The network request runs in the background.
    // Content safety (banned words) is validated server-side in the /chat/stream endpoint.
    // The account a send belongs to: the user's id, `signed-out` for a guest whose session has loaded, or undefined while
    // it still loads. Only that last case is bound to the account that resolves; a guest who signs in cancels the wait.
    const accountId = sessionData?.user?.id ?? (sessionPending ? undefined : SIGNED_OUT);

    // `true` when the press did something with the draft (sent, queued, held, or said why not); `false` when it refused it
    // without a word, so a send that waited on uploads can say why it did not go out.
    // `explicitQueue` is the queue button's: it queues even where a send would steer. Any other argument (an event from a button) is a send.
    // `onPlainSend` is called right before a plain message goes to `sendMessage`, and only then: not for a queued, steered, held or
    // waiting draft, an empty one, or a command, which `true` also reports. It returns what runs with the send's outcome, which
    // says whether the gateway took the message (`started`).
    // The navigation watch of the latest send-and-next press: released when the send settles, the next press starts, or the composer unmounts.
    const navigationSinceSendRef = useRef<NavigationWatch | null>(null);

    // Ends an earlier send-and-next press's pending handoff: a follow-up queued or steered after it, by any key, means the person stays.
    const disarmAdvance = useCallback((): void => {
        navigationSinceSendRef.current?.stop();
        navigationSinceSendRef.current = null;
    }, []);

    const handleSubmit = useCallback(
        (explicitQueue?: boolean, onPlainSend?: () => (outcome: SendOutcome) => void): boolean => {
            // Read the draft from the store, not the render: a key pressed right after typing runs the handler of
            // the previous render, which still sees the old (possibly empty) draft.
            // The draft's not-typed mark goes with it, down every path out (`draft-origin.ts`).
            const { composerAttachments: draftAttachments, composerDraftFrom: draftFrom, composerText: draftText } = useChatUIStore.getState();

            // The guards every send passes (`core/utils/send-guard.ts`, shared with a media run from the preview dialog), in their order: nothing to
            // send; past the limit (the notice under the input says why, the server would answer with its size limit); a draft that looks like a
            // secret, held once with the choices under the input (the same draft goes on the next press); a send already being made.
            // Read isSubmitting via getState() — it's only needed as a guard here, not in render output.
            // This avoids subscribing to isSubmitting and re-rendering ComposerInput on every submission.
            if (
                draftRefusal({
                    hasAttachments: draftAttachments.length > 0,
                    isBusy: disabled || useChatUIStore.getState().isSubmitting,
                    looksLikeSecret: () => holdsSecretSend(draftText, explicitQueue === true ? "queue" : undefined),
                    text: draftText,
                }) !== undefined
            ) {
                return false;
            }

            const intent = composerSubmitIntent({
                hasAttachments: draftAttachments.length > 0,
                isComparisonValid,
                // Another send in this thread has begun (a guest note's) and its reply does not stream yet: this one waits too.
                // An own media run still generating counts (its placeholder row survives a reload, which `isStreaming` does not): a follow-up queues.
                isStreaming: isStreaming || isMediaRunStoppable || isSendStarting(threadId),
                isThreadComposer,
                text: draftText,
                threadId,
            });

            // `/fork` is decided before any path that keeps the draft to send later: the upload wait and the queue would hand it to the model.
            // With files attached it refuses and keeps both the text and the files.
            if (intent === "fork") {
                void runForkCommand(draftText);

                return true;
            }

            // Before the wait for an upload: a file goes to none of the agents, so there is nothing to wait for. A command is handled below.
            if (
                fanOut.pick !== undefined &&
                intent === "send" &&
                fanOut.refuses({ hasFiles: draftAttachments.length > 0 || useChatUIStore.getState().attachedReferences.length > 0, text: draftText })
            ) {
                return true;
            }

            // Anywhere else the page's words of a note would be dropped without a sign.
            if (
                draftAttachments.some(({ pageNote }) => pageNote !== undefined) &&
                pageNoteRefusal({ isStateless: isStatelessChat(thread), isTextMode }) !== undefined
            ) {
                showInfo(t`Notes on a page go only with a text message to a cloud model, in a chat that keeps its history. Remove them to send this.`, {
                    id: "composer-page-notes",
                });

                return true;
            }

            // A queued message can go to another model by the time it is sent, so its note may never count on being heard.
            const noteReach = intent === "queue" && noteTarget.reach === "heard" ? "varies" : noteTarget.reach;
            const noteRefusal = voiceNoteRefusal({ attachments: draftAttachments, text: draftText }, noteReach);

            if (noteRefusal !== undefined) {
                showInfo(
                    noteRefusal === "refused"
                        ? t`A voice note cannot go with this request. Use a text chat with a cloud model, or remove the note.`
                        : t`The model may not hear this recording, and it has no transcript. Type what you said, then send.`,
                    { id: "composer-voice-note" },
                );

                return true;
            }

            const pendingAttachments = draftAttachments.filter((a) => a.status !== "complete");

            // Text being converted to a file leaves the draft once its upload succeeds, so the wait is for the file alone.
            // Read from the ref: a review that ends with this very press has changed both, and no render has come since.
            const waitedText = [...conversions.current].find((conversion) => conversion.text === draftText)?.rest ?? draftText;

            if (pendingAttachments.length > 0) {
                const failed = pendingAttachments.find((a) => a.status === "error");

                if (failed) {
                    notifyFailedUpload(failed.name);

                    return true;
                }

                // Not sent yet: it waits for these uploads and goes out once they finish, if the draft stays as it is (see the
                // effect after the auto-submit).
                setUploadWait(
                    startUploadWait(
                        { attachments: draftAttachments, references: useChatUIStore.getState().attachedReferences, target: sendTarget, text: waitedText },
                        threadId,
                        accountId,
                    ),
                );

                return true;
            }

            // Every upload is done, so this send goes out now: a wait still pending would read the cleared draft as an edit.
            setUploadWait(null);

            // A follow-up while a reply streams only joins the local queue, which waits for the network before it sends.
            if (
                sendRoute({ canQueue: intent === "queue", isOffline, isStreaming: isStreaming || isMediaRunStoppable || isSendStarting(threadId) }) ===
                "offline"
            ) {
                showInfo(t`You are offline. Your message stays here; send it once you are back online.`, { id: "composer-offline-send" });

                return true;
            }

            promptHistory.reset();

            // `/compact` is a command, not a message: it condenses the thread's context and sends nothing. It runs before the
            // size guard below, because a chat too large to send is the one that most needs compacting.
            // A new chat has no thread yet: the command still runs, and answers that there is nothing to compact.
            if (intent === "compact") {
                clear();
                void compactThread();

                return true;
            }

            // `/clear` starts a fresh context in this thread and sends nothing, as `/compact` does. A new chat has no thread: the
            // command stays in the draft and the hook says why. The draft is cleared only once the reset is written.
            if (intent === "clear") {
                const startedThreadId = threadId;
                const finishClear = async () => {
                    if (!(await clearThreadContext())) {
                        return;
                    }

                    const { mounted, threadId: currentThreadId } = composerStateRef.current;

                    // Only the command goes: an attachment or reference added while the reset was written stays.
                    if (clearsDraftAfterReset({ currentThreadId, draft: useChatUIStore.getState().composerText, mounted, startedThreadId })) {
                        setText("");
                    }
                };

                void finishClear();

                return true;
            }

            // Block submission if context is too large
            if (contextStats.totalChars >= CONTEXT_ERROR_THRESHOLD) {
                return false;
            }

            // The person's default (`followUpSteer`): a text-only send during a reply joins it as a steer, as the Steer button does. A
            // send that cannot steer now (offline, too long, or no steer capability) queues as before.
            // The live draft is read again here: an attachment or reference added after the last render must queue with the text.
            // A guest under invite-only is held for sign-in below, as any send is, so the default never steers for one.
            if (
                intent === "queue" &&
                explicitQueue !== true &&
                followUpSteerDefault &&
                canSteer &&
                followUp === "steer" &&
                !mustSignIn &&
                !disabled &&
                !isOffline &&
                draftAttachments.length === 0 &&
                useChatUIStore.getState().attachedReferences.length === 0 &&
                draftText.trim() !== "" &&
                draftText.length <= MAX_PROMPT_CHARS
            ) {
                disarmAdvance();
                handleSteer();

                return true;
            }

            // A turn is still running: queue instead of sending. The queue sends it
            // when the stream finishes (see ComposerPromptQueue). A composer without a queue waits.
            if (intent === "queue" || intent === "wait") {
                if (intent === "queue" && threadId) {
                    disarmAdvance();
                    usePromptQueueStore.getState().enqueue(
                        threadId,
                        {
                            attachments: draftAttachments,
                            ...(draftFrom !== undefined && { draftFrom }),
                            references: useChatUIStore.getState().attachedReferences,
                            text: draftText,
                        },
                        {
                            thisVisit: queuedBehindTextReply({
                                hasTextStream: isSSEStreaming,
                                isMediaRunStoppable,
                                queue: usePromptQueueStore.getState().queues[threadId]?.items ?? [],
                            }),
                        },
                    );
                    clear();
                }

                // A composer without a queue only waits: nothing happened to the draft.
                return intent === "queue" && Boolean(threadId);
            }

            // A comparison send does not go through `sendMessage`, where a guest's send is held under invite-only, so hold
            // it here: the draft stays and sign-in opens.
            if (mustSignIn && (onSubmitOverride || isComparisonValid)) {
                holdForSignIn(draftText, draftFrom);

                return true;
            }

            // Not under the submitting flag, which every chat's composer reads: the starts take a while, and other chats send meanwhile. This one waits
            // for the starting send (`composerSubmitIntent`).
            if (fanOut.pick !== undefined) {
                markSendStarting(threadId);
                void fanOut
                    .send(
                        draftText,
                        { draftFrom, isTyped: isComposerTyped() },
                        {
                            isStillHere: () => composerStateRef.current.mounted && composerStateRef.current.threadId === undefined,
                            // Words typed meanwhile are another message.
                            onAllSent: () => {
                                if (getComposerText() === draftText) {
                                    clear();
                                }
                            },
                        },
                    )
                    .finally(() => clearSendStarting(threadId));
                onSubmitProp?.();

                return true;
            }

            // Set submitting flag briefly (guards against double-send, cleared inside sendMessage)
            useChatUIStore.getState().setIsSubmitting(true);

            if (onSubmitOverride) {
                prefillsDuringSend.current = [];
                markSendStarting(fanOutKeyOf(threadId));
                // Comparison parent: fan-out to all child threads
                void onSubmitOverride(draftText, draftAttachments, draftFrom)
                    .then((delivered) => {
                        const prefills = prefillsDuringSend.current ?? [];

                        prefillsDuringSend.current = null;

                        // Not delivered everywhere: the whole draft stays, and the override has said why.
                        if (delivered === false) {
                            useChatUIStore.getState().setIsSubmitting(false);

                            return undefined;
                        }

                        // What joined the draft while the send ran (a fix prompt from the header) stays; the sent text goes.
                        // A prefill trims the draft's trailing whitespace before it appends (`textAfterRestore`), so match without it.
                        const now = getComposerText();
                        const sentText = draftText.trimEnd();

                        if (now === draftText) {
                            clear();
                        } else if (now.startsWith(sentText)) {
                            editText(now.slice(sentText.length).trimStart());

                            for (const attachment of draftAttachments) {
                                useChatUIStore.getState().removeAttachment(attachment.id);
                            }
                        } else {
                            // Edited while it went out: what is left is the sent message, so it must not stay to be sent again. The fix
                            // prompts that arrived meanwhile were not sent: they come back, still marked as not typed.
                            clear();

                            // A prompt the person deleted meanwhile stays deleted.
                            const kept = prefills.filter((prefill) => now.includes(prefill));

                            if (kept.length > 0) {
                                setText(kept.join("\n"));
                                markComposerDraft("suggestion");
                            }
                        }

                        useChatUIStore.getState().setIsSubmitting(false);

                        return undefined;
                    })
                    .catch((error: unknown) => {
                        prefillsDuringSend.current = null;
                        // The draft stays to send again; a send still marked as running would block that, and hold prompts back
                        // (`composer-prefill.ts`) until a reload.
                        useChatUIStore.getState().setIsSubmitting(false);

                        throw error;
                    })
                    // After the draft is cleared above.
                    .finally(() => clearSendStarting(fanOutKeyOf(threadId)));
            } else if (isComparisonValid) {
                // Its success clears the whole draft, so what would be added meanwhile waits, as behind any send that is starting.
                markSendStarting(threadId);
                void sendComparisonMessage(draftText, selectedModelsForComparison, draftAttachments, draftFrom)
                    .then(() => {
                        useChatUIStore.getState().setIsSubmitting(false);

                        return undefined;
                    })
                    .finally(() => clearSendStarting(threadId));
            } else {
                // Fire-and-forget: sendMessage updates optimistic state synchronously
                // (clears composer, shows Thinking...) then runs the fetch in the background
                const onSent = onPlainSend?.();
                const sending = sendMessage(draftText, draftAttachments, { draftFrom });

                if (onSent) {
                    // A send that throws has no outcome: the callback still runs, so what it holds is released, and the error goes on as before.
                    const settled = sending.catch((error: unknown) => {
                        onSent({ refused: false, started: false });

                        throw error;
                    });

                    void settled.then(onSent);
                }
            }

            onSubmitProp?.();

            return true;
        },
        [
            canSteer,
            disarmAdvance,
            followUp,
            followUpSteerDefault,
            handleSteer,
            isOffline,
            isSSEStreaming,
            t,
            disabled,
            fanOut,
            getComposerText,
            mustSignIn,
            sendMessage,
            onSubmitProp,
            contextStats,
            isComparisonValid,
            sendComparisonMessage,
            selectedModelsForComparison,
            onSubmitOverride,
            clear,
            promptHistory,
            isStreaming,
            isMediaRunStoppable,
            isThreadComposer,
            threadId,
            compactThread,
            clearThreadContext,
            editText,
            setText,
            notifyFailedUpload,
            accountId,
            sendTarget,
            holdsSecretSend,
            noteTarget,
            runForkCommand,
            isTextMode,
            thread,
        ],
    );

    // The queue button queues explicitly: it never takes the default steer.
    const queueMessage = useCallback((): void => {
        handleSubmit(true);
    }, [handleSubmit]);

    const navigate = useNavigate();
    const router = useRouter();

    useEffect(
        () => () => {
            const watch = navigationSinceSendRef.current;

            // A watch the command handed to `openNextThread` ends there: the pane change it makes can unmount this composer first.
            if (watch && !watch.handedOff) {
                watch.stop();
            }
        },
        [],
    );

    // `composer.sendAndNextThread`: sends the draft, then opens the next thread in the sidebar's order (the new-chat view after the
    // last one). While a reply runs the press is the plain send: it queues or steers the draft as the chord always did, and the
    // thread stays. The move waits for the gateway to take the message (`started` resolves before the reply streams): a draft held
    // for sign-in, refused or failed stays, and so does a person who left.
    const sendAndNextThread = useCallback((): void => {
        // A comparison send fans out to several models and has no single reply to wait for: it stays a plain send.
        if (!isThreadComposer || isComparisonValid) {
            return;
        }

        if (isStreaming || isSendStarting(threadId)) {
            // A follow-up queued or steered here ends an earlier press's handoff (`handleSubmit` disarms it where it queues or steers);
            // a press that does nothing (an empty draft, a command, a wait for uploads) leaves it alone.
            handleSubmit(false);

            return;
        }

        // Chosen now, from the order the person sees as they press the key: the sidebar may re-sort while the send is in flight.
        const next = pickNextThread(useSidebarThreadOrderStore.getState().order, threadId);
        const { visits } = composerStateRef.current;
        const focusedAtPress = document.activeElement;

        // Any navigation that starts after the key press, even one that comes back to this URL before it commits, is the person's own choice.
        // The watch starts only once a plain message is about to go out: an empty draft, a queued or steered one, a slash command or a
        // wait for uploads sends nothing to follow, and leaves no listener behind.
        isNextPressRef.current = true;
        handleSubmit(false, () => {
            navigationSinceSendRef.current?.stop();
            const watch: NavigationWatch = {
                events: 0,
                handedOff: false,
                paneEpoch: paneFocusEpoch(),
                started: false,
                stop: () => {},
                syncPaneEpoch: () => {},
            };

            watch.syncPaneEpoch = () => {
                watch.paneEpoch = paneFocusEpoch();
            };

            watch.stop = router.subscribe("onBeforeNavigate", () => {
                watch.started = true;
                watch.events += 1;
            });
            navigationSinceSendRef.current = watch;

            // The latest press, and no navigation since it: the person's own choice wins over the command's.
            const isCurrent = (): boolean => !watch.started && navigationSinceSendRef.current === watch && paneFocusEpoch() === watch.paneEpoch;

            return (outcome) => {
                const state = composerStateRef.current;

                // Not if the person already left this chat (or left and came back, or is mid-navigation).
                if (!outcome.started || !state.mounted || state.threadId !== threadId || state.visits !== visits || !isCurrent() || next.type === "stay") {
                    watch.stop();

                    return;
                }

                watch.handedOff = true;
                startTransition(() => {
                    void openNextThread(navigate, next, focusedAtPress, isCurrent, watch, router);
                });
            };
        });
        isNextPressRef.current = false;
    }, [handleSubmit, isComparisonValid, isStreaming, isThreadComposer, navigate, router, threadId]);

    // A press a secret held goes on as what it was.
    const goOnWith = useCallback(
        (press: HeldPress): void => {
            if (press === "steer") {
                handleSteer();
            } else if (press === "next") {
                sendAndNextThread();
            } else {
                handleSubmit(press === "queue");
            }
        },
        [handleSteer, handleSubmit, sendAndNextThread],
    );

    // "Send anyway" on the secret notice: this draft is marked as the person's choice, and the press that was held goes out as it was.
    const handleSendSecretAnyway = useCallback((): void => {
        goOnWith(allowSecretDraft(useChatUIStore.getState().composerText));
    }, [allowSecretDraft, goOnWith]);

    // Every row of the review is decided. Only what the person decided is approved: a secret that shows now (or was typed meanwhile)
    // opens the review again instead of going out with the rest.
    const handleSecretsDecided = useCallback((): void => {
        const press = secretReview?.press;

        closeSecretReview();

        if (reopenSecretReview(press)) {
            return;
        }

        allowSecretDraft(useChatUIStore.getState().composerText);

        if (press !== undefined) {
            goOnWith(press.held);
        }
    }, [allowSecretDraft, closeSecretReview, goOnWith, reopenSecretReview, secretReview]);

    // "Send as a new chat" from outside the chat UI (the native shell's Quick
    // Composer — see `core/utils/composer-submit.ts`). Only the full new-thread
    // composer takes it; it fills the text, and the effect below submits once
    // that text has rendered and the composer can send.
    const autoSubmitTextRef = useRef<string | null>(null);
    // Bumped with each request, so a requested text that is already the draft still submits.
    const [autoSubmitRequest, setAutoSubmitRequest] = useState(0);
    const isAutoSubmitTarget = !onSubmitOverride && !compact && isNewThread;

    useEffect(() => {
        if (!isAutoSubmitTarget) {
            return undefined;
        }

        return onComposerSubmitRequest(({ text: requested }) => {
            // Sent from outside the chat (the Quick Composer): like a route's prefill, it is not stored over the chat's saved
            // draft, which comes back once the send ends (`stored-drafts.ts`).
            draftOwnership.prefill = requested;
            autoSubmitTextRef.current = requested;
            useFanOutStore.setState({ cloudText: requested });
            setText(requested);
            // The shell hands over text from outside the page (a share, the Quick Composer): none of it counts as typed here.
            markComposerDraft("shellLink");
            setAutoSubmitRequest((count) => count + 1);
        });
    }, [isAutoSubmitTarget, setText]);

    // The message a visitor sent before signing in (invite-only), sent once a real account's token is on the client.
    // The new-chat composer and a thread's composer both take it: sign-in returns to the URL it started from.
    usePendingSend(!onSubmitOverride && !compact, ({ draftFrom, text: pending }) => {
        draftOwnership.prefill = pending;
        autoSubmitTextRef.current = pending;
        useFanOutStore.setState({ cloudText: pending });
        setText(pending);

        if (draftFrom !== undefined) {
            markComposerDraft(draftFrom);
        }

        setAutoSubmitRequest((count) => count + 1);
    });

    // Files dropped on the dock icon or the sidebar (`core/utils/composer-submit.ts`) are attached the same way as a drop:
    // uploaded, never sent, and only for the account they were dropped for, so the wait for the session comes first.
    useEffect(() => {
        if (!isAutoSubmitTarget || accountId === undefined) {
            return undefined;
        }

        return onComposerAttachRequest(accountId, ({ files }) => {
            void handleFileSelect(files);
        });
    }, [accountId, isAutoSubmitTarget, handleFileSelect]);

    useEffect(() => {
        if (autoSubmitTextRef.current === null || autoSubmitTextRef.current !== text || disabled || isStreaming) {
            return;
        }

        // One attempt: if a guard in `handleSubmit` refuses, the text stays in
        // the composer for the user to send.
        autoSubmitTextRef.current = null;
        handleSubmit();
    }, [autoSubmitRequest, disabled, handleSubmit, isStreaming, text]);

    // A send that waited for uploads settles as they change: it goes out once they all complete, while a failed or removed
    // upload stops it, so an unfinished attachment is never sent.
    useEffect(() => {
        // A conversion of the draft to a file is still running: the wait settles once it has ended, either way.
        if (uploadWait === null || isConverting) {
            return;
        }

        // The session is still loading: the wait settles only once it knows the account it belongs to.
        if (uploadWait.accountId === undefined && accountId === undefined) {
            return;
        }

        // Send was pressed while the session was loading: the wait belongs to the account that resolves first, and only a
        // later change of account cancels it.
        if (uploadWait.accountId === undefined && accountId !== undefined) {
            setUploadWait({ ...uploadWait, accountId });

            return;
        }

        // Settle against the store, as `handleSubmit` reads it, so the draft judged here is the one that goes out.
        const live = useChatUIStore.getState();
        const outcome = settleUploadWait(
            uploadWait,
            { attachments: live.composerAttachments, references: live.attachedReferences, target: sendTarget, text: live.composerText },
            threadId,
            accountId,
        );

        if (outcome.kind === "waiting") {
            return;
        }

        setUploadWait(null);

        switch (outcome.kind) {
            case "edited": {
                showInfo(t`Your message changed while the uploads ran, so it was not sent. Press send to send it.`);

                break;
            }

            case "failed": {
                // The upload's own toast already gave the reason when it recognised the failure: one message is enough.
                if (!toastedMessages.has(outcome.error ?? "")) {
                    notifyFailedUpload(outcome.name);
                }

                break;
            }

            case "retargeted": {
                showInfo(t`The model selection changed while the uploads ran, so the message was not sent. Press send to send it.`);

                break;
            }

            case "send": {
                // `handleSubmit` refuses some drafts without a word (a locked composer, a send in flight, a reply streaming
                // with no queue, a draft too large for the model). Nobody pressed send just now, so the reason is given
                // here, and the draft stays.
                if (!handleSubmit()) {
                    if (contextWarning?.level === "error") {
                        showError(contextWarning.message);
                    } else {
                        showInfo(t`The uploads finished, but the message was not sent. Press send to send it.`);
                    }
                }

                break;
            }

            default: {
                // A chat change cancels the wait without a message: the draft belongs to the chat it was typed in.
                break;
            }
        }
    }, [
        accountId,
        attachedReferences,
        attachments,
        contextWarning,
        isConverting,
        disabled,
        handleSubmit,
        isComparisonValid,
        isStreaming,
        isThreadComposer,
        notifyFailedUpload,
        sendTarget,
        t,
        text,
        threadId,
        uploadWait,
    ]);

    // Handle cancel/stop
    // A manual stop pauses the queue: the chips stay, nothing auto-sends.
    const handleCancel = useCallback(() => {
        // Stopping disarms a send-and-next still waiting for its send to be acknowledged: the person chose to stay.
        navigationSinceSendRef.current?.stop();
        navigationSinceSendRef.current = null;

        if (threadId) {
            usePromptQueueStore.getState().setPaused(threadId, true);
        }

        // A manual stop pauses everything that would send by itself, a send waiting on uploads included; the draft stays.
        setUploadWait(null);
        void cancelStream();
    }, [cancelStream, threadId]);

    // Handle add attachment button
    const handleAddAttachment = useCallback(() => {
        if (!fileInputRef.current) {
            return;
        }

        fileInputRef.current.accept = attachmentAcceptHere();
        fileInputRef.current.click();
    }, []);

    // Screen capture: offered only where `getDisplayMedia` exists. The server
    // snapshot is `false`, so hydration matches and the item appears client-side.
    const canCaptureScreen = useSyncExternalStore(noopSubscribe, isScreenCaptureSupported, getServerSupport);
    const handleCaptureScreen = useCallback(() => {
        void captureScreenOrReport(t`Screen capture failed. Please try again.`).then(async (file) => {
            if (file) {
                await handleFileSelect([file]);
            }

            return undefined;
        });
    }, [handleFileSelect, t]);

    // Handle vault file selection from @ popup — fetch the file and process it
    const handleSelectVaultFile = useCallback(
        async (vaultFile: { _id: string; fileName: string; fileSize: number; fileType: string; url?: string }) => {
            if (!vaultFile.url) {
                return;
            }

            const attachmentId = addAttachment(new File([], vaultFile.fileName, { type: vaultFile.fileType }));

            updateAttachment(attachmentId, { status: "uploading" });

            try {
                const file = await fetchVaultFile(vaultFile.url, vaultFile.fileName, vaultFile.fileType);

                // Replace the placeholder File with the real one
                updateAttachment(attachmentId, { file });

                const result = await attachmentAdapter.upload({
                    file,
                    onProgress: (progress) => {
                        updateAttachment(attachmentId, { progress });
                    },
                });

                updateAttachment(attachmentId, {
                    ...uploadedAttachment(result),
                    progress: 100,
                    status: "complete",
                });
            } catch (error) {
                console.error("Failed to attach vault file:", error);
                updateAttachment(attachmentId, {
                    error: errorMessage(error, t`Failed to attach file`, describeUploadError),
                    status: "error",
                });
            }
        },
        [addAttachment, attachmentAdapter, updateAttachment, t, describeUploadError],
    );

    // "Restore to input" from a sent user message: text replaces the draft, the
    // message's files are re-fetched and re-uploaded as fresh attachments.
    const restoreFile = useCallback(
        async (restoreFileRef: ComposerRestoreFile, index: number) => {
            const attachmentId = addAttachment(new File([], restoreFileRef.filename ?? `attachment-${index + 1}`, { type: restoreFileRef.mediaType }));

            updateAttachment(attachmentId, { status: "uploading" });

            try {
                const file = await loadRestoreFile(restoreFileRef, index);

                updateAttachment(attachmentId, {
                    file,
                    name: file.name,
                    ...(restoreFileRef.voiceTranscript !== undefined && { voiceNote: { transcript: restoreFileRef.voiceTranscript } }),
                });

                const result = await attachmentAdapter.upload({
                    file,
                    onProgress: (progress) => {
                        updateAttachment(attachmentId, { progress });
                    },
                });

                updateAttachment(attachmentId, { ...uploadedAttachment(result), progress: 100, status: "complete" });
            } catch (error) {
                console.error("Failed to restore attachment:", error);
                updateAttachment(attachmentId, {
                    error: errorMessage(error, t`Failed to restore attachment`, describeUploadError),
                    status: "error",
                });
            }
        },
        [addAttachment, attachmentAdapter, updateAttachment, t, describeUploadError],
    );

    // `takenByCloudComposer` leaves a request that quotes lines of a file to the coding-agent composer: this draft is stored and synced.
    useEffect(
        () =>
            onComposerRestore((payload) => {
                promptHistory.reset();

                if (payload.quote) {
                    // The chip goes into the editor itself, so the draft and the editor agree and the sync leaves it alone.
                    // Before the editor exists the quote is kept in the draft as text, so the request is not lost.
                    const editor = inputAreaRef.current?.getEditor()?.getEditor() ?? null;

                    // A restore that does not append replaces the draft, quote or not.
                    setText(quoteRestoreDraft(editor, payload.quote, payload.append === true ? getComposerText() : ""));
                } else {
                    setText(textAfterRestore(getComposerText(), payload));
                }

                // A marked restore marks the draft it joins. One that replaced the draft as a whole leaves none of the old text.
                if (payload.draftFrom !== undefined) {
                    markComposerDraft(payload.draftFrom);
                } else if (payload.append !== true) {
                    useChatUIStore.getState().setComposerDraftFrom(undefined);
                }

                void Promise.all(payload.files.map((file, index) => restoreFile(file, index)));
                inputAreaRef.current?.focus();
            }, takenByCloudComposer),
        [getComposerText, promptHistory, restoreFile, setText],
    );

    const getTextEditor = useCallback(() => inputAreaRef.current?.getEditor()?.getEditor() ?? null, []);

    // Notes on places of a page, handed over by the desktop app (`use-page-notes.ts`): the chat's composer takes its own, the new chat's
    // composer the rest. Never sent: each goes in as a picture that carries the page's words, and the person's words after what is typed.
    useComposerPageNotes(
        prefillThreadOf(threadId, compact, threadLoad) ?? (isAutoSubmitTarget && accountId !== undefined ? null : undefined),
        ({ accountId: takenBy, notes }) => {
            const refusal = refusePageNotes(
                {
                    accountId: takenBy,
                    attachedCount: () => useChatUIStore.getState().composerAttachments.length + useChatUIStore.getState().attachedReferences.length,
                    hasFanOutPick: fanOut.pick !== undefined,
                    hasRoom: () => {
                        const { composerAttachments: attached } = useChatUIStore.getState();
                        const coming = draftPageNotes(notes, attached).pageNotes;

                        return fitsPage(getComposerText(), [...attached, ...coming.map((pageNote) => ({ pageNote }))]);
                    },
                    isDisabled: disabled,
                    isEditing: useChatUIStore.getState().editingMessageId !== null,
                    isStateless: isStatelessChat(thread),
                    isTextMode,
                    maxFiles: MAX_ATTACHED_FILES,
                    mustSignIn,
                    ownAccountId: accountId,
                    prepare: () => {
                        if (threadId) {
                            restoreLiveComposerFor(threadId);
                        }
                    },
                },
                notes.length,
            );

            if (refusal !== undefined) {
                return refusal;
            }

            const store = useChatUIStore.getState();
            const { composerAttachments } = store;

            const added = draftPageNotes(notes, composerAttachments);

            void handleFileSelect(added.files, (attachmentId, index) => {
                updateAttachment(attachmentId, { pageNote: added.pageNotes[index] });
            });
            promptHistory.reset();

            if (store.composerBannedContent) {
                store.setComposerBannedContent(null);
            }

            prefillsDuringSend.current?.push(added.text);
            setText(textAfterRestore(getComposerText(), { append: true, files: [], text: added.text }));
            // The words come from the panel, beside a stranger's: none of it counts as typed here.
            markComposerDraft("shellLink");
            inputAreaRef.current?.focus();

            return "added";
        },
        { awaitStoredDraft: true },
    );

    // A prompt another part of the thread's UI wrote for this thread (`composer-prefill.ts`): added after what is typed,
    // never sent. The same prompt twice is not added twice. A comparison parent's shared composer takes one too: its send
    // fans out through `onSubmitOverride`, but the text belongs to this thread. The thread's parked draft comes back first,
    // so a prompt taken as a pane mounts joins that draft instead of keeping it parked; both also wait for the stored draft
    // (`awaitStoredDraft`): the comparison parent binds one too (`thread.tsx`). The person did not type the prompt, and it quotes host text: the draft is
    // marked as a clicked suggestion, unless it already has a mark.
    useComposerPrefill(
        prefillThreadOf(threadId, compact, threadLoad),
        (prefill, label) => {
            if (threadId) {
                restoreLiveComposerFor(threadId);
            }

            const current = getComposerText();
            // The draft is stored without hidden characters (`setComposerText`), so the same prompt is compared the same way.
            const { text: clean } = stripHiddenText(prefill);

            promptHistory.reset();

            if (!current.includes(clean) && !fitsPage(`${current}\n${clean}`, useChatUIStore.getState().composerAttachments)) {
                showError(t`A message cannot hold more quoted lines. Send the ones in it first.`);

                return;
            }

            if (!current.includes(clean)) {
                // A rejection warning is about the text that was there: typing clears it (`handleTextChange`), so the prompt does too.
                if (useChatUIStore.getState().composerBannedContent) {
                    useChatUIStore.getState().setComposerBannedContent(null);
                }

                prefillsDuringSend.current?.push(clean);
                // A named prompt goes in as a chip. Before the editor exists it is kept in the draft as text, so it is not lost.
                const editor = label === undefined ? null : getTextEditor();

                setText(
                    label === undefined || editor === null
                        ? textAfterRestore(current, { append: true, files: [], text: clean })
                        : promptChipDraft(editor, { label, text: clean }, current),
                );

                if (composerDraftFrom() === undefined) {
                    markComposerDraft("suggestion");
                }
            }

            inputAreaRef.current?.focus();
        },
        { awaitStoredDraft: true },
    );

    // A prompt copied under one account pastes as plain text under the next: its name is not the next one's to see.
    const forgetCopiedPrompts = useEffectEvent(() => {
        const editor = getTextEditor();

        if (editor !== null) {
            forgetPrompts(editor);
        }
    });

    useEffect(() => {
        forgetCopiedPrompts();
    }, [sessionUserId]);

    // Handle "Upload new file" from @ popup — open file dialog
    const handleSelectFileUpload = useCallback(() => {
        mentionFileInputRef.current?.click();
    }, []);

    // Attach a file the composer generated (converted text, a referenced chat) and upload it like any other.
    // Uploads `file` into an attachment that already exists, so it is pending (and blocks sending) from the moment it is added.
    const uploadGeneratedFile = useCallback(
        async (attachmentId: string, file: File, failureLabel: string): Promise<boolean> => {
            try {
                // Store the bytes with the status so the chip and the context-size estimate see the content, not a placeholder.
                updateAttachment(attachmentId, { file, status: "uploading" });

                const result = await attachmentAdapter.upload({
                    file,
                    onProgress: (progress) => {
                        updateAttachment(attachmentId, { progress });
                    },
                });

                updateAttachment(attachmentId, {
                    ...uploadedAttachment(result),
                    progress: 100,
                    status: "complete",
                });

                return true;
            } catch (error) {
                console.error("Failed to attach generated file:", error);
                updateAttachment(attachmentId, {
                    error: errorMessage(error, failureLabel, describeUploadError),
                    status: "error",
                });

                return false;
            }
        },
        [attachmentAdapter, updateAttachment, describeUploadError],
    );

    // Announce a newly failed upload once, unless its toast already did.
    useEffect(() => {
        const seen = announcedFailures.current;
        const failed = attachments.filter((a) => a.status === "error");

        for (const id of seen) {
            if (failed.every((a) => a.id !== id)) {
                seen.delete(id);
            }
        }

        const fresh = failed.find((a) => !seen.has(a.id));

        for (const a of failed) {
            seen.add(a.id);
        }

        if (fresh && !toastedMessages.has(fresh.error ?? "")) {
            setFailureAnnouncement(t`Upload failed: ${fresh.name}`);
        }
    }, [attachments, t]);

    // Re-run a failed upload from the file the attachment kept.
    const retryAttachment = useCallback(
        (attachment: PendingAttachment) => {
            void uploadGeneratedFile(attachment.id, attachment.file, t`Upload failed`);
        },
        [uploadGeneratedFile, t],
    );

    const attachGeneratedFile = useCallback(
        async (file: File, failureLabel: string): Promise<boolean> => await uploadGeneratedFile(addAttachment(file), file, failureLabel),
        [addAttachment, uploadGeneratedFile],
    );

    const voiceNote = useVoiceNoteRecording({
        onClosed: () => inputAreaRef.current?.focus(),
        onRecorded: ({ file, isCut, text: transcript }) => {
            const attachmentId = addAttachment(file);

            updateAttachment(attachmentId, { voiceNote: { transcript, ...(isCut && { isCut }) } });
            void uploadGeneratedFile(attachmentId, file, t`Could not upload the voice note`);
        },
    });
    const canRecord = useSyncExternalStore(noopSubscribe, canCaptureRealtime, getServerSupport);
    // Convert long text to attachment
    const handleConvertToAttachment = useCallback(async () => {
        if (!text.trim()) {
            return;
        }

        // A file is not looked at again: what is a secret in the text leaves it first.
        const draft = holdDraftSecrets();
        // Create a text file from the content
        const blob = new Blob([draft], { type: "text/plain" });
        const timestamp = new Date().toISOString().split("T", 1)[0];
        const file = new File([blob], `text-input-${timestamp}.txt`, { type: "text/plain" });

        // The text stays in the draft (and in its chat) until the upload succeeds. Meanwhile a send waits for the file alone
        // and settles once the conversion ends: with the text cleared it sends the file, and a failure leaves the text.
        const conversion = { rest: secretChipsOf(draft), text: draft };

        conversions.current.add(conversion);
        setConversionsRunning((running) => running + 1);

        if (await attachGeneratedFile(file, t`Conversion failed`)) {
            // As the decisions made during the upload left them.
            const { rest, text: converted } = conversion;

            if (useChatUIStore.getState().composerText === converted) {
                // The chips of its secrets stay: the file holds their tokens, and a send has to ask about them. So does what took the
                // place of one that was decided during the upload.
                editText(rest);
            } else {
                // The draft was edited during the upload: what was typed stays, and a waiting send compares it with the text
                // it was pressed on, so it ends with the edit notice instead of sending the file without it.
                setUploadWait((wait) => (wait === null ? null : { ...wait, text: converted }));
            }
        }

        conversions.current.delete(conversion);
        setConversionsRunning((running) => running - 1);
    }, [text, attachGeneratedFile, editText, holdDraftSecrets, t]);

    // "@" a chat: read it through the thread view's own query (so the usual access and lock checks apply), then attach its text.
    // The attachment is added and pending before the read, so a message sent meanwhile waits for it instead of leaving the chat out.
    const handleSelectChat = useCallback(
        async (chat: ChatReference) => {
            const fileName = chatReferenceFileName(chat.title);
            const attachmentId = addAttachment(new File([], fileName, { type: "text/plain" }));

            updateAttachment(attachmentId, { status: "uploading" });

            try {
                // The thread view's query, through the cRPC factory: the unlock proof and shard routing apply to this read too.
                const messages = await readChatMessages(
                    (args) => queryClient.fetchQuery({ ...crpc.chat.functions.getThreadUIMessages.queryOptions(args, { live: false }), staleTime: 0 }),
                    chat.id,
                );
                const transcript = buildChatTranscript(chat.title, messages);

                await uploadGeneratedFile(attachmentId, new File([transcript], fileName, { type: "text/plain" }), t`Could not attach the chat`);
            } catch (error) {
                console.error("Failed to read the referenced chat:", error);
                updateAttachment(attachmentId, { error: t`Could not read that chat`, status: "error" });
                showError(t`Could not read that chat. If it is locked, unlock it first.`);
            }
        },
        [crpc, queryClient, addAttachment, updateAttachment, uploadGeneratedFile, t],
    );

    // Handle attachment file update (for editing)
    const handleAttachmentUpdate = useCallback(
        async (attachmentId: string, newFile: File) => {
            try {
                const revision = useChatUIStore.getState().composerAttachments.find((attachment) => attachment.id === attachmentId)?.revision ?? 0;

                // A user edit: a send waiting on this file ends rather than send the edited content without a new press.
                updateAttachment(attachmentId, {
                    file: newFile,
                    name: newFile.name,
                    revision: revision + 1,
                    status: "uploading",
                });

                const result = await attachmentAdapter.upload({
                    file: newFile,
                    onProgress: (progress) => {
                        updateAttachment(attachmentId, { progress });
                    },
                });

                updateAttachment(attachmentId, {
                    ...uploadedAttachment(result),
                    progress: 100,
                    status: "complete",
                });
            } catch (error) {
                console.error("Failed to update attachment:", error);
                updateAttachment(attachmentId, {
                    error: errorMessage(error, t`Update failed`, describeUploadError),
                    status: "error",
                });
            }
        },
        [attachmentAdapter, updateAttachment, t, describeUploadError],
    );

    const hasAttachments = attachments.length > 0;
    const hasCompletedAttachments = attachments.some((a) => a.status === "complete");
    const hasAttachedReferences = attachedReferences.length > 0;
    const editingAttachment = editingAttachmentId ? attachments.find((a) => a.id === editingAttachmentId) : null;

    return (
        <div
            className={cn("w-full", className)}
            data-dragging={isDragging}
            onDragEnter={handleDragEnter}
            onDragLeave={handleDragLeave}
            onDragOver={handleDragOver}
            onDrop={handleDrop}
        >
            {/* Hidden file input (attachment button) */}
            <input accept={ATTACHMENT_ACCEPT} className="hidden" multiple onChange={handleFileInputChange} ref={fileInputRef} type="file" />
            {/* Hidden file input (@ mention trigger - dynamic accept) */}
            <input className="hidden" multiple onChange={handleFileInputChange} ref={mentionFileInputRef} type="file" />

            {/* Long text conversion prompt */}
            {!compact && <ComposerLongTextPrompt minLines={10} onConvert={handleConvertToAttachment} text={text} threshold={500} />}

            {/* Text attachment editor dialog */}
            {!compact && editingAttachment && isAnnotatableImage(editingAttachment.file) && (
                <Suspense fallback={null}>
                    <ComposerImageDrawDialog
                        file={editingAttachment.file}
                        onClose={() => setEditingAttachmentId(null)}
                        onDraw={(newFile) => {
                            void handleAttachmentUpdate(editingAttachment.id, newFile);
                        }}
                    />
                </Suspense>
            )}
            {!compact && editingAttachment && editingAttachment.file && !isAnnotatableImage(editingAttachment.file) && (
                <TextAttachmentEditorDialog
                    file={editingAttachment.file}
                    onOpenChange={(open) => {
                        if (!open) {
                            setEditingAttachmentId(null);
                        }
                    }}
                    onUpdate={(newFile) => {
                        void handleAttachmentUpdate(editingAttachment.id, newFile);
                    }}
                    open={!!editingAttachmentId}
                />
            )}

            <span className="sr-only" role="status">
                {failureAnnouncement}
            </span>
            {isThreadComposer && <PromptHistorySource onEntries={promptHistory.setEntries} />}
            {hasVoiceNote && <NoteTargetSource isFanOut={Boolean(onSubmitOverride)} onChange={setNoteTarget} />}
            {(isThreadComposer || !threadId) && <ForkCommandSource onChange={onForkChange} threadId={threadId} />}
            {isThreadComposer && promptSearchOpen && <ComposerPromptSearch onClose={closePromptSearch} onPick={pickSentPrompt} />}
            {isThreadComposer && <TeammateSteerPanel />}
            {isThreadComposer && threadId && <RequestTray key={threadId} threadId={threadId} />}
            {isThreadComposer && (
                <FoldAway>
                    <ComposerPromptQueue />
                </FoldAway>
            )}
            {isThreadComposer && <AutoReadReplies />}
            {isThreadComposer && <CompletionSound />}
            {isThreadComposer && <ReplyCompleteAnnouncement />}
            {isThreadComposer && <TurnStepAnnouncement />}

            <ComposerInputArea
                afterTextarea={
                    compact ? undefined : (
                        <>
                            {/* Talking back and forth is a text chat's: a picture or a clip has nothing to say. */}
                            {!onSubmitOverride && isTextMode && (
                                <VoiceModeButton
                                    disabled={disabled}
                                    unavailable={
                                        fanOut.pick && t`Hands-free mode sends to the cloud, so it is off while your message goes to agents on your computer.`
                                    }
                                />
                            )}
                            <ComposerPromptImprovementButton enabled={improvePrompt} styleOverride={improveStyle} threadId={threadId} />
                        </>
                    )
                }
                attachFrame={compact ? undefined : attachFrame}
                autoFocus={compact ? false : autoFocus}
                bannedWordError={
                    bannedContent && (
                        <span className="inline-flex flex-wrap items-center gap-2">
                            {bannedContent.message}
                            <FlaggedPromptNote
                                draft={text}
                                getEditor={getTextEditor}
                                isFlagged={(prompt) => {
                                    const lower = prompt.toLowerCase();

                                    return bannedContent.words.some((word) => lower.includes(word.toLowerCase()));
                                }}
                            />
                        </span>
                    )
                }
                bannedWordMatches={bannedWordMatches}
                beforeInput={
                    <>
                        {isThreadComposer && <ConnectorSignInNotice />}
                        {fanOut.hasBar && (
                            <Suspense fallback={null}>
                                <FanOutBar onClosed={() => inputAreaRef.current?.focus()} pick={fanOut.pick} projectId={fanOut.projectId} />
                            </Suspense>
                        )}
                        {!compact && <LocalModelGoneNotice threadId={threadId} />}
                        {!compact && (contextWarning || hasAttachments || hasAttachedReferences) && (
                            <div className="space-y-2">
                                {/* Context Warning Banner */}
                                {contextWarning && (
                                    <div
                                        className={cn(
                                            "mx-2 mt-2 flex items-start gap-2 rounded-lg border px-3 py-2",
                                            contextWarning.level === "error" ? "border-destructive/30 bg-destructive/10" : "border-warning/30 bg-warning/10",
                                        )}
                                    >
                                        {contextWarning.level === "error" ? (
                                            <WarningIcon className="text-destructive mt-0.5 size-4 shrink-0" />
                                        ) : (
                                            <InfoIcon className="text-warning-foreground mt-0.5 size-4 shrink-0" />
                                        )}
                                        <p
                                            className={cn(
                                                "text-xs leading-relaxed",
                                                contextWarning.level === "error" ? "text-destructive" : "text-warning-foreground",
                                            )}
                                        >
                                            {contextWarning.message}
                                        </p>
                                    </div>
                                )}

                                {/* Reference images strip — numbered "1, 2, 3..." badges so the order
                                is visible to the user and matches what downstream tools forward. */}
                                {hasAttachedReferences && (
                                    <ReferenceStrip className="mx-2 mt-2" onRemove={removeAttachedReference} references={attachedReferences} />
                                )}

                                {/* Attachments */}
                                {hasAttachments && (
                                    <div className="mb-2 flex flex-wrap gap-2 px-2 pt-2">
                                        {attachments.map((attachment) => (
                                            <AttachmentItem
                                                attachment={attachment}
                                                key={attachment.id}
                                                noteTarget={noteTarget}
                                                removeAttachment={removeAttachment}
                                                retryAttachment={retryAttachment}
                                                setEditingAttachmentId={setEditingAttachmentId}
                                            />
                                        ))}
                                    </div>
                                )}
                                {hasAttachments && <LocalComposerNotice attachments={attachments} />}
                            </div>
                        )}
                    </>
                }
                canQueueWhileStreaming={isThreadComposer && !isComparisonValid}
                currentThreadId={threadId}
                disabled={disabled || isComparisonLoading}
                followUp={followUp}
                hasCompletedAttachments={hasCompletedAttachments}
                hiddenRemoved={hiddenRemoved}
                isHistoryRecalled={isThreadComposer ? promptHistory.isRecalled : undefined}
                isSendWaiting={uploadWait !== null}
                // A media run has no stream: its Stop shows while a run of the person's own is pending (`isMediaRunStoppable`).
                isStreaming={isSSEStreaming || isComparisonLoading || isMediaRunStoppable}
                isUploading={hasUploadingAttachments}
                leading={compact ? undefined : leading}
                maxRows={maxRows}
                nextPromptHeld={hasAttachments || hasAttachedReferences}
                nextPromptScope={threadId}
                nextPromptSuggestion={compact || !suggestPrompt ? null : nextPromptSuggestion}
                onAddAttachment={compact ? undefined : handleAddAttachment}
                onAttachDraftAsFile={draftFitsFile ? handleAttachDraftAsFile : undefined}
                onAttachSecret={compact || !canAttachSecret ? undefined : openAttachSecret}
                onCancel={handleCancel}
                onCaptureScreen={compact || !canCaptureScreen ? undefined : handleCaptureScreen}
                onChange={handleTextChange}
                onDraw={compact ? undefined : onOpenDraw}
                onFork={isThreadComposer && !isComparisonValid && forkReady && !isStreaming ? forkFromMenu : undefined}
                onHistoryNavigate={isThreadComposer ? promptHistory.navigate : undefined}
                onPaste={compact ? undefined : handlePaste}
                onPromptSearch={isThreadComposer && !promptSearchLocked ? openPromptSearch : undefined}
                onQueue={queueMessage}
                onRecordVoiceNote={compact || !canRecord || !isTextMode || hasVoiceNote || fanOut.pick !== undefined ? undefined : voiceNote.start}
                onReviewSecrets={canAttachSecret ? openSecretReview : undefined}
                onSelectChat={compact ? undefined : handleSelectChat}
                onSelectFileUpload={compact ? undefined : handleSelectFileUpload}
                onSelectVaultFile={compact ? undefined : handleSelectVaultFile}
                onSendAndNext={isThreadComposer && !isComparisonValid ? sendAndNextThread : undefined}
                onSteer={canSteer ? handleSteer : undefined}
                onSubmit={handleSubmit}
                placeholder={placeholder ?? t`Type your message...`}
                recordingBar={
                    voiceNote.session ? (
                        <Suspense fallback={null}>
                            <VoiceNoteBar onCancel={voiceNote.close} onRetry={voiceNote.start} session={voiceNote.session} />
                        </Suspense>
                    ) : undefined
                }
                ref={inputAreaRef}
                requestCompletion={compact ? undefined : requestCompletion}
                secretNotice={
                    hasSecret ? (
                        <ComposerSecretNotice
                            onRemove={removeSecret}
                            onSave={canAttachSecret ? openSecretReview : undefined}
                            onSendAnyway={handleSendSecretAnyway}
                        >
                            <FlaggedPromptNote draft={text} getEditor={getTextEditor} isFlagged={(prompt) => secretSpans(prompt).length > 0} />
                        </ComposerSecretNotice>
                    ) : undefined
                }
                tooLongForFile={!draftFitsFile}
                value={text}
            />

            {isAttachingSecret && (
                <Suspense fallback={null}>
                    <AttachSecretDialog
                        onOpenChange={(isOpen) => {
                            if (!isOpen) {
                                closeAttachSecret();
                            }
                        }}
                        onSaved={secretAttached}
                    />
                </Suspense>
            )}

            {secretReview && (
                <Suspense fallback={null}>
                    <ReviewSecretsDialog
                        isCurrent={secretReview.isCurrent}
                        isSending={secretReview.press !== undefined}
                        // A review of other secrets starts over: this one's rows are its own state.
                        key={[...secretReview.missing, ...secretReview.secrets.map((secret) => secret.id)].join(" ")}
                        missing={secretReview.missing}
                        onCancel={closeSecretReview}
                        onDone={handleSecretsDecided}
                        onSettled={settleDraftSecret}
                        secrets={secretReview.secrets}
                    />
                </Suspense>
            )}

            {/* Drag overlay */}
            {isDragging && (
                <div className="border-ring bg-muted/80 absolute inset-0 flex items-center justify-center rounded-lg border-2 border-dashed">
                    <span className="text-foreground">{t`Drop files here`}</span>
                </div>
            )}
        </div>
    );
};

ComposerInput.displayName = "ComposerInput";

export default ComposerInput;
