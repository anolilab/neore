/** Where a chat runs, as the sidebar filters it: `cloud`, or the id of a paired computer. `undefined` is everywhere. */
export type RunnerFilter = string;

export const CLOUD_RUNNER = "cloud";

export interface RunnerMatch {
    filter?: RunnerFilter;
    /** The chats that run on the chosen computer; `undefined` until the server has answered. */
    threadIds?: ReadonlySet<string>;
}

interface RunnerRow {
    children?: ReadonlyArray<RunnerRow>;
    runner?: string;
    threadId: string;
}

/** Whether a chat runs where the filter asks. Until the computer's chats are known, every chat on any computer stays. */
const runsThere = (thread: RunnerRow, { filter, threadIds }: RunnerMatch): boolean => {
    if (filter === CLOUD_RUNNER) {
        return thread.runner !== "host";
    }

    return threadIds === undefined ? thread.runner === "host" : threadIds.has(thread.threadId);
};

/**
 * Whether a row belongs in the filtered list: it runs there, or a chat under it does. A chat handed to a computer goes on in a chat of
 * its own under the first one, so its row is the way to it.
 */
export const matchesRunner = (thread: RunnerRow, match: RunnerMatch): boolean =>
    match.filter === undefined || runsThere(thread, match) || (thread.children ?? []).some((child) => matchesRunner(child, match));
