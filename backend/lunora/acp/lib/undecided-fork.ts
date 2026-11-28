import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { patchRow } from "../../lib/patch";

/** How many of the pending rows one read takes; a page that holds only stale rows is cleared and read again, so none is skipped. */
const PENDING_FORKS_PAGE = 20;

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
        let cleared = 0;

        for (const child of page) {
            if (child.awaitingForkResult === true && child.status !== "ended") {
                return true;
            }

            await patchRow(ctx.db, "acpSessions", child, { forkSourceThreadId: undefined });
            cleared += 1;
        }

        // Each pass either answers or removes what it read, so this ends; a full page of stale rows is followed by the next.
        if (cleared === 0 || page.length < PENDING_FORKS_PAGE) {
            return false;
        }
    }
};
