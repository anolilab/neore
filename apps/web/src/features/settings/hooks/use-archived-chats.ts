import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import { ARCHIVED_PAGE_MAX } from "@neore/backend/chat/archived-threads";
import { useInfiniteQuery } from "@tanstack/react-query";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useLunora } from "@/lib/lunora/crpc";

/** One request's answer, and one chat in it. */
type ArchivedChatsPage = ReturnOf<typeof api.chat.archived_threads.listArchivedThreads>;
export type ArchivedChat = ArchivedChatsPage["page"][number];

/** Chats one request lists while browsing, with no search. */
const ARCHIVED_BROWSE_PAGE_SIZE = 25;

/** The cache key every archived-chat read shares, so one invalidation refreshes them all. */
export const ARCHIVED_CHATS_ROOT = "archived-chats";

/**
 * The signed-in user's archived chats, a page of the walk at a time. `query` is the debounced search text, empty for none: the
 * filter runs on the server, so a page holds the matches among the rows it read and `hasNextPage` says older ones were not read.
 * Not live: a search is asked once per pause, an unarchive invalidates the key itself, and a reopened section asks again, as a chat
 * archived elsewhere since would otherwise be missing.
 */
export const useArchivedChats = (query: string) => {
    const client = useLunora();
    const userId = useAuthSession().data?.user.id;

    return useInfiniteQuery({
        enabled: userId !== undefined,
        initialPageParam: null as string | null,
        queryFn: async ({ pageParam }: { pageParam: string | null }): Promise<ArchivedChatsPage> =>
            await client.query(api.chat.archived_threads.listArchivedThreads, {
                paginationOpts: { cursor: pageParam, numItems: query === "" ? ARCHIVED_BROWSE_PAGE_SIZE : ARCHIVED_PAGE_MAX },
                ...(query !== "" && { query }),
            }),
        getNextPageParam: (last: ArchivedChatsPage): string | undefined => (last.isDone || last.continueCursor === null ? undefined : last.continueCursor),
        queryKey: [ARCHIVED_CHATS_ROOT, userId, query],
        staleTime: 0,
    });
};
