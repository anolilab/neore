import type { SnoozeWake } from "@neore/client-runtime";

/** Owner-only thread state as the list rows carry it: absent for threads the caller does not own. */
export interface ThreadOwnerState {
    awaitingInput?: "approval" | "question";
    lastReplyAt?: number;
    lastViewedAt?: number;
    snoozedUntil?: number;
    snoozeWake?: SnoozeWake;
}

/**
 * What the thread waits for its owner to do, if anything. A pause (an approval or a question) says more than a background command
 * that needs them (`inputNeededUntil`), and no pause is open while a reply runs, but such a command waits then too: it is the one
 * wait shown on a running thread.
 */
export const waitOf = (
    state: ThreadOwnerState & { inputNeededUntil?: number; status: string },
    now: number,
): "action" | "approval" | "question" | undefined => {
    const paused = state.status === "running" ? undefined : state.awaitingInput;

    return paused ?? ((state.inputNeededUntil ?? 0) > now ? "action" : undefined);
};

/** Whether the thread holds a reply newer than the last view. */
export const hasUnseenReply = (state: ThreadOwnerState): boolean => state.lastReplyAt !== undefined && state.lastReplyAt > (state.lastViewedAt ?? 0);

/** Whether opening the thread has something to mark as seen: a new reply, or why its snooze ended. */
export const hasUnseenState = (state: ThreadOwnerState): boolean => hasUnseenReply(state) || state.snoozeWake !== undefined;

/** A reply the owner has not seen, in a thread that is neither open nor mid-stream. */
export const hasUnreadReply = (state: ThreadOwnerState, context: { isOpen: boolean; isStreaming: boolean }): boolean =>
    !context.isOpen && !context.isStreaming && hasUnseenReply(state);
