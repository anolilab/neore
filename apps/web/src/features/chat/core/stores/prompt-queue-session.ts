/**
 * Which session the stored prompt queues belong to: the restore gate, the threads already read back, and the clear on a
 * session end. Apart from `prompt-queue-store` so the root layout can clear queues without putting the store, its queue
 * rules and zustand on the first load; the store registers its in-memory reset when it loads, and before then there is
 * nothing in memory to drop.
 */

import { clearRecoveredPicks } from "../utils/recovered-queue-picks";

export const PROMPT_QUEUE_STORAGE_KEY_PREFIX = "neore:prompt-queue:";

/** Threads already checked against storage this page load, so a drained queue is not resurrected. */
const hydratedThreadIds = new Set<string>();

/**
 * Whether a stored queue may be read back: only once Lunora confirmed the session (`allowPromptQueueRestore`). The chat layout
 * paints before that (`OptimisticAuthGate`), and a queue an ended session left is not the visitor's. Every path in reads it
 * through the store's `hydrate`, and the store keeps a write before then in memory only (`update`).
 */
const restore: { allowed: boolean; userId?: string } = { allowed: false };

interface QueueStoreHooks {
    /** The account the queues are kept for once this tab closes (`closed-tab-queues.ts`). */
    keepFor: (userId: string) => void;
    reset: () => void;
}

const memory: { store?: QueueStoreHooks } = {};

/** Where a tab keeps its queues for the next one: `neore-queue:<userId>:<threadId>:<tabId>` in `localStorage` (`closed-tab-queues.ts`). */
export const CLOSED_TAB_QUEUE_KEY_PREFIX = "neore-queue:";

/** This tab's id (`closed-tab-queues.ts`), in its `sessionStorage`: kept across a reload, so the tab finds its own copies again. */
export const QUEUE_TAB_ID_KEY = "neore-queue-tab-id";

/** The session is confirmed: stored queues may be restored from now on, and `userId`'s kept for the next tab once this one closes. */
export const allowPromptQueueRestore = (userId?: string): void => {
    restore.allowed = true;

    if (userId !== undefined) {
        restore.userId = userId;
        memory.store?.keepFor(userId);
    }
};

export const isPromptQueueRestoreAllowed = (): boolean => restore.allowed;

/**
 * Whether a thread's stored queue may be read now: once the session is confirmed, and once per thread until the queues are
 * cleared. Marks the thread when it answers true.
 */
export const claimPromptQueueRestore = (threadId: string): boolean => {
    if (!restore.allowed || hydratedThreadIds.has(threadId)) {
        return false;
    }

    hydratedThreadIds.add(threadId);

    return true;
};

/** What the store does for a confirmed account, and when its session ends (`clearPromptQueues`). */
export const registerPromptQueueStore = (store: QueueStoreHooks): void => {
    memory.store = store;
};

/** Removes the entries of `storage` that start with `prefix`. */
const removeFrom = (storage: Storage | undefined, prefix: string): void => {
    const keys = Object.keys(storage ?? {}).filter((key) => key.startsWith(prefix));

    for (const key of keys) {
        storage?.removeItem(key);
    }
};

/**
 * Drops the queues this tab holds, in memory and in its `sessionStorage`. The tab forgets its id too: a copy it kept for the next tab
 * stays its account's, and must not read as this tab's own when that account signs in here again.
 */
export const clearTabQueues = (): void => {
    hydratedThreadIds.clear();
    memory.store?.reset();
    // A failed send's picks wait beside the queue for its draft to be sent again: they belong to the session just as it does.
    clearRecoveredPicks();

    try {
        removeFrom(globalThis.sessionStorage, PROMPT_QUEUE_STORAGE_KEY_PREFIX);
        globalThis.sessionStorage.removeItem(QUEUE_TAB_ID_KEY);
    } catch {
        // Blocked storage: nothing was stored to come back.
    }
};

/**
 * Drops every queue, in this tab and in the copies kept for the next tab: the session that queued them has ended. Restoring stays
 * allowed: nothing of the ended session is left to restore, and an account switch keeps the composer mounted, so nothing
 * would allow it again. `departingUserId` is whose session it was, when the caller knows; else the account the queues were kept for.
 */
export const clearPromptQueues = (departingUserId = restore.userId): void => {
    clearTabQueues();

    try {
        // The ended account's, as its drafts; every account's when it is not known whose session it was.
        removeFrom(globalThis.localStorage, `${CLOSED_TAB_QUEUE_KEY_PREFIX}${departingUserId === undefined ? "" : `${departingUserId}:`}`);
    } catch {
        // Blocked storage, as above.
    }

    restore.userId = undefined;
};
