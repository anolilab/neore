import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { BATCH, full } from "../../gdpr/batch";
import { eraseCheckpointsOfThreadBatch } from "./checkpoint-rows";
import { eraseHandoffsOfThreadBatch } from "./handoff-work";
import { clearMovePlansOf } from "./move-plan";
import { deleteSessionRow } from "./sessions";

/**
 * Deletes one batch of what a coding agent kept for a deleted chat: its sessions (with the gateway tokens and the shared dev server each
 * ended, and the list of paths a move's dry run left unread), the file checkpoints of its turns and its hand-off state. `true` when none are
 * left; `false` means the page runs again (`agent/threads.ts#deletePageForThreadIdHandler`).
 *
 * The session row holds the agent's last plan and terminal commands, the branch of a worktree and its usage, so it does not outlive the
 * chat. The delete's first page has already recorded each session as gone (`session-over.ts#recordSessionGone`), which is what keeps a
 * redelivered `session_open` from making a new chat for a session whose row is no longer here.
 */
export const deleteAcpRowsOfThread = async (ctx: MutationCtx, threadId: Id<"threads">): Promise<boolean> => {
    const checkpointsDone = await eraseCheckpointsOfThreadBatch(ctx, threadId);
    const handoffsDone = await eraseHandoffsOfThreadBatch(ctx, threadId);
    const { page: sessions } = await ctx.db.acpSessions.findMany({ limit: BATCH, where: { threadId } });

    await clearMovePlansOf(ctx, sessions);

    for (const session of sessions) {
        await deleteSessionRow(ctx, session, ctx.now);
    }

    return checkpointsDone && handoffsDone && !full(sessions);
};
