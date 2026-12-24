import type { RecentSearch } from "@neore/client-runtime";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { useImpersonating } from "@/features/admin/hooks/use-is-impersonating";

import {
    forgetAllRecentSearches,
    forgetRecentSearch,
    readRecentSearches,
    recordCurrentSearch,
    setRecentSearchAccount,
    subscribeToRecentSearches,
} from "../lib/recent-searches";
import { useThreadListUIStore } from "../stores/thread-list-ui-store";
import { useCacheUserId } from "./use-thread-list-cache";

/** The past searches a search field offers while it is empty, and what the person can do with them. */
export interface RecentSearchesControl {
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
    const signedInId = useCacheUserId();
    const userId = useImpersonating() ? undefined : signedInId;
    const setSearchType = useThreadListUIStore((state) => state.setSearchType);
    const stored = useSyncExternalStore(subscribeToRecentSearches, () => readRecentSearches(userId), readNothing);

    useEffect(() => {
        setRecentSearchAccount(userId);

        return () => {
            setRecentSearchAccount(undefined);
        };
    }, [userId]);

    return useMemo(() => {
        return {
            onClear: forgetAllRecentSearches,
            onPick: (search) => {
                // The Shared view searches titles only, whatever Mine was left on: a pick there leaves Mine's choice alone.
                if (!isShared) {
                    setSearchType(search.type);
                }
            },
            onRemove: forgetRecentSearch,
            onSubmit: () => {
                recordCurrentSearch(isShared ? "threads" : undefined);
            },
            searches: isShared ? stored.filter((search) => search.type === "threads") : stored,
        };
    }, [isShared, setSearchType, stored]);
};

export default useRecentSearches;
