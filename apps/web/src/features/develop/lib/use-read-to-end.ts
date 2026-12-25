import { useEffect } from "react";

interface PagedRead {
    fetchNextPage: (options: { cancelRefetch: boolean }) => unknown;
    hasNextPage: boolean;
    isError: boolean;
    isFetchingNextPage: boolean;
}

/**
 * Reads a paged list to its end, which the host's own ceilings bound. A page that failed stays failed: asking again at once would only
 * spend the read budget. Two places may read the same list: neither starts over what the other has under way.
 */
export const useReadToEnd = (query: PagedRead): void => {
    useEffect(() => {
        if (query.hasNextPage && !query.isFetchingNextPage && !query.isError) {
            query.fetchNextPage({ cancelRefetch: false });
        }
    }, [query]);
};
