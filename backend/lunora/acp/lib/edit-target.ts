import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { getThreadRow, parentOf } from "../../agent/branch-rows";
import { BRANCH_ROOT } from "../../agent/branch-tree";
import { isForkBeingCopied } from "./fork-claim";
import { isHostRunThread } from "./host-thread";

/**
 * The prompt of a host thread that an edit or a resend goes back to, or why it may not.
 *
 * - `not_found`: no such row in this thread, or not a prompt of the person's (a reply, a divider and a system row are never a place to go back to).
 * - `earlier_session`: the prompt was sent to an agent session that is not the thread's newest one (a switch of agent, `/clear`, or a chat copied from
 *   another). That session's checkpoints belong to its own agent and the newest one holds a handoff the earlier part is not part of, so the thread is not
 *   taken back across it. Judged by the row's creation against the newest session's: the session is made before the first prompt sent to it.
 * - `fork_copying`: a fork is copying the displayed path, which the new prompt would change the path under the copy.
 */
type EditTarget = { outcome: "ok"; parentId: string; row: Doc<"messages"> } | { outcome: "earlier_session" | "fork_copying" | "not_found" };

export const editTargetOf = async (
    ctx: Pick<QueryCtx, "db">,
    thread: Pick<Doc<"threads">, "_id" | "runner" | "userId">,
    session: Pick<Doc<"acpSessions">, "_creationTime">,
    messageId: string,
): Promise<EditTarget> => {
    const row = await getThreadRow(ctx, thread._id as Id<"threads">, messageId);

    if (!row || (row.message as { role?: string } | undefined)?.role !== "user") {
        return { outcome: "not_found" };
    }

    if (row._creationTime < session._creationTime) {
        return { outcome: "earlier_session" };
    }

    if (isHostRunThread(thread) && thread.userId !== undefined && (await isForkBeingCopied(ctx, thread.userId, thread._id as Id<"threads">))) {
        return { outcome: "fork_copying" };
    }

    const parent = await parentOf(ctx, thread._id as Id<"threads">, row);

    return { outcome: "ok", parentId: parent?._id ?? BRANCH_ROOT, row };
};
