import { useLingui } from "@lingui/react/macro";
import type { FC, ReactNode } from "react";
import { memo, useEffect, useRef } from "react";

import type { ChatMessage, ToolPart } from "../types/message";
import cn from "../utils/cn";
import MessageItem from "./message-item";

interface MessageListProps {
    components?: {
        DocumentArtifact?: FC<{ documentId: string; kind: string; title: string; version: number }>;
        McpApp?: FC<{ part: ToolPart; resourceUri: string; serverName: string; toolName: string }>;
        PresentationArtifact?: FC<{ presentationId: string; slideCount: number; styleName?: string; title: string }>;
        toolMeta?: Map<string, { resourceUri: string; serverName: string }>;
    };
    /** Shown instead of the default words while there are no messages. */
    emptyState?: ReactNode;
    hasMore?: boolean;
    isStreaming?: boolean;
    messages: ChatMessage[];
    /** Display names by model id, for the line under a reply. A model missing from it shows its id. */
    modelNames?: ReadonlyMap<string, string>;
    onBranchMessage?: (id: string) => void;
    onCopyMessage?: (id: string) => void;
    onLoadMore?: () => void;
    onPinMessage?: (id: string) => void;
    onRegenerateMessage?: (id: string) => void;
}

const MessageList = memo(
    ({
        components,
        emptyState,
        hasMore = false,
        isStreaming = false,
        messages,
        modelNames,
        onBranchMessage,
        onCopyMessage,
        onLoadMore,
        onPinMessage,
        onRegenerateMessage,
    }: MessageListProps) => {
        const { t } = useLingui();
        const bottomRef = useRef<HTMLDivElement>(null);
        const containerRef = useRef<HTMLDivElement>(null);
        const lastMessageId = messages.at(-1)?.id;
        const previousLastMessageId = useRef(lastMessageId);

        // Auto-scroll to bottom when streaming or a new last message arrives (not when older ones are prepended)
        useEffect(() => {
            const shouldScroll = isStreaming || lastMessageId !== previousLastMessageId.current;

            if (shouldScroll && bottomRef.current) {
                bottomRef.current.scrollIntoView({ behavior: "smooth", block: "end" });
            }

            previousLastMessageId.current = lastMessageId;
        }, [isStreaming, lastMessageId]);

        if (messages.length === 0) {
            return (
                emptyState ?? (
                    <div className="flex h-full flex-col items-center justify-center gap-1 text-center">
                        <p className="text-foreground text-sm font-medium">{t`Start a conversation`}</p>
                        <p className="text-muted-foreground text-xs">{t`Send a message to begin`}</p>
                    </div>
                )
            );
        }

        return (
            <div className={cn("flex h-full flex-col overflow-y-auto")} ref={containerRef}>
                <div className="flex flex-col gap-4 px-4 py-4">
                    {/* Load earlier messages */}
                    {hasMore && (
                        <div className="flex justify-center">
                            <button
                                className={cn(
                                    "rounded-full px-3 py-1.5 text-xs font-medium",
                                    "text-muted-foreground hover:bg-accent hover:text-foreground",
                                    "focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
                                    "transition-colors",
                                )}
                                onClick={onLoadMore}
                                type="button"
                            >
                                {t`Load earlier messages`}
                            </button>
                        </div>
                    )}

                    {/* Messages */}
                    {messages.map((message, index) => {
                        const isLast = index === messages.length - 1;

                        return (
                            <MessageItem
                                components={components}
                                isLast={isLast}
                                isStreaming={isStreaming}
                                key={message.id}
                                message={message}
                                modelName={message.model ? modelNames?.get(message.model) : undefined}
                                onBranch={onBranchMessage ? () => onBranchMessage(message.id) : undefined}
                                onCopy={onCopyMessage ? () => onCopyMessage(message.id) : undefined}
                                onPin={onPinMessage ? () => onPinMessage(message.id) : undefined}
                                onRegenerate={onRegenerateMessage ? () => onRegenerateMessage(message.id) : undefined}
                            />
                        );
                    })}

                    {/* Bottom anchor for auto-scroll */}
                    <div aria-hidden="true" ref={bottomRef} />
                </div>
            </div>
        );
    },
);

export default MessageList;
