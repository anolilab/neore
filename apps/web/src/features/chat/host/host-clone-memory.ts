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

const keyOf = (threadId: string, sessionId: string): string => `neore:host-clone:${threadId}:${sessionId}`;

/** The browser may refuse storage (a private window, blocked site data): nothing is remembered then, and nothing else changes. */
const storage = (): Storage | undefined => {
    try {
        return globalThis.sessionStorage;
    } catch {
        return undefined;
    }
};

export const rememberClone = (threadId: string, sessionId: string, clone: RememberedClone, now: number = Date.now()): void => {
    try {
        storage()?.setItem(keyOf(threadId, sessionId), JSON.stringify({ ...clone, at: now }));
    } catch {
        // A full or refused store only costs the recovery.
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

        const { at, callId, directory } = JSON.parse(raw) as { at?: unknown; callId?: unknown; directory?: unknown };

        if (typeof callId !== "string" || callId === "" || typeof at !== "number" || now - at > CLONE_MEMORY_MS || at > now) {
            return undefined;
        }

        return typeof directory === "string" ? { callId, directory } : { callId };
    } catch {
        return undefined;
    }
};
