import type { RecentSearch } from "@neore/client-runtime";
import { addRecentSearch, removeRecentSearch } from "@neore/client-runtime";
import { useEffect, useState } from "react";

import { withCatch } from "@/lib/guarded";
import { useOffline } from "@/offline/offline-context";

type Change = (searches: ReadonlyArray<RecentSearch>) => ReadonlyArray<RecentSearch>;

const asStored: Change = (searches) => searches;

/** The account's last searches on this phone. The phone searches titles and summaries only, so each is a `threads` search. */
export const useRecentSearches = () => {
    const { cache } = useOffline();
    const [recent, setRecent] = useState<ReadonlyArray<string>>([]);

    const apply = async (change: Change) => {
        await withCatch(
            async () => {
                const searches = await cache?.changeRecentSearches(change);

                setRecent((searches ?? []).map((search) => search.query));
            },
            // A cache that cannot be read or written just offers no past searches.
            () => undefined,
        );
    };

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
