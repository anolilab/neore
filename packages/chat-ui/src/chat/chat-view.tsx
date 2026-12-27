import { useLingui } from "@lingui/react/macro";
import type { GatewayModel } from "@neore/ai/models";
import { ArrowLeftIcon, NotePencilIcon } from "@phosphor-icons/react";
import type { FC, ReactNode } from "react";
import { useMemo } from "react";

import type { ModelPickerButtonProps } from "../model-picker/model-picker-button";
import { ModelPickerButton } from "../model-picker/model-picker-button";
import type { OrgSwitcherOrganization } from "../org-switcher/org-switcher";
import type { ChatMessage, ToolPart } from "../types/message";
import type { Thread } from "../types/thread";
import cn from "../utils/cn";
import Composer from "./composer";
import MessageList from "./message-list";

interface ChatViewProps {
    activeOrgId?: null | string;
    availableModels: GatewayModel[];
    className?: string;
    components?: {
        DocumentArtifact?: FC<{ documentId: string; kind: string; threadId?: string; title: string; version: number }>;
        McpApp?: FC<{ part: ToolPart; resourceUri: string; serverName: string; toolName: string }>;
        PresentationArtifact?: FC<{ presentationId: string; slideCount: number; styleName?: string; title: string }>;
        toolMeta?: Map<string, { resourceUri: string; serverName: string }>;
    };
    /** Inside the message card, above the text: the page on offer, or what is attached. */
    composerCardSlot?: ReactNode;
    /** Loaded into the composer whenever `id` changes (see `Composer`'s `draft`). */
    composerDraft?: { id: number; keepTyped?: boolean; text: string };
    /** Changes whenever the message box should take focus. */
    composerFocusRequest?: number;
    /** What the message box holds at the start (an unsent draft kept elsewhere). */
    composerInitialText?: string;
    /** Rendered directly above the message box: notices and errors. */
    composerNotice?: ReactNode;
    composerPlaceholder?: string;
    /** Sending waits while a page is read; no reply is shown for it. */
    composerSendBlocked?: boolean;
    /** The tray's bottom edge, after the model picker. */
    composerStrip?: ReactNode;
    /** Shown instead of the default words while the chat has no messages. */
    emptyState?: ReactNode;
    favorites?: string[];
    hasMoreMessages?: boolean;
    /** Replaces the whole header (a new chat has its own). */
    header?: ReactNode;
    /** Extra controls rendered at the end of the header. */
    headerActions?: ReactNode;
    isStopping?: boolean;
    isStreaming: boolean;
    messages: ChatMessage[];
    modelPickerProps?: Partial<ModelPickerButtonProps>;
    onBack?: () => void;
    onBranchMessage?: (id: string) => void;
    /** Told what the message box holds after every change. */
    onComposerTextChange?: (text: string) => void;
    onCopyMessage?: (id: string) => void;
    onLoadMoreMessages?: () => void;
    /** Adds a "New chat" button to the header. */
    onNewChat?: () => void;
    onPinMessage?: (id: string) => void;
    onRegenerateMessage?: (id: string) => void;
    onSelectModel: (modelId: string) => void;
    onSendMessage: (text: string) => void;
    /** Shown as Stop on the message box while a reply runs. */
    onStop?: () => void;
    onSwitchOrg?: (orgId: null | string) => void;
    onToggleFavorite?: (modelId: string) => void;
    organizations?: OrgSwitcherOrganization[];
    selectedModelId: string;
    thread: Thread;
}

const ChatView = ({
    availableModels,
    className,
    components,
    composerCardSlot,
    composerDraft,
    composerFocusRequest,
    composerInitialText,
    composerNotice,
    composerPlaceholder,
    composerSendBlocked,
    composerStrip,
    emptyState,
    favorites,
    hasMoreMessages = false,
    header,
    headerActions,
    isStopping,
    isStreaming,
    messages,
    modelPickerProps,
    onBack,
    onBranchMessage,
    onComposerTextChange,
    onCopyMessage,
    onLoadMoreMessages,
    onNewChat,
    onPinMessage,
    onRegenerateMessage,
    onSelectModel,
    onSendMessage,
    onStop,
    onToggleFavorite,
    selectedModelId,
    thread,
}: ChatViewProps) => {
    const { t } = useLingui();
    const title = thread.title || t`New chat`;
    // One stable map for the list, so its memoised rows only change with the catalog.
    const modelNames = useMemo(() => new Map(availableModels.flatMap((model) => (model.name ? [[model.id, model.name] as const] : []))), [availableModels]);

    return (
        <div className={cn("bg-surface-main text-foreground flex h-full flex-col", className)}>
            {header ?? (
                <header className="border-border flex shrink-0 items-center gap-1 border-b px-2 py-2">
                    {onBack && (
                        <button
                            aria-label={t`Go back`}
                            className={cn(
                                "text-muted-foreground hover:bg-accent hover:text-foreground flex size-8 shrink-0 items-center justify-center rounded-full",
                                "focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
                                "transition-colors",
                            )}
                            onClick={onBack}
                            type="button"
                        >
                            <ArrowLeftIcon aria-hidden="true" className="size-4" />
                        </button>
                    )}

                    <h1 className="min-w-0 flex-1 truncate ps-1 text-sm font-semibold outline-none" data-initial-focus tabIndex={-1} title={title}>
                        {title}
                    </h1>

                    {headerActions}

                    {onNewChat && (
                        <button
                            aria-label={t`New chat`}
                            className={cn(
                                "text-muted-foreground hover:bg-accent hover:text-foreground flex size-8 shrink-0 items-center justify-center rounded-full",
                                "focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
                                "transition-colors",
                            )}
                            onClick={onNewChat}
                            type="button"
                        >
                            <NotePencilIcon aria-hidden="true" className="size-4" />
                        </button>
                    )}
                </header>
            )}

            {/* ── Message list ────────────────────────────────────────────── */}
            <div className="min-h-0 flex-1">
                <MessageList
                    components={components}
                    emptyState={emptyState}
                    hasMore={hasMoreMessages}
                    isStreaming={isStreaming}
                    messages={messages}
                    modelNames={modelNames}
                    onBranchMessage={onBranchMessage}
                    onCopyMessage={onCopyMessage}
                    onLoadMore={onLoadMoreMessages}
                    onPinMessage={onPinMessage}
                    onRegenerateMessage={onRegenerateMessage}
                />
            </div>

            {/* ── Composer ────────────────────────────────────────────────── */}
            <div className="shrink-0">
                {composerNotice}
                <Composer
                    cardSlot={composerCardSlot}
                    disabled={false}
                    draft={composerDraft}
                    focusRequest={composerFocusRequest}
                    initialText={composerInitialText}
                    isSendBlocked={composerSendBlocked}
                    isStopping={isStopping}
                    isStreaming={isStreaming}
                    onSend={onSendMessage}
                    onStop={onStop}
                    onTextChange={onComposerTextChange}
                    placeholder={composerPlaceholder ?? t`Message...`}
                    strip={
                        <>
                            <ModelPickerButton
                                className="text-muted-foreground hover:text-foreground h-8 max-w-[200px] px-2.5 text-xs"
                                disabled={isStreaming}
                                favorites={favorites}
                                modelId={selectedModelId}
                                models={availableModels}
                                onSelect={onSelectModel}
                                onToggleFavorite={onToggleFavorite}
                                size="sm"
                                variant="ghost"
                                {...modelPickerProps}
                            />
                            {composerStrip}
                        </>
                    }
                />
            </div>
        </div>
    );
};

export default ChatView;
