"use client";

/**
 * MessageItem - Single message container with hover/copy state
 *
 * Receives UIMessage as prop and renders the appropriate layout
 * based on message role (user, assistant, system).
 */

import { Trans, useLingui } from "@lingui/react/macro";
import type { AgentSwitchPart } from "@neore/backend/agent/agent-switch-validators";
import type { ContextResetPart } from "@neore/backend/agent/context-reset-shape";
import type { OwnTurnPart } from "@neore/backend/agent/own-turn-shape";
import { editableTextOf } from "@neore/backend/attached-parts";
import type { Id } from "@neore/backend/dataModel";
import { getVisibleUserText } from "@neore/chat-ui/utils/page-context";
import { Message, MessageAction, MessageActions, MessageContent as MessageContentWrapper } from "@neore/ui/components/ai-elements/message";
import { Button } from "@neore/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/dropdown-menu";
import cn from "@neore/ui/utils/cn";
import { formatNumber } from "@neore/ui/utils/locale-format";
import { useMutation } from "@tanstack/react-query";
import {
    CheckIcon,
    ChevronDownIcon,
    CopyIcon,
    DownloadIcon,
    FileTextIcon,
    Gauge,
    GitBranch,
    HardDrive,
    Hash,
    ImageIcon,
    MicIcon,
    PencilIcon,
    PinIcon,
    RefreshCwIcon,
    Timer,
    VideoIcon,
} from "lucide-react";
import type { FC, ReactNode } from "react";
import { memo, useCallback, useState } from "react";
import { toast } from "sonner";

import { findModelById } from "@/components/model-picker/utilities";
import RestoreFilesAction from "@/features/chat/checkpoints/restore-files-action";
import { useChatActions, useChatThreadIdentity } from "@/features/chat/core/context/chat-context";
import { useThreadManager } from "@/features/chat/core/hooks/use-thread-manager";
import { isValidThreadId } from "@/features/chat/core/hooks/use-validated-thread";
import { useChatUIStore, useMessageInteractionState } from "@/features/chat/core/stores/chat-ui-store";
import { carriesFileQuote } from "@/features/chat/files/file-quote";
import MessageSelectCheckbox from "@/features/chat/forward/message-select-checkbox";
import SelectMessagesAction from "@/features/chat/forward/select-messages-action";
import { MessageSpeakerLabel } from "@/features/chat/group/speaker-label";
import { REVIEW_MESSAGE_START } from "@/features/chat/host/diff-comments";
import MessageTranslation from "@/features/chat/translation/message-translation";
import TranslateAction from "@/features/chat/translation/translate-action";
import SaveEvalCaseAction from "@/features/evals/components/save-eval-case-action";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";
import type { UIMessage } from "@/lib/agent";
import { trackEvent } from "@/lib/analytics";
import { saveBlob } from "@/lib/download";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import AgentSwitchDivider from "./agent-switch-divider";
import ConnectorStateCard from "./connector-state-card";
import ContextResetDivider from "./context-reset-divider";
import CopyPromptLinkAction from "./copy-prompt-link-action";
import ForkBranchDialog from "./fork-branch-dialog";
import formatMessageTime from "./format-message-time";
import GenerationModelMenu from "./generation-model-menu";
import HostChangesOfThread from "./host-changes-of-thread";
import HostQuestionsRecord from "./host-questions-record";
import MemoryUsageAction from "./memory-usage-action";
import { MessageRunByLine, UserMessageLead } from "./message-author";
import MessageBranchSwitcher from "./message-branch-switcher";
import MessageContent from "./message-content";
import MessageCostBadge from "./message-cost-badge";
import MessageModelBadge from "./message-model-badge";
import OwnTurnDivider from "./own-turn-divider";
import ReadAloudAction from "./read-aloud-action";
import RestoreToInputAction from "./restore-to-input-action";
import ReviewFollowUp from "./review-follow-up";
import UsageLimitNote from "./usage-limit-note";
import UsageLimitOffer from "./usage-limit-offer";

/** Format tokens/sec as "220.65 tok/s". */
const formatTokPerSec = (tokPerSec: number): string => `${tokPerSec.toFixed(1)} tok/s`;

/** Format a duration in milliseconds to a compact string like "0.41s". */
const formatDuration = (ms: number): string => `${(ms / 1000).toFixed(2)}s`;

/** Renders tok/s, total tokens, first-token latency and cost for a completed assistant message; "Local" instead of a cost for one that ran on the person's own computer or model server. */
const MessageStatsBar: FC<{ cost: UIMessage["cost"]; isLinked: boolean; isLocal: boolean; usage: UIMessage["usage"] }> = ({
    cost,
    isLinked,
    isLocal: isLocalReply,
    usage,
}) => {
    const { i18n, t } = useLingui();
    const isLocal = isLocalReply || isLinked;

    if (!usage && !cost && !isLocal) {
        return null;
    }

    const completionTokens = usage?.completionTokens ?? 0;
    const durationMs = usage?.durationMs;
    const ttftMs = usage?.ttftMs;
    const tokPerSec = durationMs && durationMs > 0 && completionTokens > 0 ? (completionTokens / durationMs) * 1000 : null;

    if (tokPerSec === null && completionTokens === 0 && ttftMs === undefined && !cost && !isLocal) {
        return null;
    }

    return (
        <div className="text-muted-foreground flex items-center gap-3 text-xs">
            {tokPerSec !== null && (
                <span className="flex items-center gap-1">
                    <Gauge aria-hidden="true" className="size-3 shrink-0" />
                    {formatTokPerSec(tokPerSec)}
                </span>
            )}
            {completionTokens > 0 && (
                <span className="flex items-center gap-1">
                    <Hash aria-hidden="true" className="size-3 shrink-0" />
                    {formatNumber(completionTokens, i18n.locale)} tok
                </span>
            )}
            {ttftMs !== undefined && (
                <span className="flex items-center gap-1">
                    <Timer aria-hidden="true" className="size-3 shrink-0" />
                    {formatDuration(ttftMs)}
                </span>
            )}
            {isLocal && (
                <span className="flex items-center gap-1">
                    <HardDrive aria-hidden="true" className="size-3 shrink-0" />
                    {isLinked ? t`Local, linked server` : t`Local`}
                </span>
            )}
            {cost && !isLocal && <MessageCostBadge cost={cost} usage={usage} />}
        </div>
    );
};

interface MessageItemProps {
    className?: string;
    components?: {
        ActionBar?: FC<ActionBarProps>;
        AssistantMessage?: FC<AssistantMessageRendererProps>;
        SystemMessage?: FC<SystemMessageRendererProps>;
        UserMessage?: FC<UserMessageRendererProps>;
    };
    index: number;
    isLast?: boolean;
    isStreaming?: boolean;
    maxWidth?: string;
    message: UIMessage;
}

interface UserMessageRendererProps {
    actionBar?: ReactNode;
    children: ReactNode;
    isLast?: boolean;
    isPending?: boolean;
    /** The row, to say who wrote it when a third person did. */
    message: UIMessage;
}

interface AssistantMessageRendererProps {
    actionBar?: ReactNode;
    children: ReactNode;
    isLast?: boolean;
    message: UIMessage;
}

interface SystemMessageRendererProps {
    children: ReactNode;
}

interface ActionBarProps {
    isCopied: boolean;
    isHovered: boolean;
    isStreaming: boolean;
    message: UIMessage;
    messageIndex: number;
    onCopy: () => void;
    onCopyPlain: () => void;
    onEdit?: () => void;
    onReload?: () => void;
}

/**
 * Default User Message renderer
 * Uses Message and MessageContentWrapper from AI elements.
 */
const DefaultUserMessage: FC<UserMessageRendererProps> = ({ actionBar, children, isLast, isPending, message }) => (
    <Message
        className={cn(
            "relative grid w-full max-w-(--thread-max-width) auto-rows-auto grid-cols-[minmax(72px,1fr)_auto] gap-y-2 [&:where(>*)]:col-start-2",
            isLast ? "pb-0" : "pb-(--density-message-gap)",
            isPending && "opacity-70",
        )}
        from="user"
    >
        <UserMessageLead message={message} />
        {/* Attachments would go here */}
        <MessageContentWrapper className="message-text group-[.is-user]:surface-flat col-start-2 row-start-2 rounded-3xl px-5 py-(--density-bubble-py) wrap-break-word group-[.is-user]:rounded-[14px] group-[.is-user]:bg-(--surface-flat) group-[.is-user]:px-3.5 group-[.is-user]:py-2.5">
            {children}
        </MessageContentWrapper>
        {!isPending && actionBar}
    </Message>
);

/**
 * Default Assistant Message renderer
 * Uses Message and MessageContentWrapper from AI elements.
 */
const DefaultAssistantMessage: FC<AssistantMessageRendererProps> = ({ actionBar, children, isLast, message }) => {
    // `UIMessage["metadata"]` is generic and resolves to `unknown` here; the agent tags rate-limit
    // failures with `errorType`.
    const hasRateLimitError = (message.metadata as { errorType?: string } | undefined)?.errorType === "rate_limit";

    return (
        <Message
            className={cn(
                "relative grid w-full max-w-(--thread-max-width) grid-cols-[auto_auto_minmax(0,1fr)] grid-rows-[auto_1fr] gap-y-2",
                isLast ? "pb-0" : "pb-(--density-message-gap)",
            )}
            from="assistant"
        >
            <span className="sr-only">
                <Trans>Assistant Reply:</Trans>{" "}
            </span>
            <MessageContentWrapper
                className={cn(
                    // Full width, not the content wrapper's fit-to-content: cards in a reply (tool approvals, tool calls) span the column.
                    "message-text col-span-2 col-start-2 row-start-1 w-full text-[length:var(--assistant-body-size)] leading-(--assistant-body-leading) wrap-break-word",
                    hasRateLimitError ? "text-destructive dark:text-red-400" : "text-foreground dark:text-white",
                )}
            >
                <MessageRunByLine message={message} />
                <MessageSpeakerLabel message={message} />
                {children}
                <MessageTranslation message={message} />
            </MessageContentWrapper>
            {actionBar}
        </Message>
    );
};

/**
 * Default System Message renderer
 * Uses Message and MessageContentWrapper from AI elements.
 */
const DefaultSystemMessage: FC<SystemMessageRendererProps> = ({ children }) => (
    <Message
        className="message-text mx-auto mb-4 max-w-(--thread-max-width) rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm text-gray-600 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-400"
        from="system"
    >
        <span className="sr-only">
            <Trans>System message:</Trans>{" "}
        </span>
        <MessageContentWrapper>{children}</MessageContentWrapper>
    </Message>
);

/** Seeded and local rows can lack a creation time, and formatting NaN throws during render. */
const hasCreationTime = (message: UIMessage): boolean => Number.isFinite(message._creationTime) && message._creationTime > 0;

/** The creation time, when Show Timestamps is on. Its own component, so a row without the action bar (a system message) shows it too. */
const MessageTimestamp: FC<{ message: UIMessage }> = ({ message }) => {
    const { i18n } = useLingui();
    const showTimestamps = useUIStateStore((state) => state.preferences.showTimestamps);

    if (!showTimestamps || !hasCreationTime(message)) {
        return null;
    }

    return (
        <time
            className="text-muted-foreground ml-1 text-xs tabular-nums"
            dateTime={new Date(message._creationTime).toISOString()}
            title={new Date(message._creationTime).toLocaleString(i18n.locale)}
        >
            {formatMessageTime(message._creationTime, i18n.locale)}
        </time>
    );
};

/**
 * Default Action Bar - Full featured with image/video/voice generation
 * Uses MessageActions and MessageAction from AI elements
 */
const DefaultActionBar: FC<ActionBarProps> = memo(({ isCopied, isHovered, isStreaming, message, messageIndex, onCopy, onCopyPlain, onEdit, onReload }) => {
    const { model: currentModel, threadId } = useChatThreadIdentity();
    const models = useFeatureFlaggedModels();
    const crpc = useCRPC();
    const { createBranch } = useThreadManager(true);
    const [isForkDialogOpen, setIsForkDialogOpen] = useState(false);
    const { mutate: createPin } = useMutation(crpc.chat.pins.functions.createPin.mutationOptions());
    const { t } = useLingui();

    // Hide action bar while streaming
    if (isStreaming) {
        return null;
    }

    const isTextModel = (findModelById(models, currentModel)?.mode ?? "text") === "text";

    // Compute mode-specific models from hook data
    const imageModel = models.find((m) => m.enabled && m.mode === "image");
    const videoModel = models.find((m) => m.enabled && m.mode === "video");
    const voiceModel = models.find((m) => m.enabled && m.mode === "speech-to-text");

    // Check if message has copyable content
    const hasCopyableContent = message.parts.some((p) => p.type === "text" && p.text.length > 0);

    // Compute the text content from message parts once
    // Excludes an attached web page's wrapped text (see `getVisibleUserText`).
    const messageText = getVisibleUserText(message);

    const handleForkBranch = () => {
        if (!isValidThreadId(threadId)) {
            return;
        }

        setIsForkDialogOpen(true);
    };

    const handleCreateBranch = async (branchTitle: string) => {
        if (!isValidThreadId(threadId)) {
            setIsForkDialogOpen(false);

            return;
        }

        try {
            await createBranch(threadId, messageIndex, branchTitle, message.id);
            setIsForkDialogOpen(false);
        } catch (error) {
            console.error("Failed to create branch:", error);
            throw error;
        }
    };

    const handlePin = () => {
        if (!threadId) {
            return;
        }

        createPin(
            // `threadId` comes from the chat context, which is seeded from the
            // `/chat/$threadId` route param, so it is a plain string naming a real thread.
            { messageId: message.id, messageRole: message.role, selectedText: messageText || undefined, threadId: threadId as Id<"threads"> },
            {
                onError: (error) => showError(error as Error),
                onSuccess: () => {
                    trackEvent("message_pinned", { has_note: false, kind: "message" });
                    useChatUIStore.getState().setActiveRightSidebarTab("pins");
                },
            },
        );
    };

    const isAssistant = message.role === "assistant";
    const isUser = message.role === "user";
    // A pin keeps its text on the server, where nothing marks it as lines of a file: such a prompt is not offered for pinning.
    const canPin = !(isUser && carriesFileQuote(messageText));

    return (
        <>
            <MessageActions
                className={cn(
                    "transition-opacity",
                    isUser ? "col-start-2 row-start-3 -ml-1 justify-end" : "col-start-3 row-start-2 -ml-1",
                    // A message with alternatives keeps its bar visible so the
                    // version switcher is discoverable; focus reveals it for keyboards.
                    isHovered || message.branch ? "opacity-100" : "opacity-0 focus-within:opacity-100",
                )}
            >
                {message.branch && isValidThreadId(threadId) && <MessageBranchSwitcher branch={message.branch} threadId={threadId} />}

                <MessageAction onClick={onCopy} tooltip={isCopied ? t`Copied!` : t`Copy`}>
                    {isCopied ? <CheckIcon className="size-4" /> : <CopyIcon className="size-4" />}
                </MessageAction>

                {/* A page-only message has parts to copy but no visible text, so its download and copy would be empty. */}
                {hasCopyableContent && messageText.length > 0 && (
                    <DropdownMenu>
                        <DropdownMenuTrigger
                            render={
                                <Button aria-label={t`More copy options`} size="icon-sm" type="button" variant="ghost">
                                    <ChevronDownIcon aria-hidden="true" className="size-3.5" />
                                </Button>
                            }
                        />
                        <DropdownMenuContent align="start">
                            <DropdownMenuItem onClick={onCopyPlain}>
                                <FileTextIcon aria-hidden="true" className="size-4" />
                                {t`Copy as plain text`}
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => saveBlob(new Blob([messageText], { type: "text/markdown" }), "message.md")}>
                                <DownloadIcon aria-hidden="true" className="size-4" />
                                {t`Download as Markdown`}
                            </DropdownMenuItem>
                        </DropdownMenuContent>
                    </DropdownMenu>
                )}

                {(isAssistant || isUser) && isTextModel && canPin && (
                    <MessageAction onClick={handlePin} tooltip={t`Pin message`}>
                        <PinIcon className="size-4" />
                    </MessageAction>
                )}

                {isAssistant && onReload && (
                    <MessageAction onClick={onReload} tooltip={t`Regenerate`}>
                        <RefreshCwIcon className="size-4" />
                    </MessageAction>
                )}

                {onEdit && (isUser || isValidThreadId(threadId)) && (
                    <MessageAction onClick={onEdit} tooltip={t`Edit`}>
                        <PencilIcon className="size-4" />
                    </MessageAction>
                )}

                {isUser && <RestoreToInputAction message={message} />}

                {isUser && <RestoreFilesAction messageId={message.id} />}

                {isUser && <CopyPromptLinkAction message={message} />}

                {(isAssistant || isUser) && isTextModel && <SelectMessagesAction messageId={message.id} />}

                {isAssistant && isValidThreadId(threadId) && (
                    <MessageAction onClick={handleForkBranch} tooltip={t`Fork conversation`}>
                        <GitBranch className="size-4" />
                    </MessageAction>
                )}

                {isAssistant && hasCopyableContent && <ReadAloudAction messageId={message.id} text={messageText} />}

                {isAssistant && hasCopyableContent && <TranslateAction messageId={message.id} />}

                {isAssistant && message.memoryUsage && <MemoryUsageAction usage={message.memoryUsage} />}

                {isAssistant && hasCopyableContent && isTextModel && <SaveEvalCaseAction message={message} />}

                {isAssistant && hasCopyableContent && imageModel && (
                    <GenerationModelMenu
                        icon={<ImageIcon className="size-4" />}
                        messageText={messageText}
                        mode="image"
                        threadId={threadId}
                        tooltip={t`Generate image`}
                    />
                )}

                {isAssistant && hasCopyableContent && videoModel && (
                    <GenerationModelMenu
                        icon={<VideoIcon className="size-4" />}
                        messageText={messageText}
                        mode="video"
                        threadId={threadId}
                        tooltip={t`Generate video`}
                    />
                )}

                {isAssistant && hasCopyableContent && voiceModel && (
                    <GenerationModelMenu
                        icon={<MicIcon className="size-4" />}
                        messageText={messageText}
                        mode="speech-to-text"
                        threadId={threadId}
                        tooltip={t`Generate voice`}
                    />
                )}

                {isAssistant && (
                    <>
                        <div className="grow" />
                        <MessageStatsBar
                            cost={message.cost}
                            isLinked={message.linkedServer === true}
                            isLocal={message.localReply === true}
                            usage={message.usage}
                        />
                        <div className="grow" />
                        <MessageModelBadge model={message.model} />
                    </>
                )}

                <MessageTimestamp message={message} />
            </MessageActions>

            {isAssistant && <ForkBranchDialog onCancel={() => setIsForkDialogOpen(false)} onCreate={handleCreateBranch} open={isForkDialogOpen} />}
        </>
    );
});

DefaultActionBar.displayName = "DefaultActionBar";

/**
 * Main MessageItem component
 */
const EMPTY_COMPONENTS: NonNullable<MessageItemProps["components"]> = {};

/** A finished reply with visible text; the server edits that text in place (`agent_branches.editAssistantReply`). */
const canEditReply = (message: UIMessage): boolean => message.role === "assistant" && message.status === "success" && message.text.trim() !== "";

const MessageItem: FC<MessageItemProps> = memo(
    ({ className, components, index, isLast: isLastProp, isStreaming: isStreamingProp, maxWidth: maxWidthProp, message }) => {
        const isLast = isLastProp ?? false;
        const isStreaming = isStreamingProp ?? false;
        const maxWidth = maxWidthProp ?? "var(--thread-max-width)";
        const {
            ActionBar = DefaultActionBar,
            AssistantMessage = DefaultAssistantMessage,
            SystemMessage = DefaultSystemMessage,
            UserMessage = DefaultUserMessage,
        } = components ?? EMPTY_COMPONENTS;

        // Interaction state
        const { isCopied, isHovered, setHovered } = useMessageInteractionState(message.id);

        // Actions
        const { copyMessage, reloadMessage } = useChatActions();

        const messageIsStreaming = isStreaming || message.status === "streaming";

        // Handlers
        const handleMouseEnter = useCallback(() => {
            if (!messageIsStreaming) {
                setHovered(true);
            }
        }, [messageIsStreaming, setHovered]);

        const handleMouseLeave = useCallback(() => {
            setHovered(false);
        }, [setHovered]);

        const handleCopy = useCallback(() => {
            copyMessage(message.id);
        }, [copyMessage, message.id]);

        const handleCopyPlain = useCallback(() => {
            copyMessage(message.id, "plain");
        }, [copyMessage, message.id]);

        const { t } = useLingui();

        const handleReload = useCallback(async () => {
            const started = await reloadMessage(message.id);

            // The prompt is on a page that is not loaded: say so, rather than doing nothing.
            if (started === false) {
                toast.error(t`Load the earlier messages, then try again: this reply's prompt is not loaded.`);
            } else if (started === "model-unavailable") {
                // A local reply is not sent to another model: the viewer selects the model that wrote it.
                toast.error(t`Select the model that wrote this reply to continue it.`);
            }
        }, [reloadMessage, message.id, t]);

        const handleEdit = useCallback(() => {
            useChatUIStore.getState().startEditing(message.id, message.role === "user" ? editableTextOf(message) : message.text);
        }, [message]);

        // Render content
        const content = (
            <>
                {message.role !== "system" && <MessageSelectCheckbox disabled={messageIsStreaming || message.status === "pending"} message={message} />}
                <MessageContent isStreaming={messageIsStreaming} message={message} />
                {message.role === "assistant" && message.usageLimit && <UsageLimitNote resetAt={message.usageLimit.resetAt} />}
                {message.role === "assistant" && message.usageLimit && isLast && <UsageLimitOffer />}
                {message.role === "assistant" && message.hostChanges && <HostChangesOfThread changes={message.hostChanges} messageId={message.id} />}
                {message.role === "assistant" && message.hostQuestions && <HostQuestionsRecord questions={message.hostQuestions} />}
                {message.role === "assistant" && message.connectorStates && <ConnectorStateCard parts={message.connectorStates} replyUserId={message.userId} />}
                {/* A failed last local reply can be asked again: the same prompt, saved as a sibling reply. A gateway failure keeps its own Retry. */}
                {message.role === "assistant" && message.status === "failed" && isLast && message.localReply === true && (
                    <Button className="mb-2 min-h-11 gap-1.5" onClick={handleReload} size="default" variant="outline">
                        <RefreshCwIcon aria-hidden="true" className="size-4" />
                        <Trans>Continue</Trans>
                    </Button>
                )}
            </>
        );

        // Render action bar
        const actionBar = (
            <ActionBar
                isCopied={isCopied}
                isHovered={isHovered}
                isStreaming={messageIsStreaming}
                message={message}
                messageIndex={index}
                onCopy={handleCopy}
                onCopyPlain={handleCopyPlain}
                onEdit={message.role === "user" || canEditReply(message) ? handleEdit : undefined}
                onReload={message.role === "assistant" ? handleReload : undefined}
            />
        );

        // A prompt that quotes lines of a file is kept out of analytics capture whole: its bubble, its edit box, its translation and its
        // select box are all inside this element. `data-file-quote` lets a selection in it be told apart (`text-selection-menu.tsx`).
        const carriesQuote = message.role === "user" && carriesFileQuote(getVisibleUserText(message));

        // Container props
        const containerProps = {
            className: cn("message-item", carriesQuote && "ph-no-capture", className),
            "data-file-quote": carriesQuote ? "" : undefined,
            "data-message-id": message.id,
            "data-message-index": index,
            "data-message-role": message.role,
            onMouseEnter: handleMouseEnter,
            onMouseLeave: handleMouseLeave,
            style: { "--thread-max-width": maxWidth } as React.CSSProperties,
        };

        // Render based on role
        if (message.role === "user") {
            return (
                <div {...containerProps}>
                    <UserMessage actionBar={actionBar} isLast={isLast} isPending={message.status === "pending"} message={message}>
                        {content}
                    </UserMessage>
                    {/* Only what looks like a review follows the message list; every other row is told apart by this one check. */}
                    {message.text.startsWith(REVIEW_MESSAGE_START) && <ReviewFollowUp isLast={isLast} message={message} />}
                </div>
            );
        }

        if (message.role === "assistant") {
            return (
                <div {...containerProps}>
                    <AssistantMessage actionBar={actionBar} isLast={isLast} message={message}>
                        {content}
                    </AssistantMessage>
                </div>
            );
        }

        if (message.role === "system") {
            const agentSwitch = message.parts.find((part) => part.type === "data-agentSwitch");

            if (agentSwitch && "data" in agentSwitch) {
                return (
                    <div {...containerProps}>
                        <AgentSwitchDivider part={agentSwitch.data as AgentSwitchPart} />
                        {isLast && <UsageLimitOffer />}
                    </div>
                );
            }

            const contextReset = message.parts.find((part) => part.type === "data-contextReset");

            if (contextReset) {
                return (
                    <div {...containerProps}>
                        <ContextResetDivider reason={"data" in contextReset ? (contextReset.data as ContextResetPart | undefined)?.reason : undefined} />
                    </div>
                );
            }

            const ownTurn = message.parts.find((part) => part.type === "data-ownTurn");

            if (ownTurn && "data" in ownTurn) {
                return (
                    <div {...containerProps}>
                        <OwnTurnDivider part={ownTurn.data as OwnTurnPart} />
                    </div>
                );
            }

            return (
                <div {...containerProps}>
                    <SystemMessage>{content}</SystemMessage>
                    <MessageTimestamp message={message} />
                </div>
            );
        }

        // Unknown role - render as assistant style
        return (
            <div {...containerProps}>
                <AssistantMessage actionBar={actionBar} isLast={isLast} message={message}>
                    {content}
                </AssistantMessage>
            </div>
        );
    },
);

MessageItem.displayName = "MessageItem";

export default MessageItem;
