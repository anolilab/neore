import type { RecentSearch } from "@neore/client-runtime";
import { tokenSubject } from "@neore/client-runtime";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { useImpersonating } from "@/features/admin/hooks/use-is-impersonating";
import { useCRPCClient } from "@/lib/lunora/crpc";

import { forgetRecentSearches, readRecentSearches, recordCurrentSearch, startRecentSearches, subscribeToRecentSearches } from "../lib/recent-searches";
import { useThreadListUIStore } from "../stores/thread-list-ui-store";
import { useCacheUserId } from "./use-thread-list-cache";

/** The past searches a search field offers while it is empty, and what the person can do with them. */
export interface RecentSearchesControl {
    /** Removes the offered ones. */
    onClear: () => void;
    /** The person runs a past search again: `query` still has to reach the field, which opens a folded list. */
    onPick: (search: RecentSearch) => void;
    onRemove: (search: RecentSearch) => void;
    /** The person submitted what the field holds. */
    onSubmit: () => void;
    searches: ReadonlyArray<RecentSearch>;
}

const readNothing = (): ReadonlyArray<RecentSearch> => readRecentSearches(undefined);

/** The signed-in account's past searches. An admin acting as someone else neither sees nor adds to them. */
const useRecentSearches = (isShared: boolean): RecentSearchesControl => {
    const client = useCRPCClient();
    const signedInId = useCacheUserId();
    const userId = useImpersonating() ? undefined : signedInId;
    const setSearchType = useThreadListUIStore((state) => state.setSearchType);
    const stored = useSyncExternalStore(subscribeToRecentSearches, () => readRecentSearches(userId), readNothing);

    useEffect(() => {
        if (userId === undefined) {
            return undefined;
        }

        let stop = startRecentSearches(userId);
        // A sign-out in another tab stopped the keeping. A new token for the same account says it is signed in again.
        const unsubscribe = client.onAuthTokenChange(() => {
            stop();

            if (tokenSubject(client.getAuthToken()) === userId) {
                stop = startRecentSearches(userId);
            }
        });

        return () => {
            unsubscribe();
            stop();
        };
    }, [client, userId]);

    return useMemo(() => {
        // The Shared view searches titles only, whatever Mine was left on.
        const searches = isShared ? stored.filter((search) => search.type === "threads") : stored;
        const forget = (forgotten: ReadonlyArray<RecentSearch>): void => {
            if (userId !== undefined) {
                forgetRecentSearches(userId, forgotten);
            }
        };

        return {
            onClear: () => {
                forget(searches);
            },
            onPick: (search) => {
                if (!isShared) {
                    setSearchType(search.type);
                }
            },
            onRemove: (search) => {
                forget([search]);
            },
            onSubmit: () => {
                recordCurrentSearch(isShared ? "threads" : undefined);
            },
            searches,
        };
    }, [isShared, setSearchType, stored, userId]);
};

export default useRecentSearches;
