/**
 * The clone a host chat last asked for, kept in this tab for a while so the answer is still there after the person has been to another
 * chat and back. Only the call's id and the folder's name are kept: the answer itself is read from the backend again.
 */

/** Longer than a clone can last (the computer ends one before its call expires, in five minutes), so a remembered call is never one that is still running unseen. */
export const CLONE_MEMORY_MS = 15 * 60_000;

export interface RememberedClone {
    callId: string;
    directory?: string;
}

const KEY_PREFIX = "neore:host-clone:";

const keyOf = (threadId: string, sessionId: string): string => `${KEY_PREFIX}${threadId}:${sessionId}`;

/** The browser may refuse storage (a private window, blocked site data): nothing is remembered then, and nothing else changes. */
const storage = (): Storage | undefined => {
    try {
        return globalThis.sessionStorage;
    } catch {
        return undefined;
    }
};

/** Every key this module wrote in the tab, whether or not it is still readable. */
const cloneKeys = (store: Storage): string[] =>
    Array.from({ length: store.length }, (_, index) => store.key(index)).filter((key): key is string => key?.startsWith(KEY_PREFIX) === true);

/** Whether a stored entry reads back as a clone that is still within its window. */
const isFresh = (raw: string | null, now: number): boolean => {
    try {
        const { at } = JSON.parse(raw ?? "null") as { at?: unknown };

        return typeof at === "number" && at <= now && now - at <= CLONE_MEMORY_MS;
    } catch {
        return false;
    }
};

export const rememberClone = (threadId: string, sessionId: string, clone: RememberedClone, now: number = Date.now()): void => {
    try {
        const store = storage();

        if (store === undefined) {
            return;
        }

        // Entries left by chats the person never came back to would otherwise stay as long as the tab does.
        for (const key of cloneKeys(store)) {
            if (!isFresh(store.getItem(key), now)) {
                store.removeItem(key);
            }
        }

        store.setItem(keyOf(threadId, sessionId), JSON.stringify({ ...clone, at: now }));
    } catch {
        // A full or refused store only costs the recovery.
    }
};

/** Counts the sessions that ended: a clone asked for before one ended must not be remembered after it. */
const sessions = { ended: 0 };

export const cloneMemoryGeneration = (): number => sessions.ended;

/** Drops every remembered clone: the session that asked for them has ended, and the folder names in them are not the next person's. */
export const clearClones = (): void => {
    sessions.ended += 1;

    try {
        const store = storage();

        if (store === undefined) {
            return;
        }

        for (const key of cloneKeys(store)) {
            store.removeItem(key);
        }
    } catch {
        // Blocked storage: nothing was kept to come back.
    }
};

export const forgetClone = (threadId: string, sessionId: string): void => {
    try {
        storage()?.removeItem(keyOf(threadId, sessionId));
    } catch {
        // Nothing to forget in a store that cannot be reached.
    }
};

/** The clone remembered for this chat's session, or `undefined` when none, a stale one, or one that does not read back as written. */
export const recallClone = (threadId: string, sessionId: string, now: number = Date.now()): RememberedClone | undefined => {
    try {
        const raw = storage()?.getItem(keyOf(threadId, sessionId));

        if (raw === null || raw === undefined) {
            return undefined;
        }

        const { callId, directory } = JSON.parse(raw) as { callId?: unknown; directory?: unknown };

        if (typeof callId !== "string" || callId === "" || !isFresh(raw, now)) {
            // A stale or unreadable entry is dropped, not only ignored: it holds a folder name.
            forgetClone(threadId, sessionId);

            return undefined;
        }

        return typeof directory === "string" ? { callId, directory } : { callId };
    } catch {
        return undefined;
    }
};
