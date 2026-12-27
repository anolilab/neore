/**
 * Which queued messages were made in THIS visit: in this browser tab, since the page loaded, by the person's own send into a
 * running reply. Only those may be sent while their chat is not on screen (`thread/offscreen-queue-sender.tsx`); a queue that
 * came back from storage after a reload, or from another tab, waits for the person as it always did.
 *
 * Memory only, never stored: a reload or a second tab starts with nothing marked, so it sends nothing by surprise. Kept apart
 * from the queue store so the app layout can ask "is anything marked" without loading the queue and the send path with it.
 */

import { create } from "zustand";

/** The queue messages marked, by id. */
const ids = new Set<string>();

interface ThisVisitState {
    /** The chats that have had a message marked: the sender is mounted once there is one. */
    threadIds: ReadonlyArray<string>;
}

export const useThisVisitQueue = create<ThisVisitState>()(() => {
    return { threadIds: [] };
});

/** Marks a message the person queued in this visit. Only a composer's own queueing calls this, never a restore. */
export const markThisVisit = (threadId: string, id: string): void => {
    ids.add(id);

    if (!useThisVisitQueue.getState().threadIds.includes(threadId)) {
        useThisVisitQueue.setState((state) => {
            return { threadIds: [...state.threadIds, threadId] };
        });
    }
};

export const isThisVisit = (id: string): boolean => ids.has(id);

/** An edit gives a message a new id: it is still the person's message of this visit. */
export const carryThisVisit = (from: string, to: string): void => {
    if (ids.delete(from)) {
        ids.add(to);
    }
};

/** A session's end (sign-out, account switch): nothing of it is this visit's any more. */
export const forgetThisVisit = (): void => {
    ids.clear();
    useThisVisitQueue.setState({ threadIds: [] });
};
