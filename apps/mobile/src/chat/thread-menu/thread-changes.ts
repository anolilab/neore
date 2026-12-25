import type { ActionResult, ThreadAction } from "@/chat/thread-actions";

export interface ThreadChange {
    action: ThreadAction;
    result: ActionResult;
}

/** Tells the chat list what was done to a chat on another screen. Only a list that is there hears it: one opened later reads the server. */
export const createThreadChanges = () => {
    const listeners = new Set<(change: ThreadChange) => void>();

    return {
        publish: (change: ThreadChange): void => {
            for (const listener of listeners) {
                listener(change);
            }
        },
        subscribe: (listener: (change: ThreadChange) => void): () => void => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
    };
};

export const threadChanges = createThreadChanges();
