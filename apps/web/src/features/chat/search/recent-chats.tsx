import { useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { useMemo } from "react";

import { THREAD_LIST_PAGINATION_OPTS } from "@/features/chat/core/constants/query-options";
import shownChatTitle from "@/features/chat/lib/shown-chat-title";
import { useFormatElapsed } from "@/features/chat/thread-list/hooks/use-format-elapsed";
import useMinuteClock from "@/features/chat/thread-list/hooks/use-minute-clock";
import { describeElapsed, lastActivityAt } from "@/features/chat/thread-list/lib/elapsed";
import { isThreadLocked } from "@/features/chat/thread-list/thread-lock";
import { useCRPC } from "@/lib/lunora/crpc";

const SHOWN = 8;

/** The chats talked in last, before anything is typed: often the one that is looked for. Read from the list's own query, so it asks nothing. */
const RecentChats: FC<{ onOpened: () => void }> = ({ onOpened }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const clock = useMinuteClock();
    const formatElapsed = useFormatElapsed();
    const { data } = useQuery(crpc.chat.composite.getThreadListData.queryOptions({ paginationOpts: THREAD_LIST_PAGINATION_OPTS }));
    const chats = useMemo(
        () =>
            (data?.threads.page ?? [])
                .filter((thread) => thread.status !== "archived" && !isThreadLocked(thread.lockedAt))
                .map((thread) => {
                    return {
                        at: lastActivityAt({ ...thread, createdAt: thread.createdAt ?? thread._creationTime }),
                        id: thread._id as string,
                        title: thread.title,
                    };
                })
                .toSorted((a, b) => b.at - a.at)
                .slice(0, SHOWN),
        [data],
    );

    if (chats.length === 0) {
        return null;
    }

    return (
        <section>
            <h3 className="text-muted-foreground px-3 pb-1 text-sm font-medium">{t`Recent chats`}</h3>
            <ul>
                {chats.map(({ at, id, title }) => (
                    <li key={id}>
                        <Link
                            className="focus-visible:ring-ring flex min-h-11 items-center gap-3 rounded-[10px] px-3 text-base outline-none focus-visible:ring-2"
                            onClick={onOpened}
                            params={{ threadId: id }}
                            search={{}}
                            to="/chat/$threadId"
                        >
                            <span className="min-w-0 flex-1 truncate">{shownChatTitle(title, t`New chat`) || t`New chat`}</span>
                            <time className="text-muted-foreground shrink-0 text-xs tabular-nums" dateTime={new Date(at).toISOString()}>
                                {formatElapsed(describeElapsed(at, clock))}
                            </time>
                        </Link>
                    </li>
                ))}
            </ul>
        </section>
    );
};

export default RecentChats;
