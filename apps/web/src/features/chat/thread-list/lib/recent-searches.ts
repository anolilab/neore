/**
 * The last thread searches of each account, on this device. `localStorage` is the only copy (every read goes to it, no store
 * holds one), so tabs agree and a sign-out in one tab leaves nothing for another to write back. Every storage access is guarded:
 * a browser that refuses storage just offers no past searches.
 */
import type { RecentSearch } from "@neore/client-runtime";
import { addRecentSearch, parseRecentSearches, removeRecentSearch } from "@neore/client-runtime";

import { useThreadListUIStore } from "../stores/thread-list-ui-store";

const KEY_PREFIX = "neore-recent-searches:";

const NO_SEARCHES: ReadonlyArray<RecentSearch> = [];

const storageKey = (userId: string): string => `${KEY_PREFIX}${userId}`;

/** The account searches are kept for: the one whose search field is on the page. None while signed out, or once its list was dropped. */
const account: { userId: string | undefined } = { userId: undefined };

const listeners = new Set<() => void>();

const notify = (): void => {
    for (const listener of listeners) {
        listener();
    }
};

const readRaw = (userId: string): string | null => {
    try {
        return globalThis.localStorage.getItem(storageKey(userId));
    } catch {
        return null;
    }
};

const parsed: { raw: string | null; searches: ReadonlyArray<RecentSearch> } = { raw: null, searches: NO_SEARCHES };

/** The account's searches, newest first. The same stored text gives the same array, as `useSyncExternalStore` needs. */
export const readRecentSearches = (userId: string | undefined): ReadonlyArray<RecentSearch> => {
    const raw = userId === undefined ? null : readRaw(userId);

    if (raw === null) {
        return NO_SEARCHES;
    }

    if (raw !== parsed.raw) {
        parsed.raw = raw;
        parsed.searches = parseRecentSearches(raw);
    }

    return parsed.searches;
};

const update = (change: (searches: ReadonlyArray<RecentSearch>) => ReadonlyArray<RecentSearch>): void => {
    const { userId } = account;

    if (userId === undefined) {
        return;
    }

    try {
        // An emptied list is stored as one: only a dropped account's entry is removed, which is how another tab tells the two apart.
        const next = change(readRecentSearches(userId));

        globalThis.localStorage.setItem(storageKey(userId), JSON.stringify(next));
    } catch {
        // Blocked or full: the search is just not kept.
    }

    notify();
};

/** Says whose searches are kept from now on. Called by the search field, which is on every page a search can start from. */
export const setRecentSearchAccount = (userId: string | undefined): void => {
    account.userId = userId;
};

export const subscribeToRecentSearches = (listener: () => void): (() => void) => {
    const onStorage = (event: StorageEvent): void => {
        // Another tab dropped this account's list (its sign-out): this tab keeps nothing more for it either.
        if (account.userId !== undefined && event.key === storageKey(account.userId) && event.newValue === null) {
            account.userId = undefined;
        }

        listener();
    };

    listeners.add(listener);
    globalThis.addEventListener("storage", onStorage);

    return () => {
        listeners.delete(listener);
        globalThis.removeEventListener("storage", onStorage);
    };
};

/**
 * Keeps the search in the field. Called when the person submits it or opens a chat from the list, never per keystroke; with an
 * empty field there is no search and nothing happens. The Shared view passes `"threads"`: it has no message search.
 */
export const recordCurrentSearch = (type?: RecentSearch["type"]): void => {
    const { searchQuery, searchType } = useThreadListUIStore.getState();

    if (searchQuery.trim() === "") {
        return;
    }

    update((searches) => addRecentSearch(searches, { query: searchQuery, type: type ?? searchType }));
};

export const forgetRecentSearch = (search: RecentSearch): void => {
    update((searches) => removeRecentSearch(searches, search));
};

export const forgetAllRecentSearches = (): void => {
    update(() => NO_SEARCHES);
};

/**
 * Removes `userId`'s stored searches; every account's when it is undefined (a sign-out that could not read who signs out). For
 * sign-out, a session that ended and an account switch. Nothing more is kept for that account until its search field mounts again.
 */
export const dropRecentSearches = (userId?: string): void => {
    if (userId === undefined || account.userId === userId) {
        account.userId = undefined;
    }

    try {
        const keys = userId === undefined ? Object.keys(globalThis.localStorage).filter((key) => key.startsWith(KEY_PREFIX)) : [storageKey(userId)];

        for (const key of keys) {
            globalThis.localStorage.removeItem(key);
        }
    } catch {
        // Blocked storage holds nothing to remove.
    }

    notify();
};
