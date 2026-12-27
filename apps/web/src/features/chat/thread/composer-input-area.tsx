"use client";

/**
 * ComposerInputArea - Shared input row component
 *
 * The visual input row with attachment button, separator, tiptap editor, and action buttons.
 * Uses tiptap for the input area, providing:
 * - Slash commands (/model, /prompt, /skill)
 * - File @ mentions for attachments
 * - Variable autocomplete ({{variable}})
 * - Banned word highlighting via ProseMirror decorations
 * - Enter to submit, Shift+Enter for newline
 *
 * Used by both chat ComposerInput and landing composer.
 */

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { FollowUpControl } from "@neore/ai/capabilities";
import { MAX_PROMPT_CHARS } from "@neore/ai/constants";
import { buttonVariants } from "@neore/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/responsive-dropdown-menu";
import { Separator } from "@neore/ui/components/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import {
    ArrowElbowDownRightIcon,
    ArrowUpIcon,
    CircleNotchIcon,
    KeyIcon,
    ListPlusIcon,
    MonitorIcon,
    PencilSimpleIcon,
    PlusIcon,
    SquareIcon,
    UploadSimpleIcon,
    VoicemailIcon,
} from "@phosphor-icons/react";
import { clsx } from "clsx";
import type { ReactNode } from "react";
import { lazy, Suspense, useId, useImperativeHandle, useRef } from "react";

import type { PromptHistoryDirection } from "@/features/chat/core/utils/prompt-history";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import type { PromptVariable } from "@/features/prompts/lib/prompt-variables";

import type { ChatReference } from "./chat-reference";
import { FoldAway } from "./composer-fold";
import { ComposerLengthNotice } from "./composer-length-notice";
import ComposerTextCounter from "./composer-text-counter";
import type { ComposerTiptapEditorRef } from "./composer-tiptap/composer-tiptap-editor";
import { ComposerTiptapEditor } from "./composer-tiptap/composer-tiptap-editor";
import type { BannedWordMatch } from "./composer-tiptap/extensions/banned-word-decoration";
import type { VaultFileRef } from "./composer-tiptap/file-mention-popup";
import type { GhostRequest } from "./composer-tiptap/ghost-completion-controller";
import { sendShortcutLabel } from "./composer-tiptap/send-behavior";
import { COMPOSER_CARD, COMPOSER_ROUND_CONTROL, ComposerRunning } from "./composer-tray";

const ComposerVoiceInput = lazy(() => import("./composer-voice-input"));

interface ComposerInputAreaProps {
    /** Content to render between editor and submit button (e.g., prompt improvement button) */
    afterTextarea?: ReactNode;
    /** Stands in for the plus as the attachment control: a large frame beside the text (the picture's shape). */
    attachFrame?: ReactNode;
    /** Auto focus on mount */
    autoFocus?: boolean;
    /** Banned word error message */
    bannedWordError?: ReactNode;
    /** Banned word matches for highlighting */
    bannedWordMatches?: BannedWordMatch[];
    /** Content to render before the input row (e.g., attachment previews) */
    beforeInput?: ReactNode;

    /**
     * While streaming, also show a "queue message" button next to Stop. The
     * submit handler decides what queuing means; Enter already reaches it.
     */
    canQueueWhileStreaming?: boolean;

    /** Show compact version */
    compact?: boolean;

    /** The chat being typed into; the @ popup does not offer it as a reference */
    currentThreadId?: string;
    /** Custom variables for {{variable}} autocomplete */
    customVariables?: PromptVariable[];
    /** Whether input is disabled */
    disabled?: boolean;

    /**
     * How the runner takes a message sent while it works (`followUpControl`). Only a steer
     * shows the button; omitted, it reads as "none", so a runner that did not say hides it.
     */
    followUp?: FollowUpControl;

    /** Whether the draft has a finished upload; with one, an empty text can still be sent. */
    hasCompletedAttachments?: boolean;

    /** Hidden characters taken out of the draft; shown as a notice */
    hiddenRemoved?: number;
    /** Whether a recalled prompt is showing, see `ComposerTiptapEditor` */
    isHistoryRecalled?: () => boolean;
    /** A send was pressed while uploads run and waits for them: the send button shows the pending state */
    isSendWaiting?: boolean;
    /** Whether streaming is active (shows stop button) */
    isStreaming?: boolean;
    /** Whether file uploads are in progress (the send stays enabled and goes out once they finish) */
    isUploading?: boolean;
    /** A control beside the text that is not the attachment one (the voice, when the message is read aloud) */
    leading?: ReactNode;
    /** Max rows for editor */
    maxRows?: number;
    /** The suggestion is held back while the composer holds attachments; see the editor. */
    nextPromptHeld?: boolean;
    /** The chat the suggestion belongs to: the same text in another chat is placed again. */
    nextPromptScope?: string | null;
    /** The suggested next prompt after a reply, as ghost text; `null` or omit for none. See `ComposerTiptapEditor`. */
    nextPromptSuggestion?: string | null;
    /** Called when attachment button is clicked */
    onAddAttachment?: () => void;
    /** Moves an over-the-cap draft into a text attachment; the length notice offers it. Leave out where it would not fit. */
    onAttachDraftAsFile?: () => void;
    /** Called when "Attach a secret" is chosen; omit where it is not offered */
    onAttachSecret?: () => void;
    /** Called when cancel/stop is clicked */
    onCancel?: () => void;
    /** Called when "Capture screen" is chosen; omit where screen capture is unsupported */
    onCaptureScreen?: () => void;
    /** Called when text changes */
    onChange: (value: string) => void;
    /** Called when the draw button is clicked */
    onDraw?: () => void;
    /** Runs `/fork`, see `ComposerTiptapEditor`. */
    onFork?: () => Promise<boolean>;
    /** Prompt-history navigation, see `ComposerTiptapEditor` */
    onHistoryNavigate?: (direction: PromptHistoryDirection) => string | null;
    /** Called on paste */
    onPaste?: (event: React.ClipboardEvent) => void;
    /** Ctrl+R prompt search, see `ComposerTiptapEditor` */
    onPromptSearch?: () => boolean;
    /** The queue button's own action: it queues even where Enter would steer (`onSubmit` is the send). */
    onQueue?: () => void;
    /** Called when "Record voice note" is chosen; omit where one cannot be recorded or sent */
    onRecordVoiceNote?: () => void;
    /** Opens the review of the secrets held out of the draft. */
    onReviewSecrets?: () => void;
    /** Called when a chat is selected from the @ popup, to attach its text */
    onSelectChat?: (chat: ChatReference) => void;
    /** Called when "Upload new file" is selected from the @ popup */
    onSelectFileUpload?: () => void;

    /** Called when a vault file is selected from the @ popup */
    onSelectVaultFile?: (file: VaultFileRef) => void;

    /** Send, then open the next thread in the sidebar, see `ComposerTiptapEditor`. */
    onSendAndNext?: () => void;

    /**
     * While streaming, a "Steer" button sends the text INTO the running reply,
     * which takes it at its next step. Omit where steering is not offered.
     */
    onSteer?: () => void;
    /** Called on submit (Enter without Shift) */
    onSubmit: () => void;
    /** Placeholder text */
    placeholder?: string;
    /** Takes the place of the text row while a voice note is recorded. The editor stays mounted behind it, so the draft keeps its state. */
    recordingBar?: ReactNode;
    /** Ghost-text autocomplete source; omit to turn it off. See `ComposerTiptapEditor`. */
    requestCompletion?: GhostRequest;
    /** Shown under the input when the draft looks like a secret; see `ComposerSecretNotice`. */
    secretNotice?: ReactNode;
    /** Slash commands, @ mentions and variable suggestions (they read the user's data). Default on. */
    suggestions?: boolean;
    /** The over-the-cap draft would not fit even as a file, so the notice offers none. */
    tooLongForFile?: boolean;
    /** Text value */
    value: string;
}

export interface ComposerInputAreaRef {
    blur: () => void;
    focus: () => void;
    getEditor: () => ComposerTiptapEditorRef | null;
}

const ComposerInputArea = ({
    afterTextarea,
    attachFrame,
    autoFocus = true,
    bannedWordError,
    bannedWordMatches,
    onAttachDraftAsFile,
    onAttachSecret,
    beforeInput,
    canQueueWhileStreaming = false,
    onQueue,
    compact = false,
    customVariables,
    disabled = false,
    followUp = "none",
    hiddenRemoved = 0,
    hasCompletedAttachments = false,
    isStreaming = false,
    isSendWaiting = false,
    isUploading = false,
    leading,
    maxRows = 5,
    onAddAttachment,
    onCancel,
    onCaptureScreen,
    currentThreadId,
    onChange,
    onDraw,
    onHistoryNavigate,
    onPromptSearch,
    onReviewSecrets,
    isHistoryRecalled,
    onPaste,
    onRecordVoiceNote,
    onSelectChat,
    onSelectFileUpload,
    onSelectVaultFile,
    onFork,
    onSendAndNext,
    onSteer,
    onSubmit,
    nextPromptScope,
    nextPromptHeld,
    nextPromptSuggestion,
    placeholder,
    recordingBar,
    ref,
    requestCompletion,
    secretNotice,
    suggestions = true,
    tooLongForFile = false,
    value,
}: ComposerInputAreaProps & { ref?: React.RefObject<ComposerInputAreaRef | null> }) => {
    const { t } = useLingui();
    const sendShortcut = useUIStateStore((state) => sendShortcutLabel(state.preferences.sendBehavior));
    const sendTooltip = sendShortcut ? t`Send message (${sendShortcut})` : t`Send message`;
    // Inside `t`: a bare `plural()` compiles to the global i18n, which ignores the active locale.
    const hiddenNotice =
        hiddenRemoved > 0
            ? // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
              t`${plural(hiddenRemoved, { one: "# invisible character was removed from your message.", other: "# invisible characters were removed from your message." })}`
            : "";
    const tiptapRef = useRef<ComposerTiptapEditorRef>(null);

    useImperativeHandle(ref, () => {
        return {
            blur: () => tiptapRef.current?.blur(),
            focus: () => tiptapRef.current?.focus(),
            getEditor: () => tiptapRef.current,
        };
    }, []);

    const isEmpty = !value.trim();
    // A draft with only a finished attachment is sendable, so it needs the send control as much as typed text does.
    const canSend = !isEmpty || hasCompletedAttachments;
    // A draft, a file, a reference or a recording is what the person is busy with: the box stays open for it, and opens when one is put in (`composer-fold.tsx`).
    const keepsOpen = canSend || isUploading || nextPromptHeld === true || Boolean(recordingBar);

    // A send pressed during an upload waits for it, and the button says so until the send goes out.
    // The send keeps its name while uploads run. The tooltip says what the press does, and the status region announces a wait.
    const uploadTooltip = isSendWaiting ? t`Sending once uploads finish…` : t`Send when uploads finish`;
    // While a reply streams the queue button is the visible control, so it shows that a send now waits, as the send button does.
    const queueUploadTooltip = isSendWaiting ? t`Sending once uploads finish…` : t`Waiting for uploads to complete…`;
    // Over the cap the handlers refuse to send; the buttons say so instead of doing nothing.
    const isOverCap = value.length > MAX_PROMPT_CHARS;
    const lengthNoticeId = useId();
    const overCapDescription = isOverCap ? lengthNoticeId : undefined;

    const hasAttachMenu = Boolean(onDraw || onCaptureScreen || onAttachSecret || onRecordVoiceNote);
    const controlShape = compact ? "my-1.5 size-[30px] rounded-[9px]" : COMPOSER_ROUND_CONTROL;
    const attachClass = attachFrame
        ? "bg-muted text-muted-foreground hover:text-foreground focus-visible:ring-ring group/frame grid size-24 shrink-0 place-items-center rounded-[14px] outline-none focus-visible:ring-2 disabled:opacity-50 max-sm:size-21"
        : cn(buttonVariants({ size: "icon", variant: "ghost" }), controlShape);
    const attachIcon = attachFrame ?? <PlusIcon aria-hidden="true" className="text-foreground size-4 dark:text-white" />;

    const stopButton = compact ? (
        <Tooltip>
            <TooltipTrigger
                render={
                    <button
                        aria-label={t`Stop generating`}
                        className={cn(buttonVariants({ size: "icon", variant: "default" }), controlShape)}
                        onClick={onCancel}
                        type="button"
                    >
                        <SquareIcon className="size-4 animate-pulse" />
                    </button>
                }
            />
            <TooltipContent side="bottom">{t`Stop generating`}</TooltipContent>
        </Tooltip>
    ) : null;

    const attachControl = onAddAttachment && (
        <Tooltip>
            {/* When draw or screen capture is available, fold the actions into a dropdown */}
            {hasAttachMenu ? (
                <DropdownMenu>
                    {/* TooltipTrigger wraps DropdownMenuTrigger: Base UI merges hover handlers from both onto the final <button> element */}
                    <TooltipTrigger
                        render={
                            <DropdownMenuTrigger
                                render={
                                    <button aria-label={t`Add attachment`} className={attachClass} disabled={disabled} type="button">
                                        {attachIcon}
                                    </button>
                                }
                            />
                        }
                    />
                    <DropdownMenuContent side="top">
                        <DropdownMenuItem onClick={onAddAttachment}>
                            <UploadSimpleIcon />
                            {t`Upload file`}
                        </DropdownMenuItem>
                        {onDraw && (
                            <DropdownMenuItem onClick={onDraw}>
                                <PencilSimpleIcon />
                                {t`Draw image`}
                            </DropdownMenuItem>
                        )}
                        {onCaptureScreen && (
                            <DropdownMenuItem onClick={onCaptureScreen}>
                                <MonitorIcon aria-hidden="true" />
                                {t`Capture screen`}
                            </DropdownMenuItem>
                        )}
                        {onRecordVoiceNote && (
                            <DropdownMenuItem onClick={onRecordVoiceNote}>
                                <VoicemailIcon aria-hidden="true" />
                                {t`Record voice note`}
                            </DropdownMenuItem>
                        )}
                        {onAttachSecret && (
                            <DropdownMenuItem onClick={onAttachSecret}>
                                <KeyIcon aria-hidden="true" />
                                {t`Attach a secret`}
                            </DropdownMenuItem>
                        )}
                    </DropdownMenuContent>
                </DropdownMenu>
            ) : (
                <TooltipTrigger
                    render={
                        <button aria-label={t`Add attachment`} className={attachClass} disabled={disabled} onClick={onAddAttachment} type="button">
                            {attachIcon}
                        </button>
                    }
                />
            )}
            <TooltipContent side="bottom">{t`Add attachment`}</TooltipContent>
        </Tooltip>
    );

    /* Tiptap editor with slash commands, @ mentions, variables, and banned word highlighting */
    const editor = (
        <div className={clsx("relative", compact ? "w-120 grow" : "px-3.5 pt-1", compact && onAddAttachment && "ml-1.5")}>
            <ComposerTextCounter text={value} threshold={300} />
            <ComposerTiptapEditor
                autoFocus={autoFocus}
                bannedWordMatches={bannedWordMatches}
                currentThreadId={currentThreadId}
                customVariables={customVariables}
                describedBy={overCapDescription}
                disabled={disabled}
                invalid={isOverCap}
                isHistoryRecalled={isHistoryRecalled}
                isStreaming={isStreaming}
                maxRows={maxRows}
                nextPromptHeld={nextPromptHeld}
                nextPromptScope={nextPromptScope}
                nextPromptSuggestion={nextPromptSuggestion}
                onCancel={onCancel}
                onChange={onChange}
                onFork={onFork}
                onHistoryNavigate={onHistoryNavigate}
                onPaste={onPaste}
                onPromptSearch={onPromptSearch}
                onReviewSecrets={onReviewSecrets}
                onSelectChat={onSelectChat}
                onSelectFileUpload={onSelectFileUpload}
                onSelectVaultFile={onSelectVaultFile}
                onSendAndNext={onSendAndNext}
                onSubmit={onSubmit}
                placeholder={placeholder}
                ref={tiptapRef}
                requestCompletion={requestCompletion}
                suggestions={suggestions}
                value={value}
            />
        </div>
    );

    /* Voice input (empty) and send, or steer and queue while a reply runs.
       Voice input stays mounted with hidden prop so active recognition sessions
       survive when transcribed text makes the input non-empty. */
    const actions = isStreaming ? (
        <>
            {onSteer && (followUp === "steer" || followUp === "steer-restart") && canSend && !isUploading && (
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <button
                                aria-describedby={overCapDescription}
                                aria-label={followUp === "steer-restart" ? t`Interrupt and restart` : t`Steer the reply`}
                                className={cn(buttonVariants({ size: "icon", variant: "outline" }), controlShape)}
                                disabled={disabled || isOverCap}
                                onClick={onSteer}
                                type="button"
                            >
                                <ArrowElbowDownRightIcon aria-hidden="true" className="size-4" />
                            </button>
                        }
                    />
                    <TooltipContent side="bottom">
                        {followUp === "steer-restart"
                            ? t`Interrupt and restart — stops the current reply and sends this`
                            : t`Steer — the current reply reads this at its next step`}
                    </TooltipContent>
                </Tooltip>
            )}
            {canQueueWhileStreaming && (canSend || isUploading) && (
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <button
                                aria-describedby={overCapDescription}
                                aria-label={isUploading ? t`Waiting for uploads to complete…` : t`Queue message`}
                                className={cn(buttonVariants({ size: "icon", variant: "outline" }), controlShape)}
                                disabled={disabled || isUploading || isOverCap}
                                onClick={onQueue ?? onSubmit}
                                type="button"
                            >
                                {isUploading ? (
                                    <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin" />
                                ) : (
                                    <ListPlusIcon aria-hidden="true" className="size-4" />
                                )}
                            </button>
                        }
                    />
                    <TooltipContent side="bottom">{isUploading ? queueUploadTooltip : t`Queue message — sends when the current reply finishes`}</TooltipContent>
                </Tooltip>
            )}
            {stopButton}
        </>
    ) : (
        <>
            {/* Unmounted while a voice note is recorded: that ends a dictation, and its shortcut cannot open the microphone again. */}
            {!recordingBar && (
                <Suspense fallback={null}>
                    <ComposerVoiceInput compact={compact} disabled={disabled} hidden={!isEmpty || isUploading} threadId={currentThreadId} />
                </Suspense>
            )}
            {(!compact || canSend || isUploading) && (
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <button
                                aria-describedby={overCapDescription}
                                aria-label={t`Send message`}
                                // It turns on with the first letter and off with the last: no fade for something that happens on every message.
                                className={cn(buttonVariants({ size: "icon", variant: "default" }), controlShape, "transition-none")}
                                disabled={disabled || isOverCap || !(canSend || isUploading)}
                                onClick={onSubmit}
                                type="button"
                            >
                                {isSendWaiting ? <CircleNotchIcon className="size-4 animate-spin" /> : <ArrowUpIcon aria-hidden="true" className="size-4.5" />}
                            </button>
                        }
                    />
                    <TooltipContent side="bottom">{isUploading ? uploadTooltip : sendTooltip}</TooltipContent>
                </Tooltip>
            )}
        </>
    );

    return (
        <>
            {isStreaming && !compact && <ComposerRunning onStop={onCancel} stopName={t`Stop generating`} />}
            <FoldAway holdsField when={isStreaming}>
                <div className={clsx("w-full", !compact && COMPOSER_CARD)} data-keeps-open={keepsOpen || undefined}>
                    {/* Before input content (attachments, etc.) */}
                    {beforeInput}

                    {recordingBar && (
                        <div className={clsx("flex w-full items-center gap-2", !compact && "px-3 py-1")}>
                            <div className="min-w-0 flex-1">{recordingBar}</div>
                            {isStreaming && stopButton}
                        </div>
                    )}

                    {compact ? (
                        <div className={clsx("w-full flex-row items-center justify-between gap-2", recordingBar ? "hidden" : "flex")}>
                            {attachControl}
                            {editor}
                            {!recordingBar && afterTextarea}
                            {!afterTextarea && (
                                <div className="flex self-stretch py-1.5">
                                    <Separator className="h-full" orientation="vertical" />
                                </div>
                            )}
                            {actions}
                        </div>
                    ) : (
                        <div className={clsx("w-full", recordingBar ? "hidden" : "flex")}>
                            {(attachFrame || leading) && <div className="flex shrink-0 items-center py-2 ps-2">{attachFrame ? attachControl : leading}</div>}
                            <div className="flex min-w-0 grow flex-col justify-between">
                                {editor}
                                <FoldAway>
                                    <div className="flex items-center gap-1 px-2 pb-2">
                                        {!attachFrame && attachControl}
                                        <div className="grow" />
                                        {!recordingBar && afterTextarea}
                                        {actions}
                                    </div>
                                </FoldAway>
                            </div>
                        </div>
                    )}

                    {/* Banned word error message */}
                    {bannedWordError && <div className="px-3 pb-2 text-sm text-red-600 dark:text-red-400">{bannedWordError}</div>}

                    {/* Always mounted so a screen reader announces the change when it appears */}
                    <div aria-live="polite" className="text-muted-foreground px-3 text-xs" role="status">
                        {hiddenNotice}
                    </div>
                    {/* A send that starts waiting for uploads is announced here; the send button keeps its name */}
                    <div aria-live="polite" className="sr-only">
                        {isSendWaiting ? t`Sending once uploads finish…` : null}
                    </div>
                    <ComposerLengthNotice chars={value.length} id={lengthNoticeId} onAttachAsFile={onAttachDraftAsFile} tooLongForFile={tooLongForFile} />
                    {secretNotice}
                </div>
            </FoldAway>
        </>
    );
};

ComposerInputArea.displayName = "ComposerInputArea";

export default ComposerInputArea;
