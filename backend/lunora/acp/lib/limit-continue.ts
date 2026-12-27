/**
 * Takes back the wish that a chat continues when its usage limit resets (`acp/usage-limit-continue.ts`): the owner's cancel, a newer
 * turn and a switch. Its own file, so the stream writes that call it load nothing else.
 */
import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { logger } from "../../lib/logger";
import { patchById } from "../../lib/patch";

export const cancelLimitContinue = async (ctx: Pick<MutationCtx, "db" | "scheduler">, session: Doc<"acpSessions"> | null | undefined): Promise<void> => {
    const marker = session?.limitContinue;

    if (!session || !marker) {
        return;
    }

    // One with a reason has no job left. A job the cancel misses finds no marker and does nothing.
    if (marker.reason === undefined && marker.jobId !== undefined) {
        await ctx.scheduler.cancel(marker.jobId).catch((error: unknown) => {
            logger.warn("acp: a continue-at-reset job was not cancelled", {
                errorClass: error instanceof Error ? error.constructor.name : typeof error,
                threadId: session.threadId,
            });
        });
    }

    // By id: the row is read again, so a stale copy never writes old fields back.
    await patchById(ctx.db, "acpSessions", session._id, { limitContinue: undefined });
};
