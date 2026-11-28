import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { sessionOfThread } from "./sessions";

/** How many of a chat's fork links one read takes; every page is read, so a chat with more forks than this is still checked whole. */
const FORK_LINKS_PAGE = 20;

/**
 * Whether a chat forked from this one has a session that has not yet reported whether the agent forked (`acpSessions.awaitingForkResult`).
 * A turn sent into the source now would be in its agent session before the fork is decided, and the fork would hold it while its chat does
 * not show it, so every way a turn is sent into a host chat waits on this.
 *
 * A session that has ended no longer waits: its report cannot arrive (the chat was deleted, the computer never took the start, or the agent
 * never opened it), and the flag stays on the row only so a restored chat is not given a session to wait on (`restoreHostThread`).
 */
export const hasUndecidedFork = async (ctx: MutationCtx, threadId: Id<"threads">): Promise<boolean> => {
    let cursor: string | undefined;

    do {
        const { continueCursor, isDone, page } = await ctx.db.threadRelationships.findMany({
            cursor,
            limit: FORK_LINKS_PAGE,
            where: { branchType: "branch", parentThreadId: threadId },
        });

        for (const link of page) {
            const child = await sessionOfThread(ctx, link.threadId);

            if (child?.awaitingForkResult === true && child.status !== "ended") {
                return true;
            }
        }

        cursor = isDone ? undefined : (continueCursor ?? undefined);
    } while (cursor !== undefined);

    return false;
};
