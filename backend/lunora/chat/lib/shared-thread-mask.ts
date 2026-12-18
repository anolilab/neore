/**
 * The mask a WRITER applies to a batch of message rows before they are stored in a SHARED thread. The rows keep the author's
 * terms as placeholders (`maskStoredRow`), so a collaborator or the owner who reads them sees the label, never the terms. A
 * private thread, or an author with no terms, stores the rows as they are. Action-only: the author's terms may live on another
 * shard (`readSensitiveTermMask`), which only an action can read.
 */
import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import type { SensitiveTermMask } from "./sensitive-terms";
import { readSensitiveTermMask } from "./sensitive-terms-read";

export interface SharedBatchMask {
    mask: SensitiveTermMask;
    /** The person whose terms the mask holds: stamped on every row as `maskOwner`. */
    owner: string;
}

/**
 * The mask for a batch written by `authorId` into `threadId`, or `undefined` when nothing needs masking: the thread is private, or
 * the author has no terms. A batch with no named author is written as the thread's owner (`addMessagesHandler`), so that owner is
 * the author.
 */
export const sharedBatchMaskFor = async (
    ctx: Pick<ActionCtx, "runQuery">,
    threadId: Id<"threads">,
    authorId: string | null | undefined,
): Promise<SharedBatchMask | undefined> => {
    if (!(await ctx.runQuery(internal.agent.threads.isThreadSharedWithOthers, { threadId }))) {
        return undefined;
    }

    const thread = authorId ? null : await ctx.runQuery(internal.agent.threads.getThreadInternal, { threadId });
    const owner = authorId ?? thread?.userId ?? null;

    if (!owner) {
        return undefined;
    }

    const mask = await readSensitiveTermMask(ctx, owner);

    return mask ? { mask, owner } : undefined;
};
