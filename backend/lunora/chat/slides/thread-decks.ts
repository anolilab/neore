import type { MutationCtx } from "../../_generated/server";
import { BATCH, deleteParentsWithChildren } from "../../gdpr/batch";

/**
 * Deletes one batch of a chat's slide decks with their slides (`agent/threads.ts#deletePageForThreadIdHandler`). `true` when none are
 * left; `false` means the page runs again.
 */
export const deleteDecksOfThread = async (ctx: MutationCtx, threadId: string): Promise<boolean> => {
    const decks = await ctx.db
        .query("presentations")
        .withIndex("by_thread_and_status", (q) => q.eq("threadId", threadId as never))
        .take(BATCH);

    const more = await deleteParentsWithChildren(
        decks,
        async (deck) =>
            await ctx.db
                .query("presentationSlides")
                .withIndex("by_presentation_and_number", (q) => q.eq("presentationId", deck._id))
                .take(BATCH),
        {
            child: (slide) => ctx.db.delete("presentationSlides", slide._id),
            parent: (deck) => ctx.db.delete("presentations", deck._id),
        },
    );

    return !more;
};
