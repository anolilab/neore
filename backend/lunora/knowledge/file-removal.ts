/**
 * Removing one knowledge file with everything hanging off it: chunks, their
 * embeddings (deferred — an action deletes vectors and retries a failed
 * delete), the thread and project links, and the object stored for a pasted,
 * folder or archive document.
 * An uploaded file's vault row is the user's and stays.
 *
 * Many files at once (a collection deleted with its files) are not removed in
 * the caller's mutation: they are marked {@link DELETING_STATUS} and drained a
 * bounded batch at a time by `knowledge/housekeeping.ts`. So is a single file a
 * document job read, which may hold four times the passages one mutation should
 * delete; its job is told to stop and what it wrote is deleted.
 */
import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { scheduleObjectDeletion } from "../lib/storage-cleanup";

/** A file marked for removal: hidden from the user at once, drained in the background. */
export const DELETING_STATUS = "deleting";

/**
 * Deletes up to `limit` of the file's chunks, scheduling their embeddings'
 * deletion. `done` when none are left, so {@link deleteKnowledgeFile} can
 * finish the file within a bounded mutation.
 */
export const deleteKnowledgeFileChunks = async (
    ctx: Pick<MutationCtx, "db" | "scheduler">,
    fileId: Id<"knowledgeFiles">,
    limit: number,
): Promise<{ deleted: number; done: boolean }> => {
    const chunks = await ctx.db
        .query("knowledgeChunks")
        .withIndex("by_fileId_chunkIndex", (q) => q.eq("fileId", fileId))
        .take(limit + 1);
    const batch = chunks.slice(0, limit);
    const embeddingIds = batch.map((chunk) => chunk.embeddingId).filter((id): id is string => typeof id === "string" && id.length > 0);

    await Promise.all(batch.map((chunk) => ctx.db.delete("knowledgeChunks", chunk._id)));

    if (embeddingIds.length > 0) {
        await ctx.scheduler.runAfter(0, internal.knowledge.delete_embeddings.deleteEmbeddingsBatch, { embeddingIds });
    }

    return { deleted: batch.length, done: chunks.length <= limit };
};

export const deleteKnowledgeFile = async (ctx: Pick<MutationCtx, "db" | "scheduler">, file: Doc<"knowledgeFiles">): Promise<void> => {
    const chunks = await ctx.db
        .query("knowledgeChunks")
        .withIndex("by_fileId_chunkIndex", (q) => q.eq("fileId", file._id))
        .collect();
    const embeddingIds = chunks.map((chunk) => chunk.embeddingId).filter((id): id is string => typeof id === "string" && id.length > 0);

    await Promise.all(chunks.map((chunk) => ctx.db.delete("knowledgeChunks", chunk._id)));

    if (embeddingIds.length > 0) {
        await ctx.scheduler.runAfter(0, internal.knowledge.delete_embeddings.deleteEmbeddingsBatch, { embeddingIds });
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
    await scheduleObjectDeletion(ctx, [file.storageKey]);
    await ctx.db.delete("knowledgeFiles", file._id);
};

/**
 * Tells the document-jobs Worker to stop a file's job and deletes everything written under the file's `extracted/` prefix. A no-op for a
 * file that never had a job. Safe to ask twice: a removal asks at once, and the drain's last step again, for a write that was in flight.
 */
export const scheduleKnowledgeJobStop = async (ctx: Pick<MutationCtx, "scheduler">, file: Doc<"knowledgeFiles">): Promise<void> => {
    if (file.ingestJobId === undefined || file.ingestFileRef === undefined) {
        return;
    }

    await ctx.scheduler.runAfter(0, internal.knowledge.extraction_jobs.stopKnowledgeJob, {
        fileRef: file.ingestFileRef,
        jobId: file.ingestJobId,
        purge: "file",
    });
};

/**
 * What removing one file does: a file with no job goes at once, with its passages. A job's file is marked, so no batch can add to it, and
 * drained in bounded steps.
 */
export const removeKnowledgeFile = async (ctx: Pick<MutationCtx, "db" | "scheduler">, file: Doc<"knowledgeFiles">, now: number): Promise<void> => {
    if (file.ingestJobId === undefined) {
        await deleteKnowledgeFile(ctx, file);

        return;
    }

    await ctx.db.patch("knowledgeFiles", file._id, { status: DELETING_STATUS, updatedAt: now });
    await scheduleKnowledgeJobStop(ctx, file);
    await ctx.scheduler.runAfter(0, internal.knowledge.housekeeping.drainDeletingFiles, {});
};
