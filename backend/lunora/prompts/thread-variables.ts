import type { MutationCtx } from "../_generated/server";
import { BATCH, deleteOneByOne, full } from "../gdpr/batch";

/** Deletes one batch of the variable values typed into a chat's prompts. `true` when none are left; `false` means the page runs again. */
export const deleteVariablesOfThread = async (ctx: MutationCtx, threadId: string): Promise<boolean> => {
    const rows = await ctx.db
        .query("threadVariables")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .take(BATCH);

    await deleteOneByOne(rows, (row) => ctx.db.delete("threadVariables", row._id));

    return !full(rows);
};
