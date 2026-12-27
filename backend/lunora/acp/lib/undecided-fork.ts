import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { isTerminalCallStatus } from "../../devices/lib/state";
import { patchRow } from "../../lib/patch";
import { START_GRACE_MS, WORKTREE_SETUP_MS } from "./constants";

/** How many of the pending rows one read takes; a page that holds only stale rows is cleared and read again, so none is skipped. */
const PENDING_FORKS_PAGE = 20;

/**
 * How many pages one check reads, so the most it can look at, and clear, is `PENDING_FORKS_PAGE * PENDING_FORKS_MAX_PAGES` rows. Every row
 * read before the answer is a stale mark that is patched in the same mutation (and costs a read of its start call), so many restored forks
 * that lapsed while their source sat idle would otherwise exceed the mutation's limits and refuse the source's prompt. Marks left over are
 * cleared by the checks that follow.
 */
export const PENDING_FORKS_MAX_PAGES = 5;

/**
 * The `acp_start` call that opened a session. `openHostSession` writes the session row and the call with the same `now`, so the call is
 * found by the owner and that instant on `by_userId_createdAt`: a bounded read, where filtering by device and status alone walks every call
 * the computer ever made (`by_deviceId_status` holds all of its completed ones) inside a mutation that has a read limit.
 */
export const startCallOf = async (
    ctx: Pick<MutationCtx, "db">,
    session: Pick<Doc<"acpSessions">, "createdAt" | "deviceId" | "threadId" | "userId">,
): Promise<Doc<"deviceCalls"> | undefined> => {
    const call = await ctx.db.deviceCalls.findFirst({
        where: { createdAt: session.createdAt, deviceId: session.deviceId, threadId: session.threadId, toolName: "acp_start", userId: session.userId },
    });

    return call ?? undefined;
};

/**
 * Whether a fork's own session can still be answered by its agent's open report. A restored fork comes back `offline` with its wait kept
 * (`restoreHostThread`), and the end of its start no longer ends it (`endStartingSession` only ends a `starting` session), so the wait is
 * read off the start call itself: still open before its deadline, or answered less than {@link START_GRACE_MS} ago (longer for a session in
 * a worktree, whose setup script may run first). Past that the agent will not open, and the chat takes a turn instead of answering
 * `session_starting` for good.
 */
export const forkStartLapsed = async (ctx: Pick<MutationCtx, "db">, session: Doc<"acpSessions">, now: number): Promise<boolean> => {
    const start = await startCallOf(ctx, session);

    if (!start) {
        return true;
    }

    if (start.status === "completed") {
        return now >= (start.completedAt ?? start.deadline) + START_GRACE_MS + (session.worktreeId === undefined ? 0 : WORKTREE_SETUP_MS);
    }

    return isTerminalCallStatus(start.status) || now >= start.deadline;
};

/**
 * Whether the computer took this session's `acp_start`: one still claimed or answered can be followed by the agent's open report. A claim
 * is a 30 s lease that returns to `pending` with `claimedAt` kept (`checkAcpCall`), and the computer may still hold the start then (its
 * receipt log is written before it acts), so a call that was ever claimed counts as taken until it ends.
 */
export const startWasTaken = async (
    ctx: Pick<MutationCtx, "db">,
    session: Pick<Doc<"acpSessions">, "createdAt" | "deviceId" | "threadId" | "userId">,
): Promise<boolean> => {
    const call = await startCallOf(ctx, session);

    return call?.status === "claimed" || call?.status === "completed" || (call?.status === "pending" && call.claimedAt !== undefined);
};

/**
 * Whether the computer took this fork's `acp_start` (`startWasTaken`) and the agent can still open it: its open report may yet fork the
 * source's session, so the source stays held for it even when the fork's chat was deleted. A start nobody took is withdrawn with the chat,
 * and one past its lapse (`forkStartLapsed`) can no longer be answered.
 */
export const forkStartStillLive = async (ctx: Pick<MutationCtx, "db">, session: Doc<"acpSessions">, now: number): Promise<boolean> =>
    (await startWasTaken(ctx, session)) && !(await forkStartLapsed(ctx, session, now));

/**
 * Whether a chat forked from this one has a session that has not yet reported whether the agent forked (`acpSessions.awaitingForkResult`).
 * A turn sent into the source now would be in its agent session before the fork is decided, and the fork would hold it while its chat does
 * not show it, so every way a turn is sent into a host chat waits on this.
 *
 * Only the forks still waiting are read (`forkSourceThreadId`, set when the fork's session is queued, removed when its agent reports or
 * its session ends), never the chat's whole fork history: a chat with a thousand finished forks costs the same as one with none.
 *
 * A session that has ended no longer waits (the computer never took the start, or the agent never opened it), and neither does a restored
 * one whose start lapsed. The exception is a deleted fork whose start the computer claimed and that has not lapsed: it still holds the source.
 * Every path that ends a session removes the mark (`endSessionRow`) unless that claimed start is still live; one that slipped past (an
 * older row) is cleared here, so a stale mark never blocks the source for good.
 *
 * One check reads at most `PENDING_FORKS_MAX_PAGES` pages and clears the stale marks among them. When the budget runs out with marks still
 * left (the end of the list was not reached), the answer is `true`: a live undecided fork may sit past the bound, and a prompt must not be
 * let through over a mark nobody looked at. The refusal is retryable and makes progress, since every check clears another bounded batch, so
 * the stale marks drain over a few prompts and the answer settles once only live ones, or none, remain.
 */
export const hasUndecidedFork = async (ctx: MutationCtx, threadId: Id<"threads">): Promise<boolean> => {
    for (let pages = 0; pages < PENDING_FORKS_MAX_PAGES; pages += 1) {
        const { page } = await ctx.db.acpSessions.findMany({ limit: PENDING_FORKS_PAGE, where: { forkSourceThreadId: threadId } });

        for (const child of page) {
            // A fork restored from the trash comes back `offline`, still waiting: held only while its start can still be answered, as its own
            // chat is (`forkStartLapsed`), so a start that lapsed never holds the source for good.
            // A deleted fork (`ended`) keeps its mark while the computer's claimed start can still run (`endSessionRow`): the agent may yet fork
            // the source's session, and a restore of the chat would not bring a released hold back.
            if (
                child.awaitingForkResult === true &&
                (child.status === "ended"
                    ? await forkStartStillLive(ctx, child, ctx.now)
                    : child.status === "starting" || !(await forkStartLapsed(ctx, child, ctx.now)))
            ) {
                return true;
            }

            await patchRow(ctx.db, "acpSessions", child, { forkSourceThreadId: undefined });
        }

        // Each pass either answers or removes what it read; a full page of stale rows is followed by the next, up to the bound.
        if (page.length < PENDING_FORKS_PAGE) {
            return false;
        }
    }

    // The budget is spent on full pages of stale marks, all cleared above: a mark still there was not examined, so the source stays held.
    const { page: rest } = await ctx.db.acpSessions.findMany({ limit: 1, where: { forkSourceThreadId: threadId } });

    return rest.length > 0;
};
