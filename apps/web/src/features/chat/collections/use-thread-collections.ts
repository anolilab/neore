import { skipToken, useQuery } from "@tanstack/react-query";

import { THREAD_LIST_PAGINATION_OPTS } from "@/features/chat/core/constants/query-options";
import type { ThreadTagColor } from "@/features/chat/tags/thread-tag-logic";
import { useCRPC, useLunoraAuth } from "@/lib/lunora/crpc";

export interface ThreadCollection {
    _id: string;
    color: ThreadTagColor;
    createdAt: number;
    icon?: string;
    name: string;
    pinnedAt?: number;
    updatedAt: number;
}

/**
 * The person's collections, read from the `getThreadListData` entry the thread list already holds: the same options, so no extra
 * request and no second subscription.
 */
export const useThreadCollections = (): ThreadCollection[] | undefined => {
    const crpc = useCRPC();
    const { isAuthenticated, isLoading } = useLunoraAuth();
    const { data } = useQuery(
        crpc.chat.composite.getThreadListData.queryOptions(isAuthenticated && !isLoading ? { paginationOpts: THREAD_LIST_PAGINATION_OPTS } : skipToken),
    );

    return data?.threadCollections;
};
