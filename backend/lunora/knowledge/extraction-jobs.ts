/**
 * Reading a knowledge file through the container-backed jobs Worker (`services/document-jobs`) and indexing what it read in batches.
 *
 * A file is a job's from its insert (`documents.ts#insertJobDocument`) and never takes the parser's path. {@link startKnowledgeJob} hands it
 * to the Worker, which answers on the `document-extractions` queue; `queues.ts` sends a `knowledge:` message to
 * {@link consumeKnowledgeExtractionMessage} on the uploader's shard. On `done` the row moves to `indexing`, and one queued step at a time
 * ({@link indexKnowledgeBatch}) reads one slice from R2, cuts it, embeds the next passages and writes vectors, passages, the cursor and the
 * next step in ONE transaction, so a redelivered step finds the cursor moved and writes nothing. {@link finishKnowledgeIndex} marks the file
 * indexed. {@link checkKnowledgeJob} runs beside the job: it asks the Worker when nothing was heard, and restarts a step chain that stopped.
 * A file that stops moving is failed by the same reaper as any other (`housekeeping.ts`). Its owner may stop a running read
 * ({@link stopKnowledgeFile}) and try a failed one again ({@link retryKnowledgeFile}), under a new job id: the old job's messages, steps and
 * check then find a row that names another job, and write nothing.
 *
 * Who may write the row, state by state, is the table "ROW WRITE RULES" above `updateFileStatus` in `knowledge/functions.ts`.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { type ActionCtx, internalAction, internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import { jobManifestKey, jobOutputPrefix, MAX_MANIFEST_BYTES, MAX_SLICE_BYTES, permanentFailureOf, readJson, slicesOf } from "../agent/extraction-assemble";
import { insertVector } from "../agent/vector";
import { validateVectorDimension, type VectorDimension } from "../agent/vector/tables";
import { OrganizationPolicyUnreadableError } from "../chat/lib/embedding-policy";
import { DOCUMENT_JOBS_SECRET } from "../env";
import { claimFence, claimOnce } from "../lib/claim-once";
import { authMutation, rateLimit } from "../lib/crpc";
import { deleteObjectsExcept } from "../lib/delete-objects-except";
import { DocumentJobError } from "../lib/document-job-error";
import { isSafeJobPath } from "../lib/document-job-id";
import { createDocumentJobsClient, isSubmittableDocument, newDocumentJobId } from "../lib/document-jobs-client";
import { extractionMessageFor, jobReasonOf } from "../lib/extraction-reason";
import { enqueueJob, enqueueJobAfterCommit } from "../lib/job-queue";
import { NoAllowedUtilityModelError } from "../lib/no-allowed-utility-model-error";
import { patchRow } from "../lib/patch";
import { isServiceBound, serviceFetch, type ServicesContext } from "../lib/services";
import { CHUNK_TARGET_TOKENS, type ChunkOptions, chunkText, estimateTokens, type TextChunk } from "./chunking";
import { deleteKnowledgeFileChunks } from "./file-removal";
import { knowledgeFileSpace } from "./file-space";
import { chunkMetadata } from "./functions";
import { chunkingFor, documentTextFrom, embedChunks, EMBEDDING_MODEL_NAME, INGEST_PARSER_VERSION, type ParsedDocument, summarizeDocument } from "./ingest";
import { type KnowledgeJobState, knowledgeJobState } from "./job-state";

/** Passages a file read by a job may yield. The parser path keeps `MAX_CHUNKS_PER_DOCUMENT`. */
export const MAX_CHUNKS_PER_JOB_DOCUMENT = 20_000;

/** Passages one step embeds and writes: about 6 MB of rows, under a shard transaction's 32 MiB. */
export const PASSAGES_PER_BATCH = 128;

/** Queue deliveries of the start before a Worker that cannot be reached fails the file (`queues.ts`: `maxRetries` 2). */
const JOB_SUBMIT_ATTEMPTS = 3;

/** The first check of a job, and the gap between checks. */
const CHECK_FIRST_MS = 3 * 60 * 1000;
const CHECK_INTERVAL_MS = 3 * 60 * 1000;

/** A job read this long without a message is asked about. */
export const CHECK_QUIET_MS = 5 * 60 * 1000;
/** No step committed for this long: its lease has lapsed, and the step at the cursor is queued again. */
export const STEP_LEASE_MS = 10 * 60 * 1000;

/** Passages one clear step deletes. */
const CLEAR_PER_STEP = 500;

const STEP_SCOPE = "knowledge-index-step";
const ORPHAN_SCOPE = "knowledge-job-orphan";
const FAILED_PURGE_SCOPE = "knowledge-job-failed-purge";
const FAILED_PURGE_TTL_MS = 24 * 60 * 60 * 1000;
/** A message for an orphan job tells the Worker to stop it at most this often per job. */
const ORPHAN_CANCEL_TTL_MS = 10 * 60 * 1000;

export const READER_UNAVAILABLE_MESSAGE = "The document reader is not available. Remove the file and add it again.";
export const READER_CHANGED_MESSAGE = "The reader changed while this file was indexed. Remove the file and add it again.";
export const TOO_MANY_PASSAGES_MESSAGE = `This document yields more than ${String(MAX_CHUNKS_PER_JOB_DOCUMENT)} passages. Split it into smaller files.`;
const NO_TEXT_MESSAGE = "No text content could be extracted from the file";

export const STOPPED_MESSAGE = "Stopped.";
export const NOT_BEING_READ_MESSAGE = "This file is not being read.";
export const NOT_A_JOB_FILE_MESSAGE = "Only a file read by the document reader can be tried again. Remove it and add it again.";
export const NOT_FAILED_MESSAGE = "Only a file that failed or was stopped can be tried again.";

/** What a job's failure code (or an unusable output) says on the row. The Worker's own wording never reaches it. */
const failureMessageFor = (reason: unknown): string => {
    const known = jobReasonOf(reason);

    return known === "unavailable" ? READER_UNAVAILABLE_MESSAGE : extractionMessageFor(known, true);
};

const canCallWorker = (ctx: ServicesContext): boolean => DOCUMENT_JOBS_SECRET !== "" && isServiceBound(ctx, "documentJobs");

const jobsClient = (ctx: ServicesContext) => createDocumentJobsClient(serviceFetch(ctx, "documentJobs"), DOCUMENT_JOBS_SECRET);

const rowOf = async (ctx: Pick<MutationCtx, "db">, fileId: Id<"knowledgeFiles">): Promise<Doc<"knowledgeFiles"> | null> =>
    await ctx.db.knowledgeFiles.findFirst({ where: { _id: fileId } });

/**
 * Has the job of a failed file stopped and its output deleted, once, however many of its writers ask. `false`: already asked, or no job.
 */
const purgeFailedOutput = async (ctx: Pick<MutationCtx, "db" | "scheduler">, file: Doc<"knowledgeFiles">): Promise<boolean> => {
    const { ingestFileRef: fileRef, ingestJobId: jobId } = file;

    if (fileRef === undefined || jobId === undefined || !(await claimOnce(ctx, FAILED_PURGE_SCOPE, `${fileRef}:${jobId}`, FAILED_PURGE_TTL_MS))) {
        return false;
    }

    await ctx.scheduler.runAfter(0, internal.knowledge.extraction_jobs.stopKnowledgeJob, { fileRef, jobId, purge: "job" });

    return true;
};

/** Fails a job's file and has its job stopped and its output deleted. The caller has read the row in the state it may fail. */
const failRow = async (
    ctx: Pick<MutationCtx, "db" | "now" | "scheduler">,
    file: Doc<"knowledgeFiles">,
    error: string,
    progress?: Doc<"knowledgeFiles">["ingestProgress"],
): Promise<void> => {
    await ctx.db.patch("knowledgeFiles", file._id, { error, status: "failed", updatedAt: ctx.now, ...(progress && { ingestProgress: progress }) });
    await purgeFailedOutput(ctx, file);
};

/** Queues the step at a cursor, once the writing mutation has committed: the next batch, or the finish past the last slice. */
const enqueueStep = async (
    ctx: Pick<MutationCtx, "scheduler">,
    { fileId, jobId, userId }: { fileId: Id<"knowledgeFiles">; jobId: string; userId: string },
    cursor: { chunkInSlice: number; slice: number; sliceCount: number },
): Promise<void> => {
    const { chunkInSlice, slice, sliceCount } = cursor;

    if (slice >= sliceCount) {
        await enqueueJobAfterCommit(ctx, internal.knowledge.extraction_jobs.finishKnowledgeIndex, { fileId, jobId, slice }, { shardKey: userId });

        return;
    }

    await enqueueJobAfterCommit(ctx, internal.knowledge.extraction_jobs.indexKnowledgeBatch, { chunkInSlice, fileId, jobId, slice }, { shardKey: userId });
};

// ============================================================================
// Start
// ============================================================================

/**
 * Moves a new job's file to `reading`, pins what its pages are cut with, and schedules the first check of a new file. A file cleared for a
 * Try again has its check already: the one scheduled when the clearing began, known by the progress the row still carries. A redelivery
 * (already `reading`) applies again, counting the deliveries. `null`: the file is not waiting for its job.
 */
export const claimKnowledgeJobStart = internalMutation
    .input({ fileId: v.id("knowledgeFiles") })
    .output(v.union(v.null(), v.object({ attempt: v.number(), fileRef: v.string(), jobId: v.string(), key: v.string(), mime: v.string() })))
    .mutation(async ({ args, ctx }) => {
        const file = await rowOf(ctx, args.fileId);

        if (file?.ingestJobId === undefined || file.ingestFileRef === undefined || file.storageKey === undefined) {
            return null;
        }

        const state = knowledgeJobState(file, file.ingestJobId);

        if (state !== "born" && state !== "reading") {
            return null;
        }

        // One chain of checks a job.
        if (state === "born" && file.ingestProgress === undefined) {
            await ctx.scheduler.runAfter(CHECK_FIRST_MS, internal.knowledge.extraction_jobs.checkKnowledgeJob, {
                fileId: args.fileId,
                jobId: file.ingestJobId,
            });
        }

        const progress = state === "born" ? undefined : file.ingestProgress;
        const attempt = (progress?.submits ?? 0) + 1;

        await ctx.db.patch("knowledgeFiles", file._id, {
            ingestPinned:
                state === "reading" && file.ingestPinned
                    ? file.ingestPinned
                    : { ...chunkingFor(file.name, file.mimeType), parserVersion: INGEST_PARSER_VERSION },
            ingestProgress: {
                chunksDone: 0,
                pagesDone: progress?.pagesDone ?? 0,
                pagesTotal: progress?.pagesTotal ?? 0,
                phase: "reading",
                submits: attempt,
            },
            status: "processing",
            updatedAt: ctx.now,
        });

        return { attempt, fileRef: file.ingestFileRef, jobId: file.ingestJobId, key: file.storageKey, mime: file.mimeType };
    });

/** Fails a file whose job is being read or indexed. */
export const failKnowledgeJob = internalMutation
    .input({ error: v.string(), fileId: v.id("knowledgeFiles"), jobId: v.string() })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const file = await rowOf(ctx, args.fileId);
        const state = knowledgeJobState(file, args.jobId);

        if (!file || (state !== "reading" && state !== "indexing")) {
            return false;
        }

        await failRow(ctx, file, args.error);

        return true;
    });

/** The states the check and the start are told of; any other answers `null`. */
const ANSWERED = ["born", "clearing", "failed", "indexing", "reading"] as const;

const isAnswered = (state: KnowledgeJobState): state is (typeof ANSWERED)[number] => (ANSWERED as ReadonlyArray<KnowledgeJobState>).includes(state);

/**
 * What the check and the start need of a file that waits for `jobId` or has failed on it, or `null` once it is indexed, removed or another
 * job's.
 */
export const knowledgeJobLiveness = internalQuery
    .input({ fileId: v.id("knowledgeFiles"), jobId: v.string() })
    .output(
        v.union(
            v.null(),
            v.object({
                cursor: v.optional(v.object({ chunkInSlice: v.number(), slice: v.number(), sliceCount: v.number() })),
                fileRef: v.string(),
                state: v.union(v.literal("born"), v.literal("clearing"), v.literal("failed"), v.literal("indexing"), v.literal("reading")),
                updatedAt: v.number(),
                userId: v.string(),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const file = await ctx.db.knowledgeFiles.findFirst({ where: { _id: args.fileId } });
        const state = knowledgeJobState(file, args.jobId);

        if (!file || file.ingestFileRef === undefined || !isAnswered(state)) {
            return null;
        }

        const cursor = file.ingestCursor;

        return {
            ...(cursor && { cursor: { chunkInSlice: cursor.chunkInSlice, slice: cursor.slice, sliceCount: cursor.sliceCount } }),
            fileRef: file.ingestFileRef,
            state,
            updatedAt: file.updatedAt ?? file.createdAt,
            userId: file.userId,
        };
    });

/**
 * Hands a file to the jobs Worker. A Worker that does not answer is tried again by the queue, and after the last delivery the file fails;
 * one that refuses fails it at once. There is no fallback to the parser: a job's file never takes that path.
 */
export const startKnowledgeJob = internalAction
    .input({ fileId: v.id("knowledgeFiles") })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const claimed = await ctx.runMutation(internal.knowledge.extraction_jobs.claimKnowledgeJobStart, args);

        if (claimed === null) {
            return null;
        }

        const { attempt, fileRef, jobId, key, mime } = claimed;
        const usable = canCallWorker(ctx) && isSubmittableDocument({ fileId: fileRef, key, mime });
        const answer = usable ? await jobsClient(ctx).submit({ fileId: fileRef, format: "markdown", jobId, key, mime, ocr: false }) : undefined;

        if (answer?.ok) {
            // Removed or failed while the call was in flight: a stop sent then found no job to stop, so it is asked again here, whether or not
            // the failing write already claimed the purge.
            const live = await ctx.runQuery(internal.knowledge.extraction_jobs.knowledgeJobLiveness, { fileId: args.fileId, jobId });

            if (live === null || live.state === "failed") {
                await ctx.scheduler.runAfter(0, internal.knowledge.extraction_jobs.stopKnowledgeJob, { fileRef, jobId, purge: "job" });
            }

            return null;
        }

        if (answer?.kind === "unavailable" && attempt < JOB_SUBMIT_ATTEMPTS) {
            throw new LunoraError("INTERNAL", `The document-jobs Worker did not take file ${fileRef}; the queue tries again`);
        }

        await ctx.runMutation(internal.knowledge.extraction_jobs.failKnowledgeJob, { error: READER_UNAVAILABLE_MESSAGE, fileId: args.fileId, jobId });

        return null;
    });

// ============================================================================
// The Worker's messages
// ============================================================================

const vMessage = {
    fileId: v.id("knowledgeFiles"),
    fileRef: v.string(),
    jobId: v.string(),
    pagesDone: v.number(),
    pagesTotal: v.number(),
    reason: v.optional(v.string()),
    type: v.union(v.literal("done"), v.literal("failed"), v.literal("progress")),
};

/**
 * Applies one message of the Worker in one mutation. `done` asks the caller to move the file to indexing. A message of the file's own job
 * while it is being indexed is dropped: its output is what the batches read. Any other message for a file not being read by that job is an
 * `orphan`'s, and `cancel` says the Worker is to be told to stop it. `heartbeat`: the check's own progress, which refreshes the file's sign
 * of life even when no page was added.
 */
export const applyKnowledgeMessage = internalMutation
    .input({ ...vMessage, heartbeat: v.optional(v.boolean()) })
    .output(
        v.object({
            cancel: v.optional(v.boolean()),
            outcome: v.union(v.literal("applied"), v.literal("done"), v.literal("dropped"), v.literal("orphan")),
        }),
    )
    .mutation(async ({ args, ctx }) => {
        const file = await rowOf(ctx, args.fileId);
        const state = file && file.ingestFileRef !== args.fileRef ? "other" : knowledgeJobState(file, args.jobId);

        if (state === "indexing") {
            return { outcome: "dropped" as const };
        }

        if (!file || state !== "reading") {
            const cancel = args.type === "progress" && (await claimOnce(ctx, ORPHAN_SCOPE, `${args.fileRef}:${args.jobId}`, ORPHAN_CANCEL_TTL_MS));

            return { cancel, outcome: "orphan" as const };
        }

        if (args.type === "done") {
            return { outcome: "done" as const };
        }

        if (args.type === "failed") {
            await failRow(ctx, file, failureMessageFor(args.reason));

            return { outcome: "applied" as const };
        }

        const progress = file.ingestProgress ?? { chunksDone: 0, pagesDone: 0, pagesTotal: 0, phase: "reading" as const };
        const moves = args.pagesDone > progress.pagesDone || (progress.pagesTotal === 0 && args.pagesTotal > 0);

        if (!args.heartbeat && !moves) {
            return { outcome: "dropped" as const };
        }

        await ctx.db.patch("knowledgeFiles", file._id, {
            ingestProgress: {
                ...progress,
                pagesDone: Math.max(args.pagesDone, progress.pagesDone),
                pagesTotal: Math.max(args.pagesTotal, progress.pagesTotal),
            },
            updatedAt: ctx.now,
        });

        return { outcome: "applied" as const };
    });

// ============================================================================
// Reading what the job wrote
// ============================================================================

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const readManifest = async (ctx: Pick<ActionCtx, "storage">, fileRef: string, jobId: string) => {
    const manifest = await readJson(ctx.storage, jobManifestKey(fileRef, jobId), MAX_MANIFEST_BYTES);

    return { slices: slicesOf(manifest, fileRef, jobId), totalChars: typeof manifest.totalChars === "number" ? manifest.totalChars : 0 };
};

/** One slice as the parser path's text helper reads an answer. */
const readSlice = async (ctx: Pick<ActionCtx, "storage">, fileRef: string, jobId: string, index: number): Promise<ParsedDocument> => {
    const { slices } = await readManifest(ctx, fileRef, jobId);
    const ref = slices[index];

    if (!ref) {
        throw new DocumentJobError("failed", `The manifest has no slice ${String(index)}`);
    }

    const slice = await readJson(ctx.storage, ref.key, MAX_SLICE_BYTES);
    const pages = Array.isArray(slice.pages)
        ? (slice.pages as unknown[]).flatMap((page) =>
              isRecord(page) && typeof page.content === "string" && typeof page.pageNumber === "number"
                  ? [{ content: page.content, pageNumber: page.pageNumber }]
                  : [],
          )
        : undefined;
    // A table with no Markdown still counts: it has its number in the document.
    const tables = (Array.isArray(slice.tables) ? (slice.tables as unknown[]) : []).map((table) => {
        return {
            markdown: isRecord(table) && typeof table.markdown === "string" ? table.markdown : "",
            pageNumber: isRecord(table) && typeof table.pageNumber === "number" ? table.pageNumber : 1,
        };
    });

    return { content: typeof slice.content === "string" ? slice.content : "", pages, tables };
};

/** The passages of a slice before its first heading belong under the heading the slice before ended in. */
const withCarriedHeading = (chunks: TextChunk[], heading: string | undefined): TextChunk[] => {
    if (heading === undefined) {
        return chunks;
    }

    const first = chunks.findIndex((chunk) => chunk.sectionHeading !== undefined);

    return chunks.map((chunk, index) => (first === -1 || index < first ? { ...chunk, sectionHeading: heading } : chunk));
};

/**
 * The heading the next slice carries: the last one in this slice's own content, else the one carried. `chunks` is what was cut of `text`;
 * only when tables were appended to it, under headings of their own, is the content cut again without them.
 */
const headingAfter = (
    data: ParsedDocument,
    mimeType: string,
    chunking: ChunkOptions,
    { carried, chunks, text }: { carried: string | undefined; chunks: ReadonlyArray<TextChunk>; text: string },
): string | undefined => {
    if (!chunking.headings) {
        return undefined;
    }

    const content = documentTextFrom({ ...data, tables: [] }, mimeType);
    const own = text === content ? chunks : chunkText(content, chunking);

    return own.at(-1)?.sectionHeading ?? carried;
};

/** Moves a file read by its job to `indexing`, at its first passage, and queues the first step. */
export const startKnowledgeIndexing = internalMutation
    .input({ fileId: v.id("knowledgeFiles"), jobId: v.string(), sliceCount: v.number() })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const file = await rowOf(ctx, args.fileId);

        if (!file || knowledgeJobState(file, args.jobId) !== "reading") {
            return false;
        }

        const cursor = { chunkCount: 0, chunkInSlice: 0, slice: 0, sliceCount: args.sliceCount, tablesBefore: 0 };

        await ctx.db.patch("knowledgeFiles", file._id, {
            ingestCursor: cursor,
            ingestProgress: {
                chunksDone: 0,
                pagesDone: file.ingestProgress?.pagesDone ?? 0,
                pagesTotal: file.ingestProgress?.pagesTotal ?? 0,
                phase: "indexing",
            },
            updatedAt: ctx.now,
        });
        await enqueueStep(ctx, { fileId: args.fileId, jobId: args.jobId, userId: file.userId }, cursor);

        return true;
    });

/** After a `done`: checks the manifest and the passage cap up front, from the text's length, then starts the batches. */
const beginIndexing = async (ctx: ActionCtx, { fileId, fileRef, jobId }: { fileId: Id<"knowledgeFiles">; fileRef: string; jobId: string }): Promise<void> => {
    const fail = async (error: string): Promise<void> => {
        await ctx.runMutation(internal.knowledge.extraction_jobs.failKnowledgeJob, { error, fileId, jobId });
    };
    let manifest: Awaited<ReturnType<typeof readManifest>>;

    try {
        manifest = await readManifest(ctx, fileRef, jobId);
    } catch (error) {
        const reason = permanentFailureOf(error);

        if (reason === undefined) {
            throw error;
        }

        console.error(`[knowledge/extraction-jobs] job ${jobId} has no usable output (${reason}):`, error);
        await fail(failureMessageFor(reason));

        return;
    }

    // A passage holds at most its target's characters (about four a token), so a longer text cannot fit the cap.
    if (manifest.totalChars > MAX_CHUNKS_PER_JOB_DOCUMENT * CHUNK_TARGET_TOKENS * 4) {
        await fail(TOO_MANY_PASSAGES_MESSAGE);

        return;
    }

    await ctx.runMutation(internal.knowledge.extraction_jobs.startKnowledgeIndexing, { fileId, jobId, sliceCount: manifest.slices.length });
};

/** One queue message of the Worker (`queues.ts` checks its shape and routes it to the uploader's shard). A throw delivers it again. */
export const consumeKnowledgeExtractionMessage = internalAction
    .input(vMessage)
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const { cancel, outcome } = await ctx.runMutation(internal.knowledge.extraction_jobs.applyKnowledgeMessage, args);

        if (outcome === "done") {
            await beginIndexing(ctx, args);
        }

        if (outcome === "orphan" && isSafeJobPath(args.fileRef, args.jobId)) {
            // A `done` or `failed` is the job's last word, so what it wrote goes now; a progress means it still runs.
            if (args.type !== "progress") {
                await deleteObjectsExcept(ctx.storage, jobOutputPrefix(args.fileRef, args.jobId), null);
            }

            if (cancel === true) {
                await ctx.scheduler.runAfter(0, internal.knowledge.extraction_jobs.stopKnowledgeJob, {
                    fileRef: args.fileRef,
                    jobId: args.jobId,
                    purge: "job",
                });
            }
        }

        return null;
    });

// ============================================================================
// Batches
// ============================================================================

const vStepArgs = { fileId: v.id("knowledgeFiles"), jobId: v.string(), slice: v.number() };

/**
 * Takes the lease on the step at one cursor, before any paid work. `null`: the file is not being indexed by this job, its cursor is not
 * there (a redelivery of a step already committed), or another delivery holds the lease.
 */
export const claimKnowledgeStep = internalMutation
    .input({ ...vStepArgs, chunkInSlice: v.number() })
    .output(v.union(v.null(), v.object({ claimedAt: v.number(), key: v.string() })))
    .mutation(async ({ args, ctx }) => {
        const file = await rowOf(ctx, args.fileId);
        const cursor = file?.ingestCursor;

        if (
            !file?.ingestFileRef ||
            knowledgeJobState(file, args.jobId) !== "indexing" ||
            cursor?.slice !== args.slice ||
            cursor.chunkInSlice !== args.chunkInSlice
        ) {
            return null;
        }

        const key = `${file.ingestFileRef}:${args.jobId}:${String(args.slice)}:${String(args.chunkInSlice)}`;
        const claimedAt = await claimFence(ctx, STEP_SCOPE, key, { ttlMs: STEP_LEASE_MS });

        return claimedAt === null ? null : { claimedAt, key };
    });

/** Gives a step's lease back when it threw, so the queue's next delivery can take it. */
const releasingOnThrow = async (ctx: ActionCtx, claim: { claimedAt: number; key: string }, work: () => Promise<void>): Promise<void> => {
    try {
        await work();
    } catch (error) {
        await ctx.runMutation(internal.lib.claim_once.releaseKey, { ...claim, scope: STEP_SCOPE }).catch(() => undefined);

        throw error;
    }
};

/**
 * One batch: vectors, passages, the cursor, the progress and the next step in one transaction, applied only while the file is being indexed
 * by this job at the cursor the batch was cut from. `false` writes nothing, so a redelivery never duplicates a passage or a vector.
 */
export const commitKnowledgeBatch = internalMutation
    .input({
        chunks: v.array(
            v.object({
                content: v.string(),
                pageNumber: v.optional(v.number()),
                pageTo: v.optional(v.number()),
                // A literal bound (the value of `MAX_LENGTH.short`): see `saveChunks`.
                sectionHeading: v.optional(v.string().max(500)),
                vector: v.optional(v.array(v.number())),
            }),
        ),
        fileId: v.id("knowledgeFiles"),
        from: v.object({ chunkInSlice: v.number(), slice: v.number() }),
        jobId: v.string(),
        next: v.object({ chunkInSlice: v.number(), headingAtSliceStart: v.optional(v.string()), slice: v.number(), tablesBefore: v.number() }),
    })
    .output(v.boolean())
    .mutation(async ({ args: { chunks, fileId, from, jobId, next }, ctx }) => {
        const file = await rowOf(ctx, fileId);
        const cursor = file?.ingestCursor;

        if (!file || !cursor || knowledgeJobState(file, jobId) !== "indexing" || cursor.slice !== from.slice || cursor.chunkInSlice !== from.chunkInSlice) {
            return false;
        }

        for (const [offset, chunk] of chunks.entries()) {
            let embeddingId: string | undefined;

            if (chunk.vector && chunk.vector.length > 0) {
                validateVectorDimension(chunk.vector.length);
                embeddingId = (await insertVector(ctx, chunk.vector.length as VectorDimension, {
                    model: EMBEDDING_MODEL_NAME,
                    table: "knowledgeChunks",
                    userId: file.userId,
                    vector: chunk.vector,
                })) as string;
            }

            await ctx.db.insert("knowledgeChunks", {
                chunkIndex: cursor.chunkCount + offset,
                content: chunk.content,
                embeddingId,
                fileId,
                metadata: chunkMetadata(chunk),
                pageTo: chunk.pageTo,
                tokenCount: estimateTokens(chunk.content),
                userId: file.userId,
            });
        }

        const { headingAtSliceStart, ...position } = next;
        const advanced = {
            ...position,
            ...(headingAtSliceStart !== undefined && { headingAtSliceStart }),
            chunkCount: cursor.chunkCount + chunks.length,
            sliceCount: cursor.sliceCount,
        };

        await ctx.db.patch("knowledgeFiles", fileId, {
            ingestCursor: advanced,
            ingestProgress: {
                chunksDone: advanced.chunkCount,
                pagesDone: file.ingestProgress?.pagesDone ?? 0,
                pagesTotal: file.ingestProgress?.pagesTotal ?? 0,
                phase: "indexing",
            },
            updatedAt: ctx.now,
        });
        await enqueueStep(ctx, { fileId, jobId, userId: file.userId }, advanced);

        return true;
    });

/** Cuts, embeds and commits the passages of one slice from `chunkInSlice`. A failure that a retry cannot fix fails the file. */
const runBatch = async (ctx: ActionCtx, args: { chunkInSlice: number; fileId: Id<"knowledgeFiles">; jobId: string; slice: number }): Promise<void> => {
    const { chunkInSlice, fileId, jobId, slice } = args;
    const fail = async (error: string): Promise<void> => {
        await ctx.runMutation(internal.knowledge.extraction_jobs.failKnowledgeJob, { error, fileId, jobId });
    };
    const file = await ctx.runQuery(internal.knowledge.functions.getFile, { fileId });

    if (!file?.ingestCursor || !file.ingestPinned || file.ingestFileRef === undefined) {
        return;
    }

    const { chunkCount, headingAtSliceStart, tablesBefore } = file.ingestCursor;
    const { headings, pages, parserVersion } = file.ingestPinned;

    // Positions in a slice cut another way would silently shift.
    if (parserVersion !== INGEST_PARSER_VERSION) {
        await fail(READER_CHANGED_MESSAGE);

        return;
    }

    let data: ParsedDocument;

    try {
        data = await readSlice(ctx, file.ingestFileRef, jobId, slice);
    } catch (error) {
        const reason = permanentFailureOf(error);

        if (reason === undefined) {
            throw error;
        }

        console.error(`[knowledge/extraction-jobs] slice ${String(slice)} of job ${jobId} cannot be read (${reason}):`, error);
        await fail(failureMessageFor(reason));

        return;
    }

    const chunking = { headings, pages };
    const text = documentTextFrom(data, file.mimeType, tablesBefore);
    const chunks = withCarriedHeading(chunkText(text, chunking), headingAtSliceStart);

    if (chunkCount + chunks.length - chunkInSlice > MAX_CHUNKS_PER_JOB_DOCUMENT) {
        await fail(TOO_MANY_PASSAGES_MESSAGE);

        return;
    }

    const passages = chunks.slice(chunkInSlice, chunkInSlice + PASSAGES_PER_BATCH);
    let vectors: (number[] | null)[] = [];

    try {
        // The rules and the organization's policy are read for every batch: a list set while a long file is indexed holds from then on.
        if (passages.length > 0) {
            vectors = await embedChunks(ctx, { chunks: passages, space: await knowledgeFileSpace(ctx, file), userId: file.userId });
        }
    } catch (error) {
        // Rules or a policy that cannot be read fail the file with their own message, as an ingest does; anything else is tried again.
        if (!(error instanceof NoAllowedUtilityModelError || error instanceof OrganizationPolicyUnreadableError)) {
            throw error;
        }

        await fail(error.message);

        return;
    }

    const end = chunkInSlice + passages.length;
    let next: { chunkInSlice: number; headingAtSliceStart?: string; slice: number; tablesBefore: number };

    if (end < chunks.length) {
        next = { chunkInSlice: end, headingAtSliceStart, slice, tablesBefore };
    } else {
        next = {
            chunkInSlice: 0,
            headingAtSliceStart: headingAfter(data, file.mimeType, chunking, { carried: headingAtSliceStart, chunks, text }),
            slice: slice + 1,
            tablesBefore: tablesBefore + data.tables.length,
        };
    }

    await ctx.runMutation(internal.knowledge.extraction_jobs.commitKnowledgeBatch, {
        // Explicit `undefined`s: a `v.optional()` inside `v.array(v.object({…}))` renders as a required key in the generated reference.
        chunks: passages.map((chunk, index) => {
            return {
                content: chunk.content,
                pageNumber: chunk.pageNumber,
                pageTo: chunk.pageTo,
                sectionHeading: chunk.sectionHeading,
                vector: vectors[index] ?? undefined,
            };
        }),
        fileId,
        from: { chunkInSlice, slice },
        jobId,
        next,
    });
};

export const indexKnowledgeBatch = internalAction
    .input({ ...vStepArgs, chunkInSlice: v.number() })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const claim = await ctx.runMutation(internal.knowledge.extraction_jobs.claimKnowledgeStep, args);

        if (claim !== null) {
            await releasingOnThrow(ctx, claim, async () => await runBatch(ctx, args));
        }

        return null;
    });

// ============================================================================
// Finish
// ============================================================================

/** Marks a file indexed once its cursor is past the last slice, and deletes the job's slices. */
export const completeKnowledgeIndex = internalMutation
    .input({ fileId: v.id("knowledgeFiles"), jobId: v.string(), summary: v.optional(v.string()) })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const file = await rowOf(ctx, args.fileId);
        const cursor = file?.ingestCursor;

        if (!file || !cursor || knowledgeJobState(file, args.jobId) !== "indexing" || cursor.slice < cursor.sliceCount) {
            return false;
        }

        if (cursor.chunkCount === 0) {
            await failRow(ctx, file, NO_TEXT_MESSAGE);

            return true;
        }

        await ctx.db.patch("knowledgeFiles", file._id, {
            chunkCount: cursor.chunkCount,
            error: "",
            status: "indexed",
            ...(args.summary !== undefined && { summary: args.summary }),
            updatedAt: ctx.now,
        });

        if (file.ingestFileRef !== undefined) {
            await ctx.scheduler.runAfter(0, internal.knowledge.extraction_jobs.stopKnowledgeJob, {
                fileRef: file.ingestFileRef,
                jobId: args.jobId,
                purge: "job",
            });
        }

        return true;
    });

/** Summarises the first slice, as an ingest summarises its text, and marks the file indexed. */
export const finishKnowledgeIndex = internalAction
    .input(vStepArgs)
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const claim = await ctx.runMutation(internal.knowledge.extraction_jobs.claimKnowledgeStep, { ...args, chunkInSlice: 0 });

        if (claim === null) {
            return null;
        }

        await releasingOnThrow(ctx, claim, async () => {
            const file = await ctx.runQuery(internal.knowledge.functions.getFile, { fileId: args.fileId });
            let summary: string | undefined;

            if (file?.ingestFileRef !== undefined && (file.ingestCursor?.chunkCount ?? 0) > 0) {
                // A summary is optional, and so is reading the text for it.
                const data = await readSlice(ctx, file.ingestFileRef, args.jobId, 0).catch(() => undefined);

                // A collection that cannot be read leaves the file without a summary: no model is called without its organization's policy.
                const space = data && (await knowledgeFileSpace(ctx, file).catch(() => undefined));

                if (data && space) {
                    summary = await summarizeDocument(ctx, {
                        name: file.name,
                        space,
                        text: documentTextFrom(data, file.mimeType),
                        userId: file.userId,
                    });
                }
            }

            await ctx.runMutation(internal.knowledge.extraction_jobs.completeKnowledgeIndex, { fileId: args.fileId, jobId: args.jobId, summary });
        });

        return null;
    });

// ============================================================================
// Clearing, the check, stopping
// ============================================================================

/**
 * Deletes a step of a `clearing` file's passages, and with them their vectors, and queues the next; with none left the file goes back to
 * `born` and its start is queued.
 */
export const clearKnowledgeFile = internalMutation
    .input({ fileId: v.id("knowledgeFiles"), jobId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const file = await rowOf(ctx, args.fileId);

        if (!file || knowledgeJobState(file, args.jobId) !== "clearing") {
            return null;
        }

        const { done } = await deleteKnowledgeFileChunks(ctx, args.fileId, CLEAR_PER_STEP);

        await ctx.db.patch("knowledgeFiles", file._id, { chunkCount: 0, updatedAt: ctx.now, ...(done && { status: "pending" }) });
        await enqueueJobAfterCommit(
            ctx,
            done ? internal.knowledge.extraction_jobs.startKnowledgeJob : internal.knowledge.extraction_jobs.clearKnowledgeFile,
            done ? { fileId: args.fileId } : args,
            { shardKey: file.userId },
        );

        return null;
    });

export const scheduleKnowledgeCheck = internalMutation
    .input({ fileId: v.id("knowledgeFiles"), jobId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await ctx.scheduler.runAfter(CHECK_INTERVAL_MS, internal.knowledge.extraction_jobs.checkKnowledgeJob, args);

        return null;
    });

/**
 * {@link purgeFailedOutput} for a caller that finds the file failed. The reaper sets only the status, and a Worker that already said `done`
 * sends nothing more, so nothing else would delete the slices of a file reaped while it was indexed.
 */
export const purgeFailedKnowledgeJob = internalMutation
    .input({ fileId: v.id("knowledgeFiles"), jobId: v.string() })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const file = await rowOf(ctx, args.fileId);

        return file !== null && knowledgeJobState(file, args.jobId) === "failed" && (await purgeFailedOutput(ctx, file));
    });

/** What `knowledgeJobLiveness` answers for a file still waiting, or failed on its job. */
interface Liveness {
    cursor?: { chunkInSlice: number; slice: number; sliceCount: number };
    fileRef: string;
    state: (typeof ANSWERED)[number];
    userId: string;
}

/** Where the Worker says a quiet read stands, applied as the message the queue would have carried. */
const checkReading = async (ctx: ActionCtx, args: { fileId: Id<"knowledgeFiles">; jobId: string }, live: Liveness): Promise<void> => {
    const { fileId, jobId } = args;
    const answer = await jobsClient(ctx).status(jobId);

    if (!answer.ok) {
        if (answer.kind === "not_found") {
            await ctx.runMutation(internal.knowledge.extraction_jobs.failKnowledgeJob, { error: READER_UNAVAILABLE_MESSAGE, fileId, jobId });
        }

        return;
    }

    const { pagesDone, pagesTotal, reason, state } = answer.status;
    const message = { fileId, fileRef: live.fileRef, jobId, pagesDone, pagesTotal };

    if (state === "done") {
        // Starting the batches reads R2: a queue invocation of its own, not this scheduled check.
        await enqueueJob(internal.knowledge.extraction_jobs.consumeKnowledgeExtractionMessage, { ...message, type: "done" }, { shardKey: live.userId });

        return;
    }

    await ctx.runMutation(
        internal.knowledge.extraction_jobs.applyKnowledgeMessage,
        state === "failed" || state === "cancelled"
            ? { ...message, reason: reason ?? state, type: "failed" as const }
            : { ...message, heartbeat: true, type: "progress" as const },
    );
};

/** Queues the step a stopped chain was at: the clear, the batch at the cursor, or the finish. */
const resumeSteps = async ({ fileId, jobId }: { fileId: Id<"knowledgeFiles">; jobId: string }, { cursor, state, userId }: Liveness): Promise<void> => {
    const shard = { shardKey: userId };

    if (state === "clearing") {
        await enqueueJob(internal.knowledge.extraction_jobs.clearKnowledgeFile, { fileId, jobId }, shard);

        return;
    }

    if (!cursor) {
        return;
    }

    const { chunkInSlice, slice, sliceCount } = cursor;

    await (slice >= sliceCount
        ? enqueueJob(internal.knowledge.extraction_jobs.finishKnowledgeIndex, { fileId, jobId, slice }, shard)
        : enqueueJob(internal.knowledge.extraction_jobs.indexKnowledgeBatch, { chunkInSlice, fileId, jobId, slice }, shard));
};

/**
 * The check that runs beside a job: asks the Worker when a read has been quiet, and restarts batches or a clear that stopped. Reschedules
 * itself while the file waits for the job, and stops when it does not, deleting the job's output when the file failed. Its own errors are
 * logged, never thrown, so it keeps one chain.
 */
export const checkKnowledgeJob = internalAction
    .input({ fileId: v.id("knowledgeFiles"), jobId: v.string() })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const live = await ctx.runQuery(internal.knowledge.extraction_jobs.knowledgeJobLiveness, args);

        if (live === null) {
            return null;
        }

        if (live.state === "failed") {
            await ctx.runMutation(internal.knowledge.extraction_jobs.purgeFailedKnowledgeJob, args);

            return null;
        }

        const quietMs = Date.now() - live.updatedAt;

        try {
            if (live.state === "reading" && quietMs >= CHECK_QUIET_MS && canCallWorker(ctx)) {
                await checkReading(ctx, args, live);
            } else if ((live.state === "indexing" || live.state === "clearing") && quietMs >= STEP_LEASE_MS) {
                await resumeSteps(args, live);
            }
        } catch (error) {
            console.error(`Checking knowledge job ${args.jobId} failed; the next check tries again:`, error);
        }

        await ctx.runMutation(internal.knowledge.extraction_jobs.scheduleKnowledgeCheck, args);

        return null;
    });

/**
 * Tells the Worker to stop a job and deletes what it wrote: `job` its own prefix (a finished or failed run), `file` everything under the
 * file's `extracted/` prefix (the file is being removed). The prefix is emptied after the Worker answered; when it could not be reached this
 * throws after the purge, and the scheduler tries again (a job ends by itself within two hours).
 */
export const stopKnowledgeJob = internalAction
    .input({ fileRef: v.string(), jobId: v.string(), purge: v.union(v.literal("file"), v.literal("job")) })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        if (!isSafeJobPath(args.fileRef, args.jobId)) {
            return null;
        }

        const stopped = canCallWorker(ctx) ? await jobsClient(ctx).cancel(args.jobId) : true;

        await deleteObjectsExcept(ctx.storage, args.purge === "file" ? `extracted/${args.fileRef}/` : jobOutputPrefix(args.fileRef, args.jobId), null);

        if (!stopped) {
            throw new LunoraError("INTERNAL", `Could not tell the document-jobs Worker to stop job ${args.jobId}`);
        }

        return null;
    });

// ============================================================================
// The owner's Stop and Try again
// ============================================================================

const ownFileOf = async (ctx: Pick<MutationCtx, "db">, fileId: Id<"knowledgeFiles">, userId: string): Promise<Doc<"knowledgeFiles">> => {
    const file = await ctx.db.get("knowledgeFiles", fileId);

    if (!file || file.userId !== userId) {
        throw new LunoraError("NOT_FOUND", "Knowledge file not found");
    }

    return file;
};

/**
 * Stops the read or the indexing of the caller's file: it fails as stopped, and its job is told to stop and its output deleted. Passages
 * already written stay, until a Try again or a removal.
 */
export const stopKnowledgeFile = authMutation
    .input({ fileId: v.id("knowledgeFiles") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const file = await ownFileOf(ctx, args.fileId, ctx.user.userId);
        // A row with no job reads `none`, whatever id is asked for.
        const state = knowledgeJobState(file, file.ingestJobId ?? "");

        if (state !== "reading" && state !== "indexing") {
            throw new LunoraError("BAD_REQUEST", NOT_BEING_READ_MESSAGE);
        }

        const progress = file.ingestProgress ?? { chunksDone: 0, pagesDone: 0, pagesTotal: 0, phase: state };

        await failRow(ctx, file, STOPPED_MESSAGE, { ...progress, stopped: true });

        ctx.log.event("knowledge.stop_file", { phase: state });

        return null;
    });

/**
 * Reads a failed job file of the caller's again, from nothing, as a new job: its passages are cleared first ({@link clearKnowledgeFile}),
 * then it starts as a new file does. The old job is told to stop and its output deleted, here because its own check no longer will.
 */
export const retryKnowledgeFile = authMutation
    // A try is a paid read and a paid indexing, as an add is.
    .use(rateLimit("knowledge/add"))
    .input({ fileId: v.id("knowledgeFiles") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const file = await ownFileOf(ctx, args.fileId, ctx.user.userId);
        const { ingestFileRef: fileRef, ingestJobId: oldJobId } = file;

        if (oldJobId === undefined || fileRef === undefined) {
            throw new LunoraError("BAD_REQUEST", NOT_A_JOB_FILE_MESSAGE);
        }

        if (knowledgeJobState(file, oldJobId) !== "failed") {
            throw new LunoraError("BAD_REQUEST", NOT_FAILED_MESSAGE);
        }

        const jobId = newDocumentJobId();

        await patchRow(ctx.db, "knowledgeFiles", file, {
            error: "",
            ingestCursor: undefined,
            ingestJobId: jobId,
            // The start pins a `born` row anew anyway: this keeps the row consistent while it is clearing.
            ingestPinned: { ...chunkingFor(file.name, file.mimeType), parserVersion: INGEST_PARSER_VERSION },
            ingestProgress: { chunksDone: 0, pagesDone: 0, pagesTotal: 0, phase: "clearing" },
            status: "processing",
            // A failed row may be hours old: the reaper and the clearing check count from now.
            updatedAt: ctx.now,
        });
        await ctx.scheduler.runAfter(0, internal.knowledge.extraction_jobs.stopKnowledgeJob, { fileRef, jobId: oldJobId, purge: "job" });
        await ctx.scheduler.runAfter(CHECK_FIRST_MS, internal.knowledge.extraction_jobs.checkKnowledgeJob, { fileId: args.fileId, jobId });
        await enqueueJobAfterCommit(ctx, internal.knowledge.extraction_jobs.clearKnowledgeFile, { fileId: args.fileId, jobId }, { shardKey: file.userId });

        // The phase the failed job had reached: none means it never started.
        ctx.log.event("knowledge.retry_file", { phase: file.ingestProgress?.phase ?? "born" });

        return null;
    });
