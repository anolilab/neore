import type { MutationCtx } from "../_generated/server";
import { BATCH, deleteParentsWithChildren } from "../gdpr/batch";

/**
 * Deletes one batch of a chat's canvas documents with their versions (`threads.ts#deletePageForThreadIdHandler`). `true` when none
 * are left; `false` means the page runs again. The pins that name a document go with the chat's pins.
 */
export const deleteDocumentsOfThread = async (ctx: MutationCtx, threadId: string): Promise<boolean> => {
    const documents = await ctx.db
        .query("documents")
        .withIndex("by_threadId_and_kind", (q) => q.eq("threadId", threadId as never))
        .take(BATCH);

    const more = await deleteParentsWithChildren(
        documents,
        async (document) =>
            await ctx.db
                .query("documentVersions")
                .withIndex("by_documentId_version", (q) => q.eq("documentId", document._id))
                .take(BATCH),
        {
            child: (version) => ctx.db.delete("documentVersions", version._id),
            parent: (document) => ctx.db.delete("documents", document._id),
        },
    );

    return !more;
};
