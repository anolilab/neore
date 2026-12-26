/**
 * Reading a chat document through the container-backed jobs Worker (`services/document-jobs`), behind a flag that is off by default.
 *
 * `extractDocumentText` (`agent/extraction.ts`) calls {@link submitDocumentJob} first. It returns `false` unless the gate passes (the PostHog flag
 * `documentParserJobs` for the file's user, the `documentJobs` binding present, the secret set), and the file then takes the Worker parser's path
 * as it always has. When it passes, a mutation writes a fresh job id and `processing` to the row BEFORE the Worker is called, so nothing the Worker
 * does can reach a row that is not waiting for it, and the call is made from the row's own key, never from arguments.
 *
 * The Worker answers on the `document-extractions` queue (`queues.ts`): `progress`, `done`, `failed`. Each message is applied by ONE mutation
 * ({@link applyExtractionMessage}), which drops what is not for the row's current job, what arrives after the end, and a `progress` that does
 * not go forward. `done` takes a lease there and the action then assembles the text from R2 (`agent/extraction-assemble.ts`). The flag decides
 * only whether a job is SUBMITTED: the consumer always applies messages, so a job in flight still lands after the flag is turned off.
 *
 * A job runs for up to two hours and its messages can be lost, so a check scheduled with the job ({@link reconcileDocumentJob}) asks the Worker
 * when nothing was heard for a while, and settles the row from its answer.
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalAction, internalMutation, internalQuery, type ActionCtx as ActionContext } from "../_generated/server";
import { deleteObjectsUnder } from "../browser/gdpr";
import { DOCUMENT_JOBS_SECRET } from "../env";
import { claimFence } from "../lib/claim-once";
import {
    ABANDONED_JOB,
    createDocumentJobsClient,
    hasLiveDocumentJob,
    isSubmittableDocument,
    newDocumentJobId,
    type DocumentJobStatus,
} from "../lib/document-jobs-client";
import { RECONCILE_DOCUMENT_JOB_REF } from "../lib/document-jobs-refs";
import { EXTRACTION_MESSAGES, jobLastSeenAt, jobReasonOf } from "../lib/extraction-reason";
import { isFeatureFlagEnabled } from "../lib/feature-flag";
import { isServiceBound, serviceFetch } from "../lib/services";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";
import { assembleJobText, jobOutputPrefix, permanentFailureOf } from "./extraction-assemble";
import { OBJECT_DELETE_RETRY_MS } from "./files";

/** The PostHog flag that decides whether a file's text is read through the jobs Worker (`lib/feature-flag.ts`: off on any failure). */
export const DOCUMENT_JOBS_FLAG = "documentParserJobs";

/** The first check of a job, and the gap between checks: well past the Worker's own 3 s progress, well under {@link STALE_JOB_MS}. */
export const RECONCILE_FIRST_MS = 3 * 60 * 1000;
export const RECONCILE_INTERVAL_MS = 3 * 60 * 1000;

/** A job this long without a message is asked about; a job running longer than {@link JOB_MAX_AGE_MS} is failed, as the Worker fails it. */
export const RECONCILE_QUIET_MS = 5 * 60 * 1000;
export const JOB_MAX_AGE_MS = 2 * 60 * 60 * 1000 + 30 * 60 * 1000;

/** The lease on the assembly of one job's text: long past any run of it, and the claim lives no longer, so a lapsed one is free to take. */
export const DONE_SCOPE = "document-extraction-done";
export const DONE_LEASE_MS = 10 * 60 * 1000;

const vMessage = {
    fileId: v.string(),
    jobId: v.string(),
    pagesDone: v.number(),
    pagesTotal: v.number(),
    reason: v.optional(v.string()),
    type: v.union(v.literal("done"), v.literal("failed"), v.literal("progress")),
};

type Outcome = { claimedAt?: number; outcome: "applied" | "assemble" | "dropped" | "held" };

const DROPPED: Outcome = { outcome: "dropped" };
const settled = (done: boolean): Outcome => (done ? { outcome: "applied" } : DROPPED);

const vOutcome = v.object({
    claimedAt: v.optional(v.number()),
    outcome: v.union(v.literal("applied"), v.literal("assemble"), v.literal("dropped"), v.literal("held")),
});

const claimKeyOf = (fileId: string, jobId: string): string => `${fileId}:${jobId}`;

/** The file's user for the flag: the holder of its grant. `null` for a row with none (the flag cannot be asked, so the Worker parser reads it). */
export const getExtractionUser = internalQuery
    .input({ fileId: v.id("chatFiles") })
    .output(v.union(v.null(), v.string()))
    .query(async ({ args, ctx }) => {
        const grant = await ctx.db.chatFileAccess.findFirst({ consistency: "primary", where: { fileId: args.fileId } });

        return grant?.userId ?? null;
    });

/**
 * Gives the row a fresh job and the `processing` state, before any call to the Worker. The key and the media type come from the ROW, so a file
 * id cannot be paired with another file's object. A first check is scheduled with it; a job the row had before is cancelled. `started: false`
 * for a row that is gone, being deleted, or that the Worker would refuse.
 */
export const startDocumentJob = internalMutation
    .input({ fileId: v.id("chatFiles"), jobId: v.string() })
    .output(v.object({ key: v.optional(v.string()), mime: v.optional(v.string()), started: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });

        if (!file || file.discardingAt !== undefined || !isSubmittableDocument(file.storageId, file.mediaType)) {
            return { started: false };
        }

        const { applied } = await ctx.db.patchIf("chatFiles", file._id, {
            patch: {
                extractionError: null,
                extractionJobId: args.jobId,
                extractionPendingAt: ctx.now,
                extractionProgress: null,
                extractionReason: null,
                extractionStatus: "processing",
            } as never,
            where: { discardingAt: null },
        });

        if (!applied) {
            return { started: false };
        }

        await runAfterOnShard(
            ctx.scheduler,
            RECONCILE_FIRST_MS,
            internal.agent.extraction_jobs.reconcileDocumentJob,
            { fileId: args.fileId, jobId: args.jobId },
            ROOT_SHARD_KEY,
        );

        // A run the row had (a retry of a stalled one) is told to stop; its messages are dropped either way, since the row names the new job.
        if (hasLiveDocumentJob(file) && file.extractionJobId !== undefined) {
            await runAfterOnShard(
                ctx.scheduler,
                0,
                internal.agent.extraction_jobs.cancelDocumentJob,
                { fileId: args.fileId, jobId: file.extractionJobId, purge: "job" },
                ROOT_SHARD_KEY,
            );
        }

        return { key: file.storageId, mime: file.mediaType, started: true };
    });

/**
 * The Worker could not be reached (or refused the job): the row stops naming the job, so a message of it is dropped, and the caller reads the file
 * with the Worker parser. The name is kept as a marker that a job may have written under `extracted/<fileId>/`, which the file's erasure empties.
 */
export const abandonDocumentJob = internalMutation
    .input({ fileId: v.id("chatFiles"), jobId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await ctx.db.patchIf("chatFiles", args.fileId, {
            patch: { extractionJobId: `${ABANDONED_JOB}${args.jobId}`, extractionProgress: null } as never,
            where: { discardingAt: null, extractionJobId: args.jobId },
        });

        return null;
    });

/** Whether `message` is a progress that moves the row forward: more pages, or a page count that was not known before. */
const moves = (progress: { pagesDone: number; pagesTotal: number } | undefined, message: { pagesDone: number; pagesTotal: number }): boolean =>
    progress === undefined || message.pagesDone > progress.pagesDone || (progress.pagesTotal === 0 && message.pagesTotal > 0);

/**
 * Applies one message of the Worker to the row, in one transaction. Dropped (and acked) when the row is gone or being deleted, names another job,
 * is no longer `processing` (finished, failed, cancelled), or the message is a progress that does not go forward. A `done` takes the lease on the
 * assembly and answers `assemble`; a lease held by another delivery answers `held`, and the lease's lapse brings the check that settles it.
 * `heartbeat`: the check's own progress, which refreshes the row's sign of life even when no page was added.
 */
export const applyExtractionMessage = internalMutation
    .input({ ...vMessage, heartbeat: v.optional(v.boolean()) })
    .output(vOutcome)
    .mutation(async ({ args, ctx }) => {
        let file;

        try {
            file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId as Id<"chatFiles"> } });
        } catch {
            return DROPPED;
        }

        if (!file || file.discardingAt !== undefined || file.extractionJobId !== args.jobId || file.extractionStatus !== "processing") {
            return DROPPED;
        }

        const where = { discardingAt: null, extractionJobId: args.jobId, extractionStatus: "processing" as const };

        if (args.type === "progress") {
            if (!args.heartbeat && !moves(file.extractionProgress, args)) {
                return DROPPED;
            }

            const pagesDone = Math.max(args.pagesDone, file.extractionProgress?.pagesDone ?? 0);
            const pagesTotal = Math.max(args.pagesTotal, file.extractionProgress?.pagesTotal ?? 0);
            const { applied: done } = await ctx.db.patchIf("chatFiles", file._id, {
                patch: { extractionProgress: { pagesDone, pagesTotal, updatedAt: ctx.now } } as never,
                where,
            });

            return settled(done);
        }

        if (args.type === "failed") {
            const reason = jobReasonOf(args.reason);
            const { applied: done } = await ctx.db.patchIf("chatFiles", file._id, {
                patch: { extractionError: EXTRACTION_MESSAGES[reason], extractionReason: reason, extractionStatus: "failed" } as never,
                where,
            });

            return settled(done);
        }

        const claimedAt = await claimFence(ctx, DONE_SCOPE, claimKeyOf(args.fileId, args.jobId), {
            leaseMs: DONE_LEASE_MS,
            onLapse: { args: JSON.stringify({ fileId: args.fileId, jobId: args.jobId, once: true }), target: RECONCILE_DOCUMENT_JOB_REF },
            ttlMs: DONE_LEASE_MS,
        });

        return claimedAt === null ? { outcome: "held" } : { claimedAt, outcome: "assemble" };
    });

/**
 * Keeps the assembled text, if the row still waits for this job. `saved: false` when it does not (another job, a cancel, a delete); `keep` says
 * whether the row names the text's key anyway, so a loser never deletes an object a saved row reads.
 */
export const finishDocumentJob = internalMutation
    .input({
        extractedChars: v.number(),
        extractedText: v.string().max(MAX_LENGTH.document),
        extractedTextKey: v.optional(v.string()),
        fileId: v.id("chatFiles"),
        jobId: v.string(),
    })
    .output(v.object({ keep: v.boolean(), saved: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });

        if (!file) {
            return { keep: false, saved: false };
        }

        const named = args.extractedTextKey !== undefined && file.extractedTextKey === args.extractedTextKey;
        const { applied } = await ctx.db.patchIf("chatFiles", file._id, {
            patch: {
                extractedChars: args.extractedChars,
                extractedText: args.extractedText,
                extractedTextKey: args.extractedTextKey ?? null,
                extractionError: null,
                extractionProgress: null,
                extractionReason: null,
                extractionStatus: "completed",
            } as never,
            where: { discardingAt: null, extractionJobId: args.jobId, extractionStatus: "processing" },
        });

        if (!applied) {
            return { keep: named, saved: false };
        }

        if (file.extractedTextKey && file.extractedTextKey !== args.extractedTextKey) {
            // An older text of the file (an earlier read) goes, recorded like a file's own object so the sweep takes it up if the delete fails.
            const deleteId = (await ctx.db.insert("chatFileObjectDeletes", {
                deleteAfter: ctx.now + OBJECT_DELETE_RETRY_MS,
                kind: "delete",
                storageId: file.extractedTextKey,
            })) as Id<"chatFileObjectDeletes">;

            await ctx.scheduler.runAfter(0, internal.agent.files.deleteStoredObjectsJob, { deleteIds: [deleteId] });
        }

        return { keep: true, saved: true };
    });

/** The job the row waits for and when it was last heard of, or `null` when the row no longer waits for it. */
export const documentJobLiveness = internalQuery
    .input({ fileId: v.string(), jobId: v.string() })
    .output(v.union(v.null(), v.object({ lastSeenAt: v.number(), startedAt: v.number() })))
    .query(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId as Id<"chatFiles"> } });

        if (!file || file.discardingAt !== undefined || file.extractionJobId !== args.jobId || file.extractionStatus !== "processing") {
            return null;
        }

        const startedAt = file.extractionPendingAt ?? file._creationTime;

        return { lastSeenAt: jobLastSeenAt(file) ?? startedAt, startedAt };
    });

export const scheduleDocumentJobCheck = internalMutation
    .input({ delayMs: v.number(), fileId: v.string(), jobId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await runAfterOnShard(
            ctx.scheduler,
            args.delayMs,
            internal.agent.extraction_jobs.reconcileDocumentJob,
            { fileId: args.fileId, jobId: args.jobId },
            ROOT_SHARD_KEY,
        );

        return null;
    });

/** Reads `done`'s output from R2 and settles the row. The lease is taken by {@link applyExtractionMessage}; it is given back if this throws, so a retry takes it. */
const assembleAndFinish = async (ctx: ActionContext, args: { claimedAt: number; fileId: Id<"chatFiles">; jobId: string }): Promise<void> => {
    const key = claimKeyOf(args.fileId, args.jobId);

    try {
        let written;

        try {
            written = await assembleJobText(ctx.storage, args.fileId, args.jobId);
        } catch (error) {
            const reason = permanentFailureOf(error);

            if (reason === undefined) {
                throw error;
            }

            console.error(`Document job ${args.jobId} of file ${args.fileId} has no usable output (${reason}):`, error);
            await ctx.runMutation(internal.agent.extraction_jobs.applyExtractionMessage, {
                fileId: args.fileId,
                jobId: args.jobId,
                pagesDone: 0,
                pagesTotal: 0,
                reason,
                type: "failed",
            });
            await ctx.runMutation(internal.lib.claim_once.completeKey, { key, scope: DONE_SCOPE });

            return;
        }

        const saved = await ctx.runMutation(internal.agent.extraction_jobs.finishDocumentJob, {
            extractedChars: written.chars,
            extractedText: written.preview,
            extractedTextKey: written.key,
            fileId: args.fileId,
            jobId: args.jobId,
        });

        if (!saved.saved && written.key !== undefined && !saved.keep) {
            // The row went, or waits for another job: this text is nobody's. Its key is under this job's own prefix, so no other job's text is touched.
            await ctx.storage.delete(written.key).catch((error: unknown) => console.error(`Could not delete the unused text ${written.key}:`, error));
        }

        await ctx.runMutation(internal.lib.claim_once.completeKey, { key, scope: DONE_SCOPE });

        if (saved.saved) {
            // The slices and the manifest hold the same text again; the assembled one is what every reader uses.
            await deleteObjectsUnder(ctx.storage, `${jobOutputPrefix(args.fileId, args.jobId)}slices/`)
                .then(async () => await ctx.storage.delete(`${jobOutputPrefix(args.fileId, args.jobId)}manifest.json`))
                .catch((error: unknown) => console.error(`Could not delete the slices of document job ${args.jobId}:`, error));
        }
    } catch (error) {
        await ctx.runMutation(internal.lib.claim_once.releaseKey, { claimedAt: args.claimedAt, key, scope: DONE_SCOPE }).catch(() => undefined);

        throw error;
    }
};

/** One queue message of the Worker (`queues.ts` validates its shape and hands it here). A throw makes the queue deliver it again. */
export const consumeExtractionMessage = internalAction
    .input(vMessage)
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const result = await ctx.runMutation(internal.agent.extraction_jobs.applyExtractionMessage, args);

        if (result.outcome === "assemble" && result.claimedAt !== undefined) {
            await assembleAndFinish(ctx, { claimedAt: result.claimedAt, fileId: args.fileId as Id<"chatFiles">, jobId: args.jobId });
        }

        return null;
    });

/** Applies where the Worker says a job stands (`GET /jobs/:id`) as the message the queue would have carried. */
const applyJobStatus = async (
    ctx: ActionContext,
    message: { fileId: string; jobId: string; pagesDone: number; pagesTotal: number },
    status: DocumentJobStatus,
) => {
    const { pagesDone, pagesTotal, reason, state } = status;

    if (state === "done") {
        return await ctx.runMutation(internal.agent.extraction_jobs.applyExtractionMessage, { ...message, pagesDone, pagesTotal, type: "done" });
    }

    if (state === "failed" || state === "cancelled") {
        return await ctx.runMutation(internal.agent.extraction_jobs.applyExtractionMessage, { ...message, reason: reason ?? state, type: "failed" });
    }

    // Still queued or running: its progress refreshes the row's sign of life, even when no page was added.
    return await ctx.runMutation(internal.agent.extraction_jobs.applyExtractionMessage, {
        ...message,
        heartbeat: true,
        pagesDone,
        pagesTotal,
        type: "progress",
    });
};

/**
 * Asks the Worker where a job stands, when the row has heard nothing for {@link RECONCILE_QUIET_MS}, and settles the row from the answer: a lost
 * `done` or `failed` lands here; a job still running refreshes the row, so it never reads as stalled; a job the Worker does not know fails.
 * Reschedules itself while the row waits for the job (`once`: the lease's lapse, which only settles), and stops when it does not.
 */
export const reconcileDocumentJob = internalAction
    .input({ claimKey: v.optional(v.string()), fileId: v.string(), jobId: v.string(), once: v.optional(v.boolean()) })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const live = await ctx.runQuery(internal.agent.extraction_jobs.documentJobLiveness, { fileId: args.fileId, jobId: args.jobId });

        if (live === null) {
            return null;
        }

        const now = Date.now();
        const message = { fileId: args.fileId, jobId: args.jobId, pagesDone: 0, pagesTotal: 0 };

        if (now - live.startedAt > JOB_MAX_AGE_MS) {
            await ctx.runMutation(internal.agent.extraction_jobs.applyExtractionMessage, { ...message, reason: "job_timeout", type: "failed" });

            return null;
        }

        if (now - live.lastSeenAt >= RECONCILE_QUIET_MS && DOCUMENT_JOBS_SECRET !== "" && isServiceBound(ctx, "documentJobs")) {
            const answer = await createDocumentJobsClient(serviceFetch(ctx, "documentJobs"), DOCUMENT_JOBS_SECRET).status(args.jobId);

            if (answer.ok) {
                const applied = await applyJobStatus(ctx, message, answer.status);

                if (applied.outcome === "assemble" && applied.claimedAt !== undefined) {
                    try {
                        await assembleAndFinish(ctx, { claimedAt: applied.claimedAt, fileId: args.fileId as Id<"chatFiles">, jobId: args.jobId });
                    } catch (error) {
                        // The lease was given back; the next check takes it again.
                        console.error(`Assembling the text of document job ${args.jobId} failed; the next check tries again:`, error);
                    }
                }
            } else if (answer.kind === "not_found") {
                await ctx.runMutation(internal.agent.extraction_jobs.applyExtractionMessage, { ...message, reason: "container_failed", type: "failed" });
            }
        }

        if (args.once !== true) {
            await ctx.runMutation(internal.agent.extraction_jobs.scheduleDocumentJobCheck, {
                delayMs: RECONCILE_INTERVAL_MS,
                fileId: args.fileId,
                jobId: args.jobId,
            });
        }

        return null;
    });

/**
 * Tells the Worker to stop a job and drops what it wrote: `job` its own prefix (a cancelled or replaced run), `file` everything under
 * `extracted/<fileId>/` (the file is being deleted). Prefixes are emptied after the Worker answered, so a slice it was writing is not left behind.
 * The Worker unreachable is logged and not retried: the job ends by itself within two hours, and the file's erasure empties the prefix again.
 */
export const cancelDocumentJob = internalAction
    .input({ fileId: v.string(), jobId: v.string(), purge: v.union(v.literal("file"), v.literal("job")) })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        if (DOCUMENT_JOBS_SECRET !== "" && isServiceBound(ctx, "documentJobs")) {
            const stopped = await createDocumentJobsClient(serviceFetch(ctx, "documentJobs"), DOCUMENT_JOBS_SECRET).cancel(args.jobId);

            if (!stopped) {
                console.error(`Could not tell the document-jobs Worker to stop job ${args.jobId}`);
            }
        }

        await deleteObjectsUnder(ctx.storage, args.purge === "file" ? `extracted/${args.fileId}/` : jobOutputPrefix(args.fileId, args.jobId)).catch(
            (error: unknown) => console.error(`Could not delete what document job ${args.jobId} wrote:`, error),
        );

        return null;
    });

export interface SubmitArgs {
    fileId: Id<"chatFiles">;
    userId?: string;
}

/**
 * Submits the file to the jobs Worker when the gate passes. `true`: a job is running and its messages will settle the row. `false`: the caller reads
 * the file with the Worker parser, as before: the gate was closed, the file is not one the Worker takes, or the Worker could not take the job.
 * A failure to submit falls back once rather than failing the file: the flag is a rollout, and a document the parser reads today must stay readable.
 */
export const submitDocumentJob = async (ctx: ActionContext, args: SubmitArgs): Promise<boolean> => {
    if (DOCUMENT_JOBS_SECRET === "" || !isServiceBound(ctx, "documentJobs")) {
        return false;
    }

    const userId = args.userId ?? (await ctx.runQuery(internal.agent.extraction_jobs.getExtractionUser, { fileId: args.fileId }));

    if (userId === null || !(await isFeatureFlagEnabled(DOCUMENT_JOBS_FLAG, userId))) {
        return false;
    }

    const jobId = newDocumentJobId();
    const claimed = await ctx.runMutation(internal.agent.extraction_jobs.startDocumentJob, { fileId: args.fileId, jobId });

    if (!claimed.started || claimed.key === undefined || claimed.mime === undefined) {
        return false;
    }

    const client = createDocumentJobsClient(serviceFetch(ctx, "documentJobs"), DOCUMENT_JOBS_SECRET);
    // `ocr` is off, as the Worker parser's read is: a scan with no text layer answers `no_text` either way.
    const answer = await client.submit({ fileId: args.fileId, format: "plain", jobId, key: claimed.key, mime: claimed.mime, ocr: false });

    if (answer.ok) {
        return true;
    }

    console.error(
        `The document-jobs Worker did not take file ${args.fileId} (${answer.kind}${answer.status === undefined ? "" : `, ${String(answer.status)}`}); reading it with the parser`,
    );
    await ctx.runMutation(internal.agent.extraction_jobs.abandonDocumentJob, { fileId: args.fileId, jobId });
    // It may have taken the job and lost the answer: stop it, and empty what it wrote.
    await client.cancel(jobId);

    return false;
};
