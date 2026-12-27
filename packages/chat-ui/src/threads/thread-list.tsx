import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { CircleNotchIcon, NotePencilIcon } from "@phosphor-icons/react";
import { differenceInCalendarDays, isToday, isYesterday } from "date-fns";

import type { Thread } from "../types/thread";
import cn from "../utils/cn";
import ThreadItem from "./thread-item";

interface ThreadListProps {
    hasMore?: boolean;
    isLoading?: boolean;
    onArchiveThread?: (threadId: string) => void;
    onCreateThread: () => void;
    onDeleteThread?: (threadId: string) => void;
    onLoadMore?: () => void;
    onPinThread?: (threadId: string) => void;
    onSelect: (threadId: string) => void;
    selectedId?: string;
    threads: Thread[];
}

type DateGroup = "last-7-days" | "older" | "pinned" | "today" | "yesterday";

const getDateGroup = (thread: Thread): DateGroup => {
    if (thread.pinnedAt !== undefined) {
        return "pinned";
    }

    const date = new Date(thread.createdAt ?? thread._creationTime);

    if (isToday(date)) {
        return "today";
    }

    if (isYesterday(date)) {
        return "yesterday";
    }

    if (differenceInCalendarDays(new Date(), date) < 7) {
        return "last-7-days";
    }

    return "older";
};

const GROUP_LABELS: Record<DateGroup, MessageDescriptor> = {
    "last-7-days": msg`Last 7 days`,
    older: msg`Older`,
    pinned: msg`Pinned`,
    today: msg`Today`,
    yesterday: msg`Yesterday`,
};

const GROUP_ORDER: DateGroup[] = ["pinned", "today", "yesterday", "last-7-days", "older"];

const SKELETON_ROWS = ["row-1", "row-2", "row-3", "row-4", "row-5", "row-6"];

const LoadingSkeleton = () => {
    const { t } = useLingui();

    return (
        <div aria-busy="true" aria-label={t`Loading threads`} className="flex flex-col gap-1 px-1" role="status">
            {SKELETON_ROWS.map((rowKey) => (
                <div className="flex animate-pulse flex-col gap-1.5 rounded-lg px-2 py-2" key={rowKey}>
                    <div className="bg-muted h-3.5 w-3/4 rounded" />
                </div>
            ))}
        </div>
    );
};

const ThreadList = ({
    hasMore = false,
    isLoading = false,
    onArchiveThread,
    onCreateThread,
    onDeleteThread,
    onLoadMore,
    onPinThread,
    onSelect,
    selectedId,
    threads,
}: ThreadListProps) => {
    const { i18n, t } = useLingui();
    // Group threads by date
    const grouped = new Map<DateGroup, Thread[]>();

    for (const group of GROUP_ORDER) {
        grouped.set(group, []);
    }

    for (const thread of threads) {
        const group = getDateGroup(thread);

        grouped.get(group)!.push(thread);
    }

    const isEmpty = isLoading && threads.length === 0;

    return (
        <div className="bg-background flex h-full flex-col">
            {/* Thread groups */}
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-2">
                {isEmpty && <LoadingSkeleton />}

                {!isEmpty && threads.length === 0 && (
                    <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
                        <p className="text-muted-foreground text-sm">{t`No conversations yet`}</p>
                        <p className="text-muted-foreground text-xs">{t`Start a new chat to get started`}</p>
                    </div>
                )}

                {!isEmpty && threads.length > 0 && (
                    <>
                        {GROUP_ORDER.map((group) => {
                            const groupThreads = grouped.get(group)!;

                            if (groupThreads.length === 0) {
                                return null;
                            }

                            return (
                                <div className="mb-3" key={group}>
                                    <h2 className="text-muted-foreground px-3 pt-1 pb-1.5 text-xs font-normal">{i18n._(GROUP_LABELS[group])}</h2>
                                    <div className="flex flex-col gap-0.5">
                                        {groupThreads.map((thread) => (
                                            <ThreadItem
                                                isSelected={thread._id === selectedId}
                                                key={thread._id}
                                                onArchive={onArchiveThread ? () => onArchiveThread(thread._id) : undefined}
                                                onDelete={onDeleteThread ? () => onDeleteThread(thread._id) : undefined}
                                                onPin={onPinThread ? () => onPinThread(thread._id) : undefined}
                                                onSelect={() => onSelect(thread._id)}
                                                thread={thread}
                                            />
                                        ))}
                                    </div>
                                </div>
                            );
                        })}

                        {/* Load more */}
                        {hasMore && (
                            <div className="px-2 pt-1">
                                <button
                                    className={cn(
                                        "flex w-full items-center justify-center gap-2 rounded-full px-3 py-2 text-xs font-medium",
                                        "text-muted-foreground hover:bg-accent hover:text-foreground",
                                        "focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
                                        "transition-colors",
                                    )}
                                    onClick={onLoadMore}
                                    type="button"
                                >
                                    {isLoading ? (
                                        <>
                                            <CircleNotchIcon aria-hidden="true" className="size-3 animate-spin" />
                                            {t`Loading...`}
                                        </>
                                    ) : (
                                        t`Load more`
                                    )}
                                </button>
                            </div>
                        )}
                    </>
                )}
            </div>
            {/* New chat: the primary row */}
            <div className="shrink-0 p-3">
                <button
                    className={cn(
                        "surface-raised text-foreground flex min-h-11 w-full items-center gap-2.5 rounded-xl px-3.5 py-2 text-sm font-semibold",
                        "hover:bg-surface-row-hover",
                        "focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
                        "transition-colors",
                    )}
                    onClick={onCreateThread}
                    type="button"
                >
                    <NotePencilIcon aria-hidden="true" className="size-4" />
                    {t`New chat`}
                </button>
            </div>
        </div>
    );
};

export default ThreadList;
