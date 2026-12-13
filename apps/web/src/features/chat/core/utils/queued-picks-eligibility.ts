/**
 * Whether a send may carry a queued message's own model and search mode. The queue editor offers the pickers only then, the
 * queue's send forwards a saved pick only then, and a recovered draft takes its picks back only then, so a pick saved
 * earlier cannot outlive a switch to Auto, an agent or a media mode.
 *
 * `composerMode` is the composer's own mode for the thread, the one a send reads: Audio changes only that, not the thread's
 * saved mode.
 */

interface ThreadFacts {
    activeAgent?: unknown;
    autoModel?: boolean;
    /** A bot's thread, by its bot id alone: a collaborator's own bot list lacks the owner's bot, which is no sign it was deleted. */
    botId?: string | null;
    groupChat?: unknown;
    mode?: string;
    multiChat?: boolean;
    runner?: string;
}

export const threadTakesQueuedPicks = (thread: ThreadFacts | null | undefined, composerMode: string): boolean =>
    thread !== undefined &&
    thread !== null &&
    !thread.botId &&
    !thread.activeAgent &&
    thread.autoModel !== true &&
    thread.runner !== "host" &&
    !thread.groupChat &&
    !thread.multiChat &&
    (thread.mode === undefined || thread.mode === "text") &&
    composerMode === "text";
