import type { RecentSearch } from "@neore/client-runtime";
import { tokenUserId } from "@neore/client-runtime";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { useImpersonating } from "@/features/admin/hooks/use-is-impersonating";
import { useCRPCClient } from "@/lib/lunora/crpc";

import { forgetRecentSearches, readRecentSearches, recordSearch, startRecentSearches, subscribeToRecentSearches } from "../lib/recent-searches";
import { useCacheUserId } from "./use-thread-list-cache";

/** The past searches a search field offers while it is empty, and what the person can do with them. */
export interface RecentSearchesControl {
    /** Removes the offered ones. */
    onClear: () => void;
    onRemove: (search: RecentSearch) => void;
    /** The person submitted this text. */
    onSubmit: (query: string) => void;
    searches: ReadonlyArray<RecentSearch>;
}

const readNothing = (): ReadonlyArray<RecentSearch> => readRecentSearches(undefined);

/** The signed-in account's past searches. An admin acting as someone else neither sees nor adds to them. */
const useRecentSearches = (): RecentSearchesControl => {
    const client = useCRPCClient();
    const signedInId = useCacheUserId();
    const userId = useImpersonating() ? undefined : signedInId;
    const stored = useSyncExternalStore(subscribeToRecentSearches, () => readRecentSearches(userId), readNothing);

    useEffect(() => {
        if (userId === undefined) {
            return undefined;
        }

        let stop = startRecentSearches(userId);
        // A sign-out in another tab stopped the keeping. A new token for the same account says it is signed in again.
        const unsubscribe = client.onAuthTokenChange(() => {
            stop();

            if (tokenUserId(client.getAuthToken()) === userId) {
                stop = startRecentSearches(userId);
            }
        });

        return () => {
            unsubscribe();
            stop();
        };
    }, [client, userId]);

    return useMemo(() => {
        const forget = (forgotten: ReadonlyArray<RecentSearch>): void => {
            if (userId !== undefined) {
                forgetRecentSearches(userId, forgotten);
            }
        };

        return {
            onClear: () => {
                forget(stored);
            },
            onRemove: (search) => {
                forget([search]);
            },
            onSubmit: recordSearch,
            searches: stored,
        };
    }, [stored, userId]);
};

export default useRecentSearches;
