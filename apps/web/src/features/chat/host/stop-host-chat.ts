/** Stopping a coding agent's chat: the one way in for its own Stop and for a Stop of every agent of a message, whether or not the chat is on screen. */
import type { Id } from "@neore/backend/dataModel";

import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";

const listeners = new Map<string, Set<() => void>>();
const holds = new Map<string, number>();

/** Counts the holds of a chat's queue: a send that was out meanwhile sees that there was one. */
export const queueHoldsOf = (threadId: string): number => holds.get(threadId) ?? 0;

/** For the chat's composer on screen, whose queue machine may have let a message go. */
export const onQueueHeld = (threadId: string, listener: () => void): (() => void) => {
    const heard = listeners.get(threadId) ?? new Set();

    heard.add(listener);
    listeners.set(threadId, heard);

    return () => {
        heard.delete(listener);

        if (heard.size === 0 && listeners.get(threadId) === heard) {
            listeners.delete(threadId);
        }
    };
};

/**
 * Keeps what is queued in the chat for the person to send. A message that waits for the session to open, or for a move, passes a pause (`QueuedPrompt.heldAt`),
 * so it is taken out of that wait too: sent once the chat is stopped, it would start a fresh agent.
 */
export const holdHostQueue = (threadId: string): void => {
    const store = usePromptQueueStore.getState();

    holds.set(threadId, queueHoldsOf(threadId) + 1);
    // A chat not opened since the page was loaded has its queue in storage alone.
    store.hydrate(threadId);

    const ids = (usePromptQueueStore.getState().queues[threadId]?.items ?? []).map((item) => item.id);

    // With nothing queued, a pause would hold the next message the person queues.
    if (ids.length > 0) {
        store.setHeld(threadId, ids, false);
        store.setPaused(threadId, true);
    }

    const heard = listeners.get(threadId) ?? [];

    for (const listener of heard) {
        listener();
    }
};

interface StopInput {
    /** Of an agent that has not opened yet, in place of a turn. */
    start?: true;
    /** The turn to stop; the one that runs when it is left out. */
    streamId?: Id<"persistentStreams">;
    threadId: Id<"threads">;
}

/** Holds the queue, then stops the chat through `cancelHostTurn`: nothing starts by itself once it is stopped. */
export const stopHostChat = async <Answer>(cancel: (input: StopInput) => Promise<Answer>, input: StopInput): Promise<Answer> => {
    holdHostQueue(input.threadId);

    return await cancel(input);
};
