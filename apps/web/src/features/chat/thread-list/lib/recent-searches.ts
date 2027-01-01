/**
 * The last thread searches of the signed-in account, on this device. `localStorage` is the only copy (every read goes to it, no store
 * holds one), so tabs agree and a sign-out in one tab leaves nothing for another to write back. Every storage access is guarded:
 * a browser that refuses storage just offers no past searches.
 */
import type { RecentSearch } from "@neore/client-runtime";
import { addRecentSearch, parseRecentSearches, removeRecentSearch } from "@neore/client-runtime";

import { draftClearMarks } from "@/features/chat/split/composer-drafts";

import { useThreadListUIStore } from "../stores/thread-list-ui-store";
import { dropOtherRecentSearches, notifyRecentSearchesChange, onRecentSearchesChange, recentSearchesKey } from "./recent-searches-storage";

const NO_SEARCHES: ReadonlyArray<RecentSearch> = [];

/**
 * Whose searches are kept, set by the search field, which is on every page a search can start from. `clearMarks` are the account's
 * clear markers as it was set: a sign-out in any tab changes them, and nothing more is kept for the account from then on.
 */
interface SearchAccount {
    clearMarks: string;
    userId: string;
}

const current: { account?: SearchAccount; lastUserId?: string } = {};

const clearMarksOf = (userId: string): string => draftClearMarks(userId).join("|");

const readRaw = (userId: string): string | null => {
    try {
        return globalThis.localStorage.getItem(recentSearchesKey(userId));
    } catch {
        return null;
    }
};

const parsed: { raw: string | null; searches: ReadonlyArray<RecentSearch> } = { raw: null, searches: NO_SEARCHES };

/**
 * The account's searches, newest first. The same stored text gives the same array, as `useSyncExternalStore` needs. Older ones were kept
 * apart for titles and for messages: the same words are one search now, the newer of the two.
 */
export const readRecentSearches = (userId: string | undefined): ReadonlyArray<RecentSearch> => {
    const raw = userId === undefined ? null : readRaw(userId);

    if (raw === null) {
        return NO_SEARCHES;
    }

    if (raw !== parsed.raw) {
        parsed.raw = raw;
        parsed.searches = NO_SEARCHES;

        for (const { query } of parseRecentSearches(raw).toReversed()) {
            parsed.searches = addRecentSearch(parsed.searches, { query, type: "threads" });
        }
    }

    return parsed.searches;
};

const write = (userId: string, searches: ReadonlyArray<RecentSearch>): void => {
    try {
        globalThis.localStorage.setItem(recentSearchesKey(userId), JSON.stringify(searches));
    } catch {
        // Blocked or full: the search is just not kept.
    }

    notifyRecentSearchesChange();
};

/**
 * Keeps searches for `userId` from now on; returns the way to stop. Another account than the last one starts with an empty field: the
 * text in it is the account's that typed it, and opening a chat would keep it for this one.
 */
export const startRecentSearches = (userId: string): (() => void) => {
    const account: SearchAccount = { clearMarks: clearMarksOf(userId), userId };

    if (current.lastUserId !== undefined && current.lastUserId !== userId) {
        useThreadListUIStore.getState().setSearchQuery("");
        useThreadListUIStore.getState().setSharedQuery("");
    }

    current.account = account;
    current.lastUserId = userId;
    dropOtherRecentSearches(userId);

    return () => {
        // A second field can mount before the first one goes (a window resized to a phone's width): only its own account ends.
        if (current.account === account) {
            current.account = undefined;
        }
    };
};

export const subscribeToRecentSearches = (listener: () => void): (() => void) => {
    const stop = onRecentSearchesChange(listener);

    globalThis.addEventListener("storage", listener);

    return () => {
        stop();
        globalThis.removeEventListener("storage", listener);
    };
};

/**
 * Keeps a search. Called when the person submits it or opens a chat it found, never per keystroke; an empty text is no search and nothing
 * happens.
 */
export const recordSearch = (query: string): void => {
    const { account } = current;

    if (!account || query.trim() === "" || clearMarksOf(account.userId) !== account.clearMarks) {
        return;
    }

    write(account.userId, addRecentSearch(readRecentSearches(account.userId), { query, type: "threads" }));
};

/** Removes these searches from the account's list. What is no longer stored stays that way. */
export const forgetRecentSearches = (userId: string, forgotten: ReadonlyArray<RecentSearch>): void => {
    let searches = readRecentSearches(userId);

    if (searches.length === 0) {
        return;
    }

    for (const search of forgotten) {
        searches = removeRecentSearch(searches, search);
    }

    write(userId, searches);
};
