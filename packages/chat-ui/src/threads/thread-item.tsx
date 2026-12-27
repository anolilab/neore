import { useLingui } from "@lingui/react/macro";
import { HashIcon, PushPinIcon, TrashIcon } from "@phosphor-icons/react";
import { useState } from "react";

import type { Thread } from "../types/thread";
import cn from "../utils/cn";
import { formatCompactAge } from "../utils/compact-age";

interface ThreadItemProps {
    isSelected?: boolean;
    onArchive?: () => void;
    onDelete?: () => void;
    onPin?: () => void;
    onSelect: () => void;
    thread: Thread;
}

const SOURCE_LABELS: Record<string, string> = {
    discord: "Discord",
    slack: "Slack",
    telegram: "Telegram",
};

const SourceBadge = ({ source }: { source: string }) => {
    const label = SOURCE_LABELS[source] ?? source;

    return (
        <span className="bg-muted text-muted-foreground inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10px] leading-none font-medium">
            <HashIcon aria-hidden="true" className="size-2.5" />
            {label}
        </span>
    );
};

const ThreadItem = ({ isSelected = false, onArchive, onDelete, onPin, onSelect, thread }: ThreadItemProps) => {
    const { i18n, t } = useLingui();
    const [isHovered, setIsHovered] = useState(false);

    const title = thread.title || t`New chat`;
    const age = formatCompactAge(thread.createdAt ?? thread._creationTime, i18n.locale);
    const isPinned = thread.pinnedAt !== undefined;
    const source = thread.source && thread.source !== null ? thread.source : undefined;

    const hasActions = !!(onDelete || onArchive || onPin);

    return (
        <div
            className={cn(
                "group relative flex w-full items-center gap-2 rounded-xl px-2 text-left transition-colors",
                isSelected ? "surface-flat text-foreground" : "text-foreground hover:bg-muted",
            )}
            onMouseEnter={() => setIsHovered(true)}
            onMouseLeave={() => setIsHovered(false)}
        >
            {/* Clickable main area */}
            <button
                aria-current={isSelected ? "page" : undefined}
                className="focus-visible:ring-ring flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-xl px-1 py-2 text-left focus-visible:ring-2 focus-visible:outline-none"
                onClick={onSelect}
                type="button"
            >
                <span className="min-w-0 flex-1 truncate text-sm leading-snug">{title}</span>
                {source && <SourceBadge source={source} />}
                <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{age}</span>
            </button>

            {/* Action buttons: shown on hover. */}
            {hasActions && isHovered && (
                <div className="flex shrink-0 items-center gap-0.5">
                    {onPin && (
                        <button
                            aria-label={isPinned ? t`Unpin thread` : t`Pin thread`}
                            className={cn(
                                "text-muted-foreground hover:bg-accent hover:text-foreground flex size-8 items-center justify-center rounded-full transition-colors",
                                isPinned && "text-foreground",
                            )}
                            onClick={(event) => {
                                event.stopPropagation();
                                onPin();
                            }}
                            type="button"
                        >
                            <PushPinIcon aria-hidden="true" className="size-3.5" />
                        </button>
                    )}
                    {onArchive && (
                        <button
                            aria-label={t`Archive thread`}
                            className="text-muted-foreground hover:bg-accent hover:text-foreground flex size-8 items-center justify-center rounded-full transition-colors"
                            onClick={(event) => {
                                event.stopPropagation();
                                onArchive();
                            }}
                            type="button"
                        >
                            {/* Archive icon (inbox-arrow-down style) */}
                            <svg aria-hidden="true" className="size-3.5" fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24">
                                <path
                                    d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2a1 1 0 01-.293.707L13 14.414V19a1 1 0 01-.553.894l-4 2A1 1 0 017 21v-6.586L3.293 6.707A1 1 0 013 6V4z"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                />
                            </svg>
                        </button>
                    )}
                    {onDelete && (
                        <button
                            aria-label={t`Delete thread`}
                            className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive flex size-8 items-center justify-center rounded-full transition-colors"
                            onClick={(event) => {
                                event.stopPropagation();
                                onDelete();
                            }}
                            type="button"
                        >
                            <TrashIcon aria-hidden="true" className="size-3.5" />
                        </button>
                    )}
                </div>
            )}
        </div>
    );
};

export default ThreadItem;
