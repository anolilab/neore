/**
 * Where an account's past thread searches are stored on this device, and their removal. Apart from `recent-searches.ts`, so the paths
 * that end a session, which every page loads, do not bring the search field's code with them.
 */
const KEY_PREFIX = "neore-recent-searches:";

export const recentSearchesKey = (userId: string): string => `${KEY_PREFIX}${userId}`;

const listeners = new Set<() => void>();

/** Runs `listener` when this tab changes a stored list; other tabs' changes come as `storage` events. */
export const onRecentSearchesChange = (listener: () => void): (() => void) => {
    listeners.add(listener);

    return () => {
        listeners.delete(listener);
    };
};

export const notifyRecentSearchesChange = (): void => {
    for (const listener of listeners) {
        listener();
    }
};

const removeKeys = (isRemoved: (key: string) => boolean): void => {
    try {
        for (const key of Object.keys(globalThis.localStorage)) {
            if (key.startsWith(KEY_PREFIX) && isRemoved(key)) {
                globalThis.localStorage.removeItem(key);
            }
        }
    } catch {
        // Blocked storage holds nothing to remove.
    }

    notifyRecentSearchesChange();
};

/** Removes `userId`'s stored searches; every account's when it is undefined (a sign-out that could not read who signs out). */
export const dropRecentSearches = (userId?: string): void => {
    removeKeys((key) => userId === undefined || key === recentSearchesKey(userId));
};

/** Removes the stored searches of every account but `userId`: a guest's after they signed up, or those of an account removed here. */
export const dropOtherRecentSearches = (userId: string): void => {
    removeKeys((key) => key !== recentSearchesKey(userId));
};
