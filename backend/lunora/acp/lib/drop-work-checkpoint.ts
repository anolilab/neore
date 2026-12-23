/**
 * Removes a session's work checkpoint (`acp/lib/work-checkpoint.ts`): when a turn begins, when the folder's files are to
 * be restored, and when a switch moves it to the next session. Its own file, so the stream writes that call it load
 * nothing else.
 */
import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { patchById } from "../../lib/patch";

export const dropWorkCheckpoint = async (ctx: Pick<MutationCtx, "db">, session: Doc<"acpSessions"> | null | undefined): Promise<void> => {
    if (session?.checkpoint !== undefined) {
        // By id: the row is read again, so a stale copy never writes old fields back.
        await patchById(ctx.db, "acpSessions", session._id, { checkpoint: undefined });
    }
};
