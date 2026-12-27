/**
 * Which queued messages were made in THIS visit: in this browser tab, since the page loaded, by the person's own send into a
 * running reply. Only those may be sent while their chat is not on screen (`thread/offscreen-queue-sender.tsx`); a queue that
 * came back from storage after a reload, or from another tab, waits for the person as it always did.
 *
 * Memory only, never stored: a reload or a second tab starts with nothing marked, so it sends nothing by surprise. Kept apart
 * from the queue store, and free of any library, so the app layout can ask "is anything marked" without loading the queue, the
 * send path or a store with it.
 */

/** The queue messages marked, by id. */
const ids = new Set<string>();
/** The chats that have had a message marked: the sender is mounted once there is one. */
const threads = new Set<string>();
const listeners = new Set<() => void>();

const announce = (): void => {
    for (const listener of listeners) {
        listener();
    }
};

/** Marks a message the person queued in this visit. Only a composer's own queueing calls this, never a restore. */
export const markThisVisit = (threadId: string, id: string): void => {
    ids.add(id);

    if (!threads.has(threadId)) {
        threads.add(threadId);
        announce();
    }
};

export const isThisVisit = (id: string): boolean => ids.has(id);

/** An edit gives a message a new id: it is still the person's message of this visit. */
export const carryThisVisit = (from: string, to: string): void => {
    if (ids.has(from)) {
        ids.add(to);
    }
};

/** Whether any message has been marked in this visit. */
export const hasThisVisit = (): boolean => threads.size > 0;

/** `useSyncExternalStore`'s subscribe: told when the first message of a chat is marked, and when the marks are forgotten. */
export const subscribeThisVisit = (listener: () => void): (() => void) => {
    listeners.add(listener);

    return () => {
        listeners.delete(listener);
    };
};

/** A session's end (sign-out, account switch): nothing of it is this visit's any more. */
export const forgetThisVisit = (): void => {
    ids.clear();
    threads.clear();
    announce();
};
