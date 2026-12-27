/**
 * The chats whose composer is mounted and so runs their queue (`ComposerPromptQueue`). The tab-wide sender
 * (`thread/offscreen-queue-sender.tsx`) sends only for a chat NOT in here, so one chat's queue never has two senders.
 * Counted, since a chat can be mounted twice at once (a split pane and a side panel, say).
 */

import { create } from "zustand";

interface RunnerRegistry {
    mounted: Readonly<Record<string, number>>;
}

export const useQueueRunnerRegistry = create<RunnerRegistry>()(() => {
    return { mounted: {} };
});

/** Registers a mounted runner for `threadId`; returns what unregisters it. */
export const registerQueueRunner = (threadId: string): (() => void) => {
    useQueueRunnerRegistry.setState((state) => {
        return { mounted: { ...state.mounted, [threadId]: (state.mounted[threadId] ?? 0) + 1 } };
    });

    return () => {
        useQueueRunnerRegistry.setState((state) => {
            const left = (state.mounted[threadId] ?? 1) - 1;
            const mounted = { ...state.mounted };

            if (left > 0) {
                mounted[threadId] = left;
            } else {
                delete mounted[threadId];
            }

            return { mounted };
        });
    };
};

/** Read live, never from a render: the answer is needed after an `await`. */
export const isQueueRunnerMounted = (threadId: string): boolean => (useQueueRunnerRegistry.getState().mounted[threadId] ?? 0) > 0;
