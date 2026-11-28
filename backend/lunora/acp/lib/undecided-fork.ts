import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { isTerminalCallStatus } from "../../devices/lib/state";
import { patchRow } from "../../lib/patch";
import { START_GRACE_MS } from "./constants";

/** How many of the pending rows one read takes; a page that holds only stale rows is cleared and read again, so none is skipped. */
const PENDING_FORKS_PAGE = 20;

/**
 * Whether a fork's own session can still be answered by its agent's open report. A restored fork comes back `offline` with its wait kept
 * (`restoreHostThread`), and the end of its start no longer ends it (`endStartingSession` only ends a `starting` session), so the wait is
 * read off the start call itself: still open before its deadline, or answered less than {@link START_GRACE_MS} ago. Past that the agent will
 * not open, and the chat takes a turn instead of answering `session_starting` for good.
 */
export const forkStartLapsed = async (ctx: Pick<MutationCtx, "db">, session: Doc<"acpSessions">, now: number): Promise<boolean> => {
    const start = await ctx.db.deviceCalls.findFirst({
        orderBy: [{ _creationTime: "desc" }],
        where: { deviceId: session.deviceId, threadId: session.threadId, toolName: "acp_start" },
    });

    if (!start) {
        return true;
    }

    if (start.status === "completed") {
        return now >= (start.completedAt ?? start.deadline) + START_GRACE_MS;
    }

    return isTerminalCallStatus(start.status) || now >= start.deadline;
};

/**
 * Whether a chat forked from this one has a session that has not yet reported whether the agent forked (`acpSessions.awaitingForkResult`).
 * A turn sent into the source now would be in its agent session before the fork is decided, and the fork would hold it while its chat does
 * not show it, so every way a turn is sent into a host chat waits on this.
 *
 * Only the forks still waiting are read (`forkSourceThreadId`, set when the fork's session is queued, removed when its agent reports or
 * its session ends), never the chat's whole fork history: a chat with a thousand finished forks costs the same as one with none.
 *
 * A session that has ended no longer waits (the chat was deleted, the computer never took the start, or the agent never opened it).
 * Every path that ends a session removes the mark (`endSessionRow`); one that slipped past (an older row) is cleared here, so a stale
 * mark never blocks the source for good.
 */
export const hasUndecidedFork = async (ctx: MutationCtx, threadId: Id<"threads">): Promise<boolean> => {
    for (;;) {
        const { page } = await ctx.db.acpSessions.findMany({ limit: PENDING_FORKS_PAGE, where: { forkSourceThreadId: threadId } });

        for (const child of page) {
            if (child.awaitingForkResult === true && child.status !== "ended") {
                return true;
            }

            await patchRow(ctx.db, "acpSessions", child, { forkSourceThreadId: undefined });
        }

        // Each pass either answers or removes what it read, so this ends; a full page of stale rows is followed by the next.
        if (page.length < PENDING_FORKS_PAGE) {
            return false;
        }
    }
};
