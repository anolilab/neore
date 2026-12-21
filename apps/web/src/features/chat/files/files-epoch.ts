/**
 * "The folder may have changed": a counter per thread that the tree and the open file watch. A turn's end and the Reload button raise it.
 * A count only; nothing here names a path or holds a byte.
 */
import { useSyncExternalStore } from "react";

const epochs = new Map<string, number>();
const listeners = new Set<() => void>();

export const bumpFilesEpoch = (threadId: string): void => {
    epochs.set(threadId, (epochs.get(threadId) ?? 0) + 1);

    for (const listener of listeners) {
        listener();
    }
};

const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);

    return () => {
        listeners.delete(listener);
    };
};

export const useFilesEpoch = (threadId: string): number =>
    useSyncExternalStore(
        subscribe,
        () => epochs.get(threadId) ?? 0,
        () => 0,
    );
