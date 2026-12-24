import type { RecentSearch } from "@neore/client-runtime";
import { addRecentSearch, removeRecentSearch } from "@neore/client-runtime";
import { useEffect, useState } from "react";

import { withCatch } from "@/lib/guarded";
import { useOffline } from "@/offline/offline-context";

type Change = (searches: ReadonlyArray<RecentSearch>) => ReadonlyArray<RecentSearch>;

const asStored: Change = (searches) => searches;

/**
 * The account's last searches on this phone, `undefined` until they are read. The phone searches titles and summaries only, so each is a
 * `threads` search. A change resolves whether it was saved.
 */
export const useRecentSearches = () => {
    const { cache } = useOffline();
    const [recent, setRecent] = useState<ReadonlyArray<string> | undefined>();

    const apply = async (change: Change): Promise<boolean> =>
        await withCatch(
            async () => {
                const searches = await cache?.changeRecentSearches(change);

                setRecent((searches ?? []).map((search) => search.query));

                return true;
            },
            // A cache that cannot be read or written leaves the list as it is.
            () => false,
        );

    useEffect(() => {
        apply(asStored);
        // `apply` closes over `cache` alone.
    }, [cache]);

    return {
        clear: () => apply(() => []),
        recent,
        /** Keeps a search the person submitted or opened a chat from, never one they are still typing. */
        record: (query: string) => apply((searches) => addRecentSearch(searches, { query, type: "threads" })),
        remove: (query: string) => apply((searches) => removeRecentSearch(searches, { query, type: "threads" })),
    };
};
