/**
 * Knowledge Base CRUD Functions
 *
 * Internal queries and mutations for managing knowledge base files,
 * chunks, and thread attachments.
 */
import { throwThreadNotFound } from "../lib/error-helpers";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import { patchMessage } from "../agent/table-writes";
import { requireOwnedThread, requireThreadPermission } from "../agent/thread-read-access";
import { callerSessionNotOwn } from "../auth/lib/caller-session";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { rowsByIds } from "../lib/id-batches";
import { extractKeywordTerms, scoreKeywordCandidates } from "./hybrid";
import { withoutUndefined } from "../lib/patch";
import { admitKnowledgeFiles } from "../lib/rls/scope";
import { vSource } from "../agent/validators";
import { type KnowledgeSource, mergeKnowledgeSources } from "./citations";
import { deleteKnowledgeFileChunks, DELETING_STATUS, removeKnowledgeFile } from "./file-removal";
import { isStuckIngest } from "./housekeeping";
import { normalizeRelativePath, requireOwnCollectionId } from "./documents-shared";
import { withoutJobFields } from "./job-state";
import { listedKnowledgeFileFields } from "./schema";
import { assertKnowledgeQuota, knowledgeTierOf } from "./quota";
import { MAX_LENGTH } from "../lib/validators";

// ============================================================================
// Internal Queries
// ============================================================================

export const getFile = internalQuery
    .input({ fileId: v.id("knowledgeFiles") })
    .query(async ({ args: { fileId }, ctx }) => await ctx.db.get("knowledgeFiles", fileId));

/**
 * The organization a collection is shared with, or `null` for one that is not (or is gone). A `.global()` row, so it is read by id:
 * the model space of a file's ingest and summary (`knowledge/file-space.ts`).
 */
export const getCollectionOrganization = internalQuery
    .input({ collectionId: v.id("knowledgeCollections") })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args, ctx }) => {
        const collection = await ctx.db.knowledgeCollections.findFirst({ where: { _id: args.collectionId } });

        return collection?.organizationId ?? null;
    });

export const getIndexedFileIds = internalQuery.input({ userId: v.string() }).query(async ({ args: { userId }, ctx }) => {
    const files = await ctx.db
        .query("knowledgeFiles")
        .withIndex("by_userId_status", (q) => q.eq("userId", userId).eq("status", "indexed"))
        .collect();

    return files.map((f) => f._id as string);
});

export const getFileChunks = internalQuery
    .input({
        fileId: v.id("knowledgeFiles"),
        limit: v.optional(v.number()),
    })
    .query(async ({ args: { fileId, limit }, ctx }) => {
        const chunks = await ctx.db
            .query("knowledgeChunks")
            .withIndex("by_fileId_chunkIndex", (q) => q.eq("fileId", fileId))
            .take(limit ?? 10);

        return chunks.map((c) => {
            return {
                chunkIndex: c.chunkIndex,
                content: c.content,
            };
        });
    });

export const getThreadKnowledgeFileIds = internalQuery.input({ threadId: v.id("threads") }).query(async ({ args: { threadId }, ctx }) => {
    const links = await ctx.db
        .query("threadKnowledge")
        .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
        .collect();

    return links.map((l) => l.knowledgeFileId as string);
});

/** Vectorize's top-K ceiling: no search asks for more chunks, so a longer id list is never fanned out. */
const MAX_CHUNK_LOOKUPS = 100;

/**
 * Chunks scanned per embedding id in the batched lookup. An embedding id normally names one chunk, but a
 * failed re-ingest can leave a second row beside it; scanning a small fixed number per id keeps the
 * first-row choice (earliest `_creationTime`, then `_id`) without reading an unbounded number of rows.
 */
const CHUNK_ROWS_PER_EMBEDDING = 4;

export const getChunksByEmbeddingIds = internalQuery
    .input({
        embeddingIds: v.array(v.string()),
        knowledgeFileIds: v.array(v.string()),
        userId: v.string(),
    })
    .output(
        v.array(
            v.object({
                /** The chunk's file was added from a sign-in not the owner's own (`knowledgeFiles.addedByOthersAt`). */
                addedByOthers: v.optional(v.literal(true)),
                chunkId: v.string(),
                chunkIndex: v.number(),
                content: v.string(),
                embeddingId: v.string(),
                fileId: v.string(),
                fileName: v.string(),
                pageNumber: v.optional(v.number()),
                pageTo: v.optional(v.number()),
                sectionHeading: v.optional(v.string()),
            }),
        ),
    )
    .query(async ({ args: { embeddingIds, knowledgeFileIds, userId }, ctx }) => {
        const wanted = embeddingIds.slice(0, MAX_CHUNK_LOOKUPS);

        if (wanted.length === 0) {
            return [];
        }

        const fileIdSet = new Set(knowledgeFileIds);
        const distinctEmbeddingIds = [...new Set(wanted)];
        // One shard statement reads every wanted chunk and its owner's files in a second.
        const { page: chunkRows } = await ctx.db.knowledgeChunks.findMany({
            limit: distinctEmbeddingIds.length * CHUNK_ROWS_PER_EMBEDDING,
            orderBy: [{ _creationTime: "asc" }, { _id: "asc" }],
            where: { embeddingId: { in: distinctEmbeddingIds }, userId },
        });

        // One chunk per embedding id (the old `.first()` lookups returned one row per id): the earliest row.
        // Iterating `wanted` (not `chunkRows`) keeps the request's order and repeats a chunk for a repeated id.
        const chunkByEmbeddingId = new Map<string, (typeof chunkRows)[number]>();

        for (const chunk of chunkRows) {
            if (chunk.embeddingId !== undefined && !chunkByEmbeddingId.has(chunk.embeddingId)) {
                chunkByEmbeddingId.set(chunk.embeddingId, chunk);
            }
        }

        const ownedChunks = wanted.flatMap((embeddingId) => {
            const chunk = chunkByEmbeddingId.get(embeddingId);

            return chunk && fileIdSet.has(chunk.fileId as string) ? [chunk] : [];
        });

        if (ownedChunks.length === 0) {
            return [];
        }

        const uniqueFileIds = [...new Set(ownedChunks.map((chunk) => chunk.fileId))];
        const { page: fileRows } = await ctx.db.knowledgeFiles.findMany({
            limit: uniqueFileIds.length,
            where: { _id: { in: uniqueFileIds }, userId },
        });
        const files = new Map(fileRows.map((file) => [file._id as string, file]));
        const results: {
            addedByOthers?: true;
            chunkId: string;
            chunkIndex: number;
            content: string;
            embeddingId: string;
            fileId: string;
            fileName: string;
            pageNumber?: number;
            pageTo?: number;
            sectionHeading?: string;
        }[] = [];

        for (const chunk of ownedChunks) {
            const file = files.get(chunk.fileId as string);

            if (!file) {
                continue;
            }

            const { pageNumber, sectionHeading } = chunk.metadata ?? {};
            const { pageTo } = chunk;

            results.push({
                ...(file.addedByOthersAt !== undefined && { addedByOthers: true as const }),
                chunkId: chunk._id as string,
                chunkIndex: chunk.chunkIndex,
                content: chunk.content,
                embeddingId: chunk.embeddingId ?? "",
                fileId: chunk.fileId as string,
                fileName: file.name,
                ...(pageNumber !== undefined && { pageNumber }),
                ...(pageTo !== undefined && { pageTo }),
                ...(sectionHeading && { sectionHeading }),
            });
        }

        return results;
    });

/** Hits read per keyword term; also the ceiling on a term's observed document frequency. */
const KEYWORD_HITS_PER_TERM = 50;

/**
 * Keyword (BM25) leg of hybrid knowledge retrieval — see `hybrid.ts`.
 *
 * One `search_content` lookup per salient query term, all in this one query so
 * the action pays a single round-trip to the user's shard. Scoring runs over
 * every hit (so document frequency matches the corpus size it is compared to);
 * the file filter applies afterwards.
 */
export const keywordSearchChunks = internalQuery
    .input({
        knowledgeFileIds: v.array(v.string()),
        limit: v.number(),
        query: v.string(),
        userId: v.string(),
    })
    .output(
        v.array(
            v.object({
                /** The chunk's file was added from a sign-in not the owner's own (`knowledgeFiles.addedByOthersAt`). */
                addedByOthers: v.optional(v.literal(true)),
                chunkId: v.string(),
                chunkIndex: v.number(),
                content: v.string(),
                fileId: v.string(),
                fileName: v.string(),
                pageNumber: v.optional(v.number()),
                pageTo: v.optional(v.number()),
                score: v.number(),
                sectionHeading: v.optional(v.string()),
            }),
        ),
    )
    .query(async ({ args: { knowledgeFileIds, limit, query, userId }, ctx }) => {
        const terms = extractKeywordTerms(query);

        if (terms.length === 0 || knowledgeFileIds.length === 0) {
            return [];
        }

        const termHits = await Promise.all(
            terms.map(async (term) => {
                const chunks = await ctx.db
                    .query("knowledgeChunks")
                    .withSearchIndex("search_content", (q) => q.search("content", term).eq("userId", userId))
                    .take(KEYWORD_HITS_PER_TERM);

                return {
                    hits: chunks.map((chunk) => {
                        return { chunk, content: chunk.content, id: chunk._id as string };
                    }),
                    term,
                };
            }),
        );

        const indexedFiles = await ctx.db
            .query("knowledgeFiles")
            .withIndex("by_userId_status", (q) => q.eq("userId", userId).eq("status", "indexed"))
            .collect();
        const corpusSize = indexedFiles.reduce((sum, file) => sum + (file.chunkCount ?? 0), 0);

        const fileIdSet = new Set(knowledgeFileIds);
        const fileRows = new Map<string, Pick<Doc<"knowledgeFiles">, "addedByOthersAt" | "name">>(indexedFiles.map((file) => [file._id as string, file]));
        const results: {
            addedByOthers?: true;
            chunkId: string;
            chunkIndex: number;
            content: string;
            fileId: string;
            fileName: string;
            pageNumber?: number;
            pageTo?: number;
            score: number;
            sectionHeading?: string;
        }[] = [];

        for (const { candidate, score } of scoreKeywordCandidates(termHits, corpusSize)) {
            if (results.length >= limit) {
                break;
            }

            const fileId = candidate.chunk.fileId as string;

            if (!fileIdSet.has(fileId)) {
                continue;
            }

            let file = fileRows.get(fileId);

            if (file === undefined) {
                // Explicit fileIds may name a file that is not (or no longer) `indexed`.
                const row = await ctx.db.get("knowledgeFiles", candidate.chunk.fileId);

                if (!row || row.userId !== userId) {
                    continue;
                }

                file = row;
                fileRows.set(fileId, row);
            }

            const { pageNumber, sectionHeading } = candidate.chunk.metadata ?? {};
            const { pageTo } = candidate.chunk;

            results.push({
                ...(file.addedByOthersAt !== undefined && { addedByOthers: true as const }),
                chunkId: candidate.id,
                chunkIndex: candidate.chunk.chunkIndex,
                content: candidate.content,
                fileId,
                fileName: file.name,
                ...(pageNumber !== undefined && { pageNumber }),
                ...(pageTo !== undefined && { pageTo }),
                score,
                ...(sectionHeading && { sectionHeading }),
            });
        }

        return results;
    });

export const getVaultFile = internalQuery.input({ vaultFileId: v.id("files") }).query(async ({ args: { vaultFileId }, ctx }) => {
    const vaultFile = await ctx.db.get("files", vaultFileId);

    if (!vaultFile) {
        return undefined;
    }

    return {
        _id: vaultFile._id,
        key: vaultFile.key,
        name: vaultFile.name,
    };
});

// ============================================================================
// Internal Mutations
// ============================================================================

/**
 * ROW WRITE RULES: `knowledgeFiles`
 *
 * WHO MAY WRITE is decided by `ingestJobId`, set at insert, replaced only by Try again (from `failed`), never cleared. A row born without it
 * (every upload the parser reads, every vault, import and URL row) has the one column `none`: it is written as it was before document jobs
 * existed, and no guard reads anything else of it. A job row is read through `knowledgeJobState` (`job-state.ts`, status first).
 *
 * | Writer                                          | none    | born       | clearing             | reading              | indexing                  | indexed | failed  | deleting | gone    |
 * | ----------------------------------------------- | ------- | ---------- | -------------------- | -------------------- | ------------------------- | ------- | ------- | -------- | ------- |
 * | claimFileIngest                                 | applies | refused    | refused              | refused              | refused                   | refused | refused | refused  | refused |
 * | updateFileStatus, clearFileChunks, saveChunks   | applies | refused    | refused              | refused              | refused                   | refused | refused | refused  | (1)     |
 * | reaper (30 min on `updatedAt`)                  | applies | applies    | applies              | applies              | applies                   | skip    | skip    | skip     | -       |
 * | job start                                       | never   | applies    | skip                 | applies (redelivery) | skip                      | skip    | skip    | skip     | skip    |
 * | job progress, `failed`                          | orphan  | orphan     | orphan               | applies (2)          | dropped (3)               | orphan  | orphan  | orphan   | orphan  |
 * | job `done`                                      | orphan  | orphan     | orphan               | -> indexing (2)      | dropped (3)               | orphan  | orphan  | orphan   | orphan  |
 * | batch claim, batch commit                       | -       | dropped    | dropped              | dropped              | applies (4)               | dropped | dropped | dropped  | dropped |
 * | finish                                          | -       | dropped    | dropped              | dropped              | applies (5)               | dropped | dropped | dropped  | dropped |
 * | clear step                                      | -       | dropped    | applies (2)          | dropped              | dropped                   | dropped | dropped | dropped  | dropped |
 * | Stop (the owner)                                | refused | refused    | refused              | -> failed, stopped   | -> failed, stopped        | refused | refused | refused  | refused |
 * | Try again (the owner)                           | refused | refused    | refused              | refused              | refused                   | refused | (6)     | refused  | refused |
 * | check                                           | -       | reschedules| resumes, reschedules | settles, reschedules | resumes, reschedules      | stops   | purges  | stops    | stops   |
 * | removeFile                                      | applies | mark `deleting`, drain, stop and purge (every state)                                      |          | refused |
 * | collection delete mark, move                    | applies | applies; stop and purge at the drain's end                                                | applies  | -       |
 * | erasure                                         | applies | applies, and stop and purge                                                               |          | -       |
 *
 * (1) a gone row takes nothing from `updateFileStatus` and `saveChunks`; `clearFileChunks` still deletes the chunks it left.
 * (2) only with the row's job id: any other id is an orphan's (or dropped, for a clear step).
 * (3) the job's own message, late or delivered twice. It is not an orphan's: an orphan's `done` deletes the slices being indexed.
 * (4) only with the row's job id and the cursor the message names.
 * (5) only with the row's job id and the cursor past the last slice.
 * (6) a new job id, `clearing`: every writer that holds the old id then reads `other`, and its check stops.
 *
 * The check of a `failed` file deletes what its job wrote, once, and stops: the reaper sets only the status.
 * An orphan's `done` or `failed` deletes what its job wrote; its progress tells the Worker to stop it. The refusals of the parser writers
 * on a job row are defence: nothing schedules `ingestFile` for one. The job writers are in `extraction-jobs.ts`.
 */
export const updateFileStatus = internalMutation
    .input({
        chunkCount: v.optional(v.number()),
        error: v.optional(v.string()),
        fileId: v.id("knowledgeFiles"),
        ingestDigest: v.optional(v.string()),
        // A URL source learns its title and size only once fetched.
        name: v.optional(v.string()),
        size: v.optional(v.number()),
        status: v.string(),
        summary: v.optional(v.string()),
    })
    // `false` = not applied: the file is gone or being removed, and an ingest
    // still running for it must not bring it back to life.
    .output(v.boolean())
    .mutation(async ({ args: { chunkCount, error, fileId, ingestDigest, name, size, status, summary }, ctx }) => {
        const file = await ctx.db.knowledgeFiles.findFirst({ where: { _id: fileId } });

        if (!file || file.status === DELETING_STATUS || file.ingestJobId !== undefined) {
            return false;
        }

        const patch: Partial<Doc<"knowledgeFiles">> = {
            status,
            updatedAt: ctx.now,
        };

        if (chunkCount !== undefined) patch.chunkCount = chunkCount;

        if (summary !== undefined) patch.summary = summary;

        if (ingestDigest !== undefined) patch.ingestDigest = ingestDigest;

        if (error !== undefined) patch.error = error;

        if (name !== undefined) patch.name = name;

        if (size !== undefined) patch.size = size;

        await ctx.db.patch("knowledgeFiles", fileId, withoutUndefined(patch));

        return true;
    });

/** A chunk's `metadata`, with only the fields it has: no undefined members, and `undefined` when it has none. */
export const chunkMetadata = ({ pageNumber, sectionHeading }: { pageNumber?: number; sectionHeading?: string }) => {
    const metadata = {
        ...(sectionHeading && { sectionHeading }),
        ...(pageNumber !== undefined && { pageNumber }),
    };

    return Object.keys(metadata).length > 0 ? metadata : undefined;
};

/**
 * Claims a file for an ingest run. `false` when the file is gone or being removed, or another run holds it: a file still
 * `processing` belongs to that run until it has been stuck as long as housekeeping waits before giving up on it. A redelivered
 * or repeated run therefore never writes chunks beside the first one's.
 */
export const claimFileIngest = internalMutation
    .input({ fileId: v.id("knowledgeFiles") })
    .output(v.boolean())
    .mutation(async ({ args: { fileId }, ctx }) => {
        const file = await ctx.db.knowledgeFiles.findFirst({ where: { _id: fileId } });

        if (!file || file.status === DELETING_STATUS || (file.status === "processing" && !isStuckIngest({ ...file, status: "pending" }, ctx.now))) {
            return false;
        }

        // A document job's file: the job's writers own it.
        if (file.ingestJobId !== undefined) {
            return false;
        }

        await ctx.db.patch("knowledgeFiles", fileId, { status: "processing", updatedAt: ctx.now });

        return true;
    });

/** How many of the file's chunks are stored, up to `limit`: what an unchanged file's skip checks its `chunkCount` against. */
export const countFileChunks = internalQuery
    .input({ fileId: v.id("knowledgeFiles"), limit: v.number() })
    .output(v.number())
    .query(async ({ args: { fileId, limit }, ctx }) => {
        const chunks = await ctx.db
            .query("knowledgeChunks")
            .withIndex("by_fileId_chunkIndex", (q) => q.eq("fileId", fileId))
            .take(limit);

        return chunks.length;
    });

/** Chunks one {@link clearFileChunks} call deletes. */
const CLEAR_BATCH = 100;

/**
 * Deletes a batch of the file's chunks and schedules their vectors' deletion; `done: false` while more remain. The first call
 * also voids the file's digest and chunk count, so a re-ingest that fails after this never passes for an indexed file.
 */
export const clearFileChunks = internalMutation
    .input({ fileId: v.id("knowledgeFiles") })
    .output(v.object({ done: v.boolean() }))
    .mutation(async ({ args: { fileId }, ctx }) => {
        const file = await ctx.db.knowledgeFiles.findFirst({ where: { _id: fileId } });

        // A document job's passages are the job's: a parser run that somehow reached the row clears nothing.
        if (file?.ingestJobId !== undefined) {
            return { done: true };
        }

        if (file && (file.ingestDigest || file.chunkCount)) {
            await ctx.db.patch("knowledgeFiles", fileId, { chunkCount: 0, ingestDigest: "" });
        }

        const { done } = await deleteKnowledgeFileChunks(ctx, fileId, CLEAR_BATCH);

        return { done };
    });

export const saveChunks = internalMutation
    .input({
        chunks: v.array(
            v.object({
                chunkIndex: v.number(),
                content: v.string(),
                embeddingId: v.optional(v.string()),
                pageNumber: v.optional(v.number()),
                pageTo: v.optional(v.number()),
                // A literal bound (the value of `MAX_LENGTH.short`): with an imported one codegen drops this procedure's compiled argument validator.
                sectionHeading: v.optional(v.string().max(500)),
                tokenCount: v.optional(v.number()),
            }),
        ),
        fileId: v.id("knowledgeFiles"),
        userId: v.string(),
    })
    // `false` = nothing saved: the file was removed while it was being
    // ingested. The caller then deletes the vectors it already wrote.
    .output(v.boolean())
    .mutation(async ({ args: { chunks, fileId, userId }, ctx }) => {
        const file = await ctx.db.knowledgeFiles.findFirst({ where: { _id: fileId } });

        if (!file || file.status === DELETING_STATUS || file.ingestJobId !== undefined) {
            return false;
        }

        const insertions = chunks.map((chunk) =>
            ctx.db.insert("knowledgeChunks", {
                chunkIndex: chunk.chunkIndex,
                content: chunk.content,
                embeddingId: chunk.embeddingId,
                fileId,
                metadata: chunkMetadata(chunk),
                pageTo: chunk.pageTo,
                tokenCount: chunk.tokenCount,
                userId,
            }),
        );

        await Promise.all(insertions);

        return true;
    });

/**
 * Records the passages a reply was grounded in on its first row, as `source`
 * documents ahead of any it already carries (`citations.ts`) — the chat
 * renderer turns them into the citation chips behind the reply's `[n]`.
 */
export const recordKnowledgeSources = internalMutation
    .input({ messageId: v.id("messages"), sources: v.array(vSource) })
    .output(v.null())
    .mutation(async ({ args: { messageId, sources }, ctx }) => {
        const message = await ctx.db.get("messages", messageId);

        if (!message) {
            return null;
        }

        await patchMessage(ctx.db, messageId, {
            sources: mergeKnowledgeSources(message.sources as { id: string }[] | undefined, sources as KnowledgeSource[]),
        });

        return null;
    });

// ============================================================================
// Public cRPC Functions (for frontend)
// ============================================================================

/**
 * List all knowledge files for the current user — not those being removed
 * in the background (`DELETING_STATUS`).
 */
export const listFiles = authQuery.output(v.array(v.object(listedKnowledgeFileFields))).query(async ({ ctx }) => {
    const files = await ctx.db
        .query("knowledgeFiles")
        .withIndex("by_userId_status", (q) => q.eq("userId", ctx.user.userId))
        .collect();

    return files.filter((file) => file.status !== DELETING_STATUS).map((file) => withoutJobFields(file));
});

/**
 * Add a file to the knowledge base and trigger ingestion.
 */
export const addFile = authMutation
    // Each add schedules an ingestion (fetch, parse, embed), and the public API
    // reaches it too. Its own budget, sized above the vault upload limit that
    // already gates the upload each add follows.
    .use(rateLimit("knowledge/add"))
    .input({
        collectionId: v.optional(v.id("knowledgeCollections")),
        mimeType: v.string().max(MAX_LENGTH.short),
        name: v.string().max(MAX_LENGTH.short),
        /** Where the file sat in an uploaded folder (`webkitRelativePath`). */
        relativePath: v.optional(v.string().max(MAX_LENGTH.key)),
        size: v.number(),
        vaultFileId: v.id("files"),
    })
    .mutation(async ({ args: input, ctx }) => {
        // The vault file must be the caller's own. Without this, anyone holding
        // another user's file id could ingest that file into their own knowledge
        // base and read it back through search.
        const vaultFile = await ctx.db.get("files", input.vaultFileId as Id<"files">);

        if (!vaultFile || vaultFile.userId !== ctx.user.userId) {
            throw new LunoraError("NOT_FOUND", "File not found");
        }

        await requireOwnCollectionId(ctx.db, input.collectionId, ctx.user.userId);
        // The vault row's size, not the client's claim.
        await assertKnowledgeQuota(ctx, ctx.user.userId, knowledgeTierOf(ctx.user), { bytes: Math.max(vaultFile.size, input.size, 0), files: 1 });

        // A file a sign-in not the owner's own added (an admin acting as them, a browser extension's grant, an API key, which names no
        // sign-in) is not their words: a run that reads a hit from it marks its chat (`retrieve.ts`).
        const othersAdded = await callerSessionNotOwn(ctx);
        const insertedId = await ctx.db.insert("knowledgeFiles", {
            ...(othersAdded && { addedByOthersAt: ctx.now }),
            collectionId: input.collectionId,
            createdAt: ctx.now,
            mimeType: input.mimeType,
            name: input.name,
            relativePath: normalizeRelativePath(input.relativePath),
            size: input.size,
            status: "pending",
            userId: ctx.user.userId,
            vaultFileId: input.vaultFileId as Id<"files">,
        });
        const knowledgeFileId = insertedId;

        // Trigger ingestion pipeline
        await ctx.scheduler.runAfter(0, internal.knowledge.ingest.ingestFile, {
            knowledgeFileId,
            userId: ctx.user.userId,
        });

        ctx.log.event("knowledge.add_file", { collectionAttached: input.collectionId !== undefined, sizeBytes: input.size });

        return knowledgeFileId;
    });

/**
 * Remove a file from the knowledge base and delete its chunks + embeddings.
 */
export const removeFile = authMutation
    .use(rateLimit("knowledge/remove"))
    .input({
        fileId: v.id("knowledgeFiles"),
    })
    .mutation(async ({ args: input, ctx }) => {
        const fileId = input.fileId as Id<"knowledgeFiles">;
        const file = await ctx.db.get("knowledgeFiles", fileId);

        if (!file || file.userId !== ctx.user.userId) {
            throw new LunoraError("NOT_FOUND", "Knowledge file not found");
        }

        await removeKnowledgeFile(ctx, file, ctx.now);

        ctx.log.event("knowledge.remove_file", { removed: true });

        return { success: true };
    });

/**
 * Attach a knowledge file to a thread.
 *
 * Thread knowledge links belong to the thread's OWNER (`requireOwnedThread`):
 * `threadId` is an arg and there is no RLS, so without it anyone could attach
 * to or detach from any thread. Reading the list needs read access
 * (`getThreadKnowledge`).
 */
export const attachToThread = authMutation
    .use(rateLimit("knowledge/add"))
    .input({
        knowledgeFileId: v.id("knowledgeFiles"),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .mutation(async ({ args: input, ctx }) => {
        const threadId = input.threadId as Id<"threads">;
        const knowledgeFileId = input.knowledgeFileId as Id<"knowledgeFiles">;

        await requireOwnedThread(ctx, threadId, ctx.user.userId, input.unlockProof);

        // Verify ownership
        const file = await ctx.db.get("knowledgeFiles", knowledgeFileId);

        if (!file || file.userId !== ctx.user.userId) {
            throw new LunoraError("NOT_FOUND", "Knowledge file not found");
        }

        // Check if already attached
        const existing = await ctx.db
            .query("threadKnowledge")
            .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
            .collect();

        if (existing.some((l) => (l.knowledgeFileId as string) === (knowledgeFileId as string))) {
            return { alreadyAttached: true };
        }

        await ctx.db.insert("threadKnowledge", {
            addedAt: ctx.now,
            knowledgeFileId,
            threadId,
        });

        ctx.log.event("knowledge.attach_to_thread", { attached: true });

        return { success: true };
    });

/**
 * Detach a knowledge file from a thread.
 */
export const detachFromThread = authMutation
    .use(rateLimit("knowledge/remove"))
    .input({
        knowledgeFileId: v.id("knowledgeFiles"),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .mutation(async ({ args: input, ctx }) => {
        const threadId = input.threadId as Id<"threads">;
        const knowledgeFileId = input.knowledgeFileId as Id<"knowledgeFiles">;

        await requireOwnedThread(ctx, threadId, ctx.user.userId, input.unlockProof);

        const links = await ctx.db
            .query("threadKnowledge")
            .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
            .collect();

        const link = links.find((l) => (l.knowledgeFileId as string) === (knowledgeFileId as string));

        if (link) {
            await ctx.db.delete("threadKnowledge", link._id);
        }

        ctx.log.event("knowledge.detach_from_thread", { removed: Boolean(link) });

        return { success: true };
    });

/**
 * Get knowledge files attached to a thread. Anyone who may READ the thread (its
 * owner or a grantee) sees them; everyone else gets NOT_FOUND. Only files the
 * thread's OWNER owns are listed — the links are the owner's, so a stale link
 * to someone else's file never leaks it.
 */
export const getThreadKnowledge = authQuery
    .input({
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .query(async ({ args: input, ctx }) => {
        const threadId = input.threadId as Id<"threads">;

        const { thread, via } = await requireThreadPermission(ctx, threadId, ctx.user.userId, "read", input.unlockProof);

        // The library is the owner's (names, sources, storage keys), not part of the chat: an organization read is refused like a stranger's.
        if (via === "organization") {
            return throwThreadNotFound();
        }

        const links = await ctx.db
            .query("threadKnowledge")
            .withIndex("by_threadId", (q) => q.eq("threadId", threadId))
            .collect();

        // A thread member reads the owner's attached files (filtered to the
        // owner below), which row-level security only shows once admitted.
        admitKnowledgeFiles(
            ctx,
            links.map((link) => link.knowledgeFileId),
        );

        const files = await rowsByIds(
            links.map((link) => link.knowledgeFileId),
            async (batch) => await ctx.db.knowledgeFiles.findMany({ limit: batch.length, where: { _id: { in: batch } } }),
        );

        return links.flatMap((link) => {
            const file = files.get(link.knowledgeFileId);

            return file && file.userId === thread.userId ? [{ ...withoutJobFields(file), addedAt: link.addedAt }] : [];
        });
    });
