import type { MutationCtx } from "../_generated/server";
import { BATCH, deleteOneByOne, full } from "../gdpr/batch";

/** Deletes one batch of the follow-up suggestions made from a chat's replies. `true` when none are left; `false` means the page runs again. */
export const deleteSuggestionsOfThread = async (ctx: MutationCtx, threadId: string): Promise<boolean> => {
    const rows = await ctx.db
        .query("followupSuggestions")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .take(BATCH);

    await deleteOneByOne(rows, (row) => ctx.db.delete("followupSuggestions", row._id));

    return !full(rows);
};
