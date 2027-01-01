/**
 * The knowledge module's erasure for account deletion (called by
 * `gdpr/steps/residual-deletion-steps.ts`). Plain functions over the caller's
 * `ctx`; batching follows `gdpr/batch.ts`. A chunk's embedding row is a vector
 * row owned by `agent`, so it is deleted through `agent/gdpr.ts`.
 */
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { eraseEmbeddingRow } from "../agent/gdpr";
import { BATCH, type BatchResult, deleteOneByOne, full } from "../gdpr/batch";
import { stagingKeyFor, uploadStateKeyFor } from "../lib/chat-upload-staging";
import { scheduleObjectDeletion } from "../lib/storage-cleanup";
import { DELETING_STATUS, scheduleKnowledgeJobStop } from "./file-removal";

/**
 * Knowledge files, their chunks, the chunks' embeddings, the thread/project
 * links and the user's knowledge collections. The uploaded bytes are the vault `files` row the knowledge file points
 * at, whose R2 object `deleteUserFiles` removes. Deleting an `embeddings_*` row
 * propagates to its Vectorize index (`db.delete` on a vectorized table does).
 */
export const eraseKnowledgeForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const files = await ctx.db
        .query("knowledgeFiles")
        .withIndex("by_userId_status", (q) => q.eq("userId", userId))
        .take(BATCH);

    let hasMore = full(files);

    for (const file of files) {
        // A job's file is marked first, so no batch adds passages behind this walk, and its job is stopped at once.
        const marking = file.ingestJobId !== undefined && file.status !== DELETING_STATUS;

        if (marking) {
            await ctx.db.patch("knowledgeFiles", file._id, { status: DELETING_STATUS, updatedAt: ctx.now });
            await scheduleKnowledgeJobStop(ctx, file);
        }

        const chunks = await ctx.db
            .query("knowledgeChunks")
            .withIndex("by_fileId_chunkIndex", (q) => q.eq("fileId", file._id))
            .take(BATCH);

        for (const chunk of chunks) {
            if (chunk.embeddingId) {
                await eraseEmbeddingRow(ctx, chunk.embeddingId, "knowledge embedding");
            }

            await ctx.db.delete("knowledgeChunks", chunk._id);
        }

        // A file with more chunks than one batch stays for the next round.
        if (full(chunks)) {
            hasMore = true;
            continue;
        }

        const [threadLinks, projectLinks] = await Promise.all([
            ctx.db
                .query("threadKnowledge")
                .withIndex("by_knowledgeFileId", (q) => q.eq("knowledgeFileId", file._id))
                .collect(),
            ctx.db
                .query("projectKnowledge")
                .withIndex("by_knowledgeFileId", (q) => q.eq("knowledgeFileId", file._id))
                .collect(),
        ]);

        await Promise.all([
            ...threadLinks.map((link) => ctx.db.delete("threadKnowledge", link._id)),
            ...projectLinks.map((link) => ctx.db.delete("projectKnowledge", link._id)),
        ]);
        // A document added without the vault (folder, Notion export) has its own object.
        await scheduleObjectDeletion(ctx, [file.storageKey]);

        // A file marked by an earlier pass is stopped again here, for a write that was in flight then.
        if (!marking) {
            await scheduleKnowledgeJobStop(ctx, file);
        }

        await ctx.db.delete("knowledgeFiles", file._id);
    }

    // Chunks whose file row is already gone.
    const orphans = await ctx.db
        .query("knowledgeChunks")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(BATCH);

    for (const chunk of orphans) {
        if (chunk.embeddingId) {
            await eraseEmbeddingRow(ctx, chunk.embeddingId, "knowledge embedding");
        }

        await ctx.db.delete("knowledgeChunks", chunk._id);
    }

    // Uploads under way: their bytes are in R2 with no file row to name them.
    const reservations = await ctx.db
        .query("knowledgeUploadReservations")
        .withIndex("by_userId_uploadId", (q) => q.eq("userId", userId))
        .take(BATCH);

    for (const reservation of reservations) {
        await scheduleObjectDeletion(ctx, [stagingKeyFor(userId, reservation.uploadId, "knowledge"), uploadStateKeyFor(userId, reservation.uploadId)]);
        await ctx.db.delete("knowledgeUploadReservations", reservation._id);
    }

    // Collection links on this shard, and the user's collections (`.global()`: ORM facade).
    const links = await ctx.db
        .query("knowledgeCollectionLinks")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(BATCH);
    const { page: collections } = await ctx.db.knowledgeCollections.findMany({ limit: BATCH, where: { userId } });

    await Promise.all([
        ...links.map((row) => ctx.db.delete("knowledgeCollectionLinks", row._id)),
        ...collections.map((row) => ctx.db.delete("knowledgeCollections", row._id)),
    ]);

    return { hasMore: hasMore || full(orphans) || full(reservations) || full(links) || full(collections) };
};

/** Deletes one batch of a deleted thread's links to knowledge collections. `true` when none are left; `false` means the page runs again. */
export const deleteKnowledgeLinksOfThread = async (ctx: MutationCtx, threadId: Id<"threads">): Promise<boolean> => {
    const links = await ctx.db
        .query("knowledgeCollectionLinks")
        .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
        .take(BATCH);

    await deleteOneByOne(links, (link) => ctx.db.delete("knowledgeCollectionLinks", link._id));

    return !full(links);
};

/** A project's knowledge links (`projectKnowledge`), one batch. Runs with the project's other rows. */
export const eraseProjectKnowledgeForProject = async (ctx: MutationCtx, projectId: Id<"projects">): Promise<BatchResult> => {
    const rows = await ctx.db
        .query("projectKnowledge")
        .withIndex("by_projectId", (q) => q.eq("projectId", projectId))
        .take(BATCH);

    await Promise.all(rows.map((row) => ctx.db.delete("projectKnowledge", row._id)));

    return { hasMore: full(rows) };
};
