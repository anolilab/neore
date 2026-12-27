/**
 * Which queued messages were made in THIS visit: in this browser tab, since the page loaded, by the person's own send into a
 * running reply. Only those may be sent while their chat is not on screen (`thread/offscreen-queue-sender.tsx`); a queue that
 * came back from storage after a reload, or from another tab, waits for the person as it always did.
 *
 * Memory only, never stored: a reload or a second tab starts with nothing marked, so it sends nothing by surprise. Kept apart
 * from the queue store, and free of any library, so the app layout can ask "is anything marked" without loading the queue, the
 * send path or a store with it.
 */

/** The queue messages marked, by id, with the chat each was queued in. */
const ids = new Map<string, string>();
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
    ids.set(id, threadId);

    if (!threads.has(threadId)) {
        threads.add(threadId);
        announce();
    }
};

export const isThisVisit = (id: string): boolean => ids.has(id);

/** An edit gives a message a new id: it is still the person's message of this visit. */
export const carryThisVisit = (from: string, to: string): void => {
    const threadId = ids.get(from);

    if (threadId !== undefined) {
        ids.set(to, threadId);
    }
};

/**
 * Takes the permission back from everything queued in a chat. A media run has no stream, so the sender cannot tell when it ends: a
 * message queued behind one (or moved behind one, or queued in the second before its placeholder shows) could start beside it.
 * Called when a media run starts in the chat; what is left in its queue then waits for the person.
 */
export const unmarkThisVisitIn = (threadId: string): void => {
    for (const [id, owner] of ids) {
        if (owner === threadId) {
            ids.delete(id);
        }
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
