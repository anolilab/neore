import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { sha256Hex } from "../../lib/crypto";

/**
 * A digest of what the chat's last copied message (its last settled one, or a failed or interrupted newest reply) says now. `messages` has no `updatedAt` or version column and an edit in place keeps the
 * row's id, creation time and display time, so the stored content is the only thing that changes with one. A fork takes the stamp before it
 * copies and `openHostFork` takes it again: a difference is a reply edited while the history was copied, which the child would show as
 * edited while its forked agent session still holds the original. `null` when the row is gone or is not this chat's.
 */
export const forkReplyStamp = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">, messageId: Id<"messages">): Promise<string | null> => {
    const row = await ctx.db.get("messages", messageId);

    if (!row || row.threadId !== threadId) {
        return null;
    }

    return await sha256Hex(JSON.stringify([row.status, row.text ?? null, row.message ?? null, row.error ?? null, row.fileIds ?? null]));
};
