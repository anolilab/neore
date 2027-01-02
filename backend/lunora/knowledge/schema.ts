/**
 * Non-table exports from the original `knowledge/schema.ts`.
 *
 * The table definitions moved to the generated top-level `lunora/schema.ts`;
 * these types and validators are still referenced by handlers, so they stay here.
 */
import { v } from "lunorash/server";

export type KnowledgeFileStatus = "pending" | "processing" | "indexed" | "failed" | "deleting";

/** How far the document job of a file has got (`knowledge/extraction-jobs.ts`). */
export const vKnowledgeIngestProgress = v.object({
    chunksDone: v.number(),
    pagesDone: v.number(),
    pagesTotal: v.number(),
    phase: v.union(v.literal("clearing"), v.literal("indexing"), v.literal("reading")),
    // Its owner stopped it (`stopKnowledgeFile`). A Try again removes it.
    stopped: v.optional(v.boolean()),
    // Deliveries of the job's start that could not hand it to the Worker.
    submits: v.optional(v.number()),
});

/**
 * A knowledge file as `listFiles` hands it to the client: every column of the row but what a document job keeps for itself (`ingestJobId`,
 * `ingestFileRef`, `ingestCursor`, `ingestPinned`), and `documentJob`, which is no column: it says the row has a job, so that it can be
 * tried again. `job-fields.test.ts` fails when `schema.ts` gains a column that is in neither list.
 */
export const listedKnowledgeFileFields = {
    _creationTime: v.number(),
    _id: v.id("knowledgeFiles"),
    addedByOthersAt: v.optional(v.number()),
    chunkCount: v.optional(v.number()),
    collectionId: v.optional(v.id("knowledgeCollections")),
    createdAt: v.number(),
    documentJob: v.optional(v.boolean()),
    error: v.optional(v.string()),
    ingestDigest: v.optional(v.string()),
    ingestProgress: v.optional(vKnowledgeIngestProgress),
    mimeType: v.string(),
    name: v.string(),
    organizationId: v.optional(v.string()),
    relativePath: v.optional(v.string()),
    size: v.number(),
    sourceUrl: v.optional(v.string()),
    status: v.string(),
    storageKey: v.optional(v.string()),
    summary: v.optional(v.string()),
    updatedAt: v.optional(v.number()),
    userId: v.string(),
    vaultFileId: v.optional(v.id("files")),
};
