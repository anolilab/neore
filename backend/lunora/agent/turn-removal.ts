/** Taking one turn's rows out of the middle of a thread, where other rows were written after them and stay. */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { syncActiveAgent } from "./agent-switch";
import { parentOf } from "./branch-rows";
import { BRANCH_ROOT } from "./branch-tree";
import { deleteMessage } from "./messages";
import { patchThread } from "./table-writes";

/**
 * Deletes `removed` (the turn's prompt first). A row of `later` that followed one of them now follows the row the prompt
 * followed, and a thread whose active leaf stood on one goes back there, so a chat on an older branch stays on it.
 */
export const removeTurnRows = async (
    ctx: MutationCtx,
    threadId: Id<"threads">,
    removed: ReadonlyArray<Doc<"messages">>,
    later: ReadonlyArray<Doc<"messages">>,
): Promise<void> => {
    const [prompt] = removed;

    if (prompt === undefined) {
        return;
    }

    const removedIds = new Set<string>(removed.map((row) => row._id));
    const before = await parentOf(ctx, threadId, prompt);

    // Parents are read while the rows still stand: one without `parentMessageId` follows whatever row is before it.
    for (const row of later) {
        if (removedIds.has(row._id)) {
            continue;
        }

        const parent = await parentOf(ctx, threadId, row);

        if (parent !== null && removedIds.has(parent._id)) {
            await ctx.db.patch("messages", row._id, { parentMessageId: before?._id ?? BRANCH_ROOT });
        }
    }

    // One at a time: a delete releases file references read-modify-write.
    for (const row of removed) {
        await deleteMessage(ctx, row);
    }

    const thread = await ctx.db.get("threads", threadId);

    if (before !== null && thread?.activeLeafMessageId !== undefined && removedIds.has(thread.activeLeafMessageId)) {
        await patchThread(ctx.db, threadId, { activeLeafMessageId: before._id as Id<"messages"> });
        await syncActiveAgent(ctx, threadId, before._id);
    }
};
