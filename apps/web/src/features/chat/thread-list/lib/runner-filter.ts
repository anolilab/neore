/** Where a chat runs, as the sidebar filters it: `cloud`, or the id of a paired computer. `undefined` is everywhere. */
export type RunnerFilter = string;

export const CLOUD_RUNNER = "cloud";

export interface RunnerMatch {
    filter?: RunnerFilter;
    /** The chats that run on the chosen computer; `undefined` until the server has answered. */
    threadIds?: ReadonlySet<string>;
}

/** Whether a chat runs where the filter asks. Until the computer's chats are known, every chat on any computer stays. */
export const matchesRunner = (thread: { runner?: string; threadId: string }, { filter, threadIds }: RunnerMatch): boolean => {
    if (filter === undefined) {
        return true;
    }

    const isOnComputer = thread.runner === "host";

    if (filter === CLOUD_RUNNER) {
        return !isOnComputer;
    }

    return isOnComputer && (threadIds === undefined || threadIds.has(thread.threadId));
};
