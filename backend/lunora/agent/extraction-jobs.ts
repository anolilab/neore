/**
 * Reading a chat document through the container-backed jobs Worker (`services/document-jobs`), behind a flag that is off by default.
 *
 * `extractDocumentText` (`agent/extraction.ts`) calls {@link submitDocumentJob} first. It returns `false` unless the gate passes (the PostHog flag
 * `documentParserJobs` for the uploader, the `documentJobs` binding present, the secret set), and the file then takes the Worker parser's path
 * as it always has. When it passes, a mutation writes a fresh job id and `processing` to the row BEFORE the Worker is called, so nothing the Worker
 * does can reach a row that is not waiting for it, and the call is made from the row's own key, never from arguments. A row already read, or being
 * read by a job, is left alone: a re-upload of the same bytes never restarts or abandons it.
 *
 * The Worker answers on the `document-extractions` queue (`queues.ts`): `progress`, `done`, `failed`. Each message is applied by ONE mutation
 * ({@link applyExtractionMessage}), which drops what is not for the row's current job, what arrives after the end, and a `progress` that does
 * not go forward. `done` takes a lease there and the queue invocation then assembles the text from R2 (`agent/extraction-assemble.ts`). The flag
 * decides only whether a job is SUBMITTED: the consumer always applies messages, so a job in flight still lands after the flag is turned off.
 *
 * A job runs for up to two hours and its messages can be lost, so a check scheduled with the job ({@link reconcileDocumentJob}) asks the Worker
 * when nothing was heard for a while, and settles the row from its answer; it is also what retries a `done` whose assembly died.
 *
 * What a job writes (`extracted/<fileId>/<jobId>/`) is nobody's once the row stops naming the job, or the row is gone. Three things empty it, none
 * of them a cron: a cancel ({@link cancelDocumentJob}, retried by the scheduler until the Worker answers), the consumer when a message names an
 * orphan job, and the file's erasure (`agent/files.ts#discardFileRow`). Every one of them spares the text key the row still names.
 *
 * Who may write the row, state by state, is the table "ROW WRITE RULES" above `markExtractionProcessing` in `agent/files.ts`: ownership is the job id the
 * row names, never its status, so a row that never had a job is written by the parser exactly as it was before this file existed.
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalAction, internalMutation, internalQuery, type ActionCtx as ActionContext, type MutationCtx } from "../_generated/server";
import { DOCUMENT_JOBS_SECRET } from "../env";
import { claimFence, claimOnce } from "../lib/claim-once";
import { abandonedMarkerOf, documentJobIdOf, hasLiveDocumentJob, isSafeJobPath } from "../lib/document-job-id";
import { createDocumentJobsClient, isSubmittableDocument, newDocumentJobId, type DocumentJobStatus } from "../lib/document-jobs-client";
import { DOCUMENT_JOBS_FLAG } from "../lib/document-limits";
import { deleteObjectsExcept } from "../lib/delete-objects-except";
import { extractionMessageFor, jobLastSeenAt, jobReasonOf } from "../lib/extraction-reason";
import { isFeatureFlagEnabled } from "../lib/feature-flag";
import { enqueueJob } from "../lib/job-queue";
import { isServiceBound, serviceFetch } from "../lib/services";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";
import { assembleJobText, jobOutputPrefix, permanentFailureOf } from "./extraction-assemble";
import { OBJECT_DELETE_RETRY_MS } from "./files";

/** The first check of a job, and the gap between checks: well past the Worker's own 3 s progress, well under {@link STALE_JOB_MS}. */
export const RECONCILE_FIRST_MS = 3 * 60 * 1000;
export const RECONCILE_INTERVAL_MS = 3 * 60 * 1000;

/** A job this long without a message is asked about; a job running longer than {@link JOB_MAX_AGE_MS} is failed, as the Worker fails it. */
export const RECONCILE_QUIET_MS = 5 * 60 * 1000;
export const JOB_MAX_AGE_MS = 2 * 60 * 60 * 1000 + 30 * 60 * 1000;

/** The scope of the lease on assembling one job's text (`lib/claim-once.ts`). */
const DONE_SCOPE = "document-extraction-done";

/**
 * The lease's own expiry: long past any run of the assembly. A run that dies leaves the claim to lapse by itself, and the next check
 * (`reconcileDocumentJob`) asks the Worker again and takes it, so no lapse handler is needed.
 */
export const DONE_LEASE_MS = 10 * 60 * 1000;

/** The scope of the stop a message for an orphan job asks for (`lib/claim-once.ts`). */
const ORPHAN_SCOPE = "document-job-orphan";

/** A message for an orphan job tells the Worker to stop it at most this often per job (the Worker's `failed: cancelled` then empties its output). */
const ORPHAN_CANCEL_TTL_MS = 10 * 60 * 1000;

const vMessage = {
    fileId: v.id("chatFiles"),
    jobId: v.string(),
    pagesDone: v.number(),
    pagesTotal: v.number(),
    reason: v.optional(v.string()),
    type: v.union(v.literal("done"), v.literal("failed"), v.literal("progress")),
};

/**
 * `orphan`: the job is nobody's (the row is gone or being deleted, names another job, or already failed this one), so its output is to be emptied;
 * `cancel` then says the message was a progress and the job is still being reported, so the Worker is told to stop it.
 */
interface Outcome {
    cancel?: boolean;
    claimedAt?: number;
    outcome: "applied" | "assemble" | "dropped" | "held" | "orphan";
}

const DROPPED: Outcome = { outcome: "dropped" };
const settled = (done: boolean): Outcome => (done ? { outcome: "applied" } : DROPPED);

const vOutcome = v.object({
    cancel: v.optional(v.boolean()),
    claimedAt: v.optional(v.number()),
    outcome: v.union(v.literal("applied"), v.literal("assemble"), v.literal("dropped"), v.literal("held"), v.literal("orphan")),
});

const claimKeyOf = (fileId: string, jobId: string): string => `${fileId}:${jobId}`;

const canCallWorker = (ctx: ActionContext): boolean => DOCUMENT_JOBS_SECRET !== "" && isServiceBound(ctx, "documentJobs");

/**
 * Records object deletes (a key ending in `/` is a prefix) and schedules them, in the writing mutation: a delete that fails is taken up again by the
 * sweep (`agent/files.ts#retryObjectDeletes`). The record is NOT in the same transaction as the write of the row that comes before it (`chatFiles` and
 * `chatFileObjectDeletes` are both `.global()`, which share none): when it throws, the row's write stands. A queue message is then delivered again and
 * empties the output as an orphan's; the scheduled check purges it itself ({@link failJobFromCheck}). It is not recorded BEFORE the write: a write
 * that then lost would have a job that still runs emptied.
 */
const recordObjectDeletes = async (ctx: Pick<MutationCtx, "db" | "now" | "scheduler">, keys: string[]): Promise<void> => {
    const deleteIds: Id<"chatFileObjectDeletes">[] = [];

    for (const storageId of keys) {
        deleteIds.push(
            (await ctx.db.insert("chatFileObjectDeletes", {
                deleteAfter: ctx.now + OBJECT_DELETE_RETRY_MS,
                kind: "delete",
                storageId,
            })) as Id<"chatFileObjectDeletes">,
        );
    }

    await ctx.scheduler.runAfter(0, internal.agent.files.deleteStoredObjectsJob, { deleteIds });
};

/**
 * Whether a document job has the row: `done` once a job read it (the row is `completed` and still names the job), `running` while one reads it,
 * `none` for anything else, a row the Worker parser read included; with the job id the row names (`null`: none), which the parser's own start is
 * conditional on. The caller asks this before the flag, the binding and the secret, so none of them being off (a rollback) lets the parser read a
 * file again that a job read.
 */
export const documentJobState = internalQuery
    .input({ fileId: v.id("chatFiles") })
    .output(v.object({ jobId: v.union(v.null(), v.string()), state: v.union(v.literal("done"), v.literal("none"), v.literal("running")) }))
    .query(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });
        const jobId = file?.extractionJobId ?? null;

        if (file === null || file.discardingAt !== undefined || !hasLiveDocumentJob(file)) {
            return { jobId, state: "none" as const };
        }

        if (file.extractionStatus === "completed") {
            return { jobId, state: "done" as const };
        }

        return { jobId, state: file.extractionStatus === "processing" ? ("running" as const) : ("none" as const) };
    });

/** The text object the row names (a purge spares it), or `null` for a row that is gone or being deleted: then nothing is spared. */
export const namedTextKey = internalQuery
    .input({ fileId: v.id("chatFiles") })
    .output(v.union(v.null(), v.string()))
    .query(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });

        return file !== null && file.discardingAt === undefined ? (file.extractedTextKey ?? null) : null;
    });

/**
 * Gives the row a fresh job and the `processing` state, before any call to the Worker. The key and the media type come from the ROW, so a file
 * id cannot be paired with another file's object. A first check is scheduled with it; a job the row had before is cancelled. `started: false`
 * for a row that is gone, being deleted, or that the Worker would refuse; `skip: true` for a row that needs no job (already read, or being read
 * by one), so a re-upload of the same bytes neither restarts nor abandons it.
 */
export const startDocumentJob = internalMutation
    .input({ fileId: v.id("chatFiles"), jobId: v.string() })
    .output(v.object({ key: v.optional(v.string()), mime: v.optional(v.string()), skip: v.optional(v.boolean()), started: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });

        if (!file || file.discardingAt !== undefined || !isSubmittableDocument({ fileId: args.fileId, key: file.storageId, mime: file.mediaType })) {
            return { started: false };
        }

        if (file.extractionStatus === "completed" || (file.extractionStatus === "processing" && hasLiveDocumentJob(file))) {
            return { skip: true, started: false };
        }

        // The first check is scheduled BEFORE the row is written: the row is a `.global()` write, which stands if a later statement throws, and a job
        // the row names with no check would fail only after 20 minutes of silence. A check for a job the row does not name (the write below lost) stops by
        // itself, without scheduling another (`reconcileDocumentJob`).
        await runAfterOnShard(
            ctx.scheduler,
            RECONCILE_FIRST_MS,
            internal.agent.extraction_jobs.reconcileDocumentJob,
            { fileId: args.fileId, jobId: args.jobId },
            ROOT_SHARD_KEY,
        );

        // Conditional on the status and the job it read, so a job another delivery started in between is not written over.
        const { applied } = await ctx.db.patchIf("chatFiles", file._id, {
            patch: {
                extractionError: null,
                extractionJobId: args.jobId,
                extractionPendingAt: ctx.now,
                extractionProgress: null,
                extractionReason: null,
                extractionStatus: "processing",
            } as never,
            where: { discardingAt: null, extractionJobId: file.extractionJobId ?? null, extractionStatus: file.extractionStatus ?? null },
        });

        if (!applied) {
            // Lost to another write: when that was a job (or a read that finished), the row is handled, and the parser must not read beside it.
            const now = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });
            const handled =
                now !== null &&
                now.discardingAt === undefined &&
                (now.extractionStatus === "completed" || (now.extractionStatus === "processing" && hasLiveDocumentJob(now)));

            return handled ? { skip: true, started: false } : { started: false };
        }

        // A run the row had (a retry of a failed or stalled one) is told to stop; its messages are dropped either way, since the row names the new job.
        const previous = hasLiveDocumentJob(file) ? documentJobIdOf(file) : undefined;

        if (previous !== undefined) {
            await runAfterOnShard(
                ctx.scheduler,
                0,
                internal.agent.extraction_jobs.cancelDocumentJob,
                { fileId: args.fileId, jobId: previous, purge: "job" },
                ROOT_SHARD_KEY,
            );
        }

        return { key: file.storageId, mime: file.mediaType, started: true };
    });

/**
 * The Worker could not be reached (or refused the job): the row stops naming the job, so a message of it is dropped, and the caller reads the file
 * with the Worker parser. The name is kept, as `abandoned:<id>`, as the record that a job may have written under `extracted/<fileId>/`.
 */
export const abandonDocumentJob = internalMutation
    .input({ fileId: v.id("chatFiles"), jobId: v.string() })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        // Only a row still `processing` under this job: a Stop that came while the call was in flight, a delete, or a finish is not undone, and the
        // caller then reads nothing.
        const { applied } = await ctx.db.patchIf("chatFiles", args.fileId, {
            patch: { extractionJobId: abandonedMarkerOf(args.jobId), extractionProgress: null } as never,
            where: { discardingAt: null, extractionJobId: args.jobId, extractionStatus: "processing" },
        });

        return applied;
    });

/**
 * Tells the Worker to stop a job and empties what it wrote, retried by the scheduler until the Worker answers (see {@link cancelDocumentJob}).
 * A mutation, so a caller in an action gets the retry and a caller in a mutation (the file's erasure) the commit.
 */
export const requestDocumentJobCancel = internalMutation
    .input({ fileId: v.id("chatFiles"), jobId: v.string(), purge: v.union(v.literal("file"), v.literal("job")) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await runAfterOnShard(ctx.scheduler, 0, internal.agent.extraction_jobs.cancelDocumentJob, args, ROOT_SHARD_KEY);

        return null;
    });

/** Whether `message` is a progress that moves the row forward: more pages, or a page count that was not known before. */
const moves = (progress: { pagesDone: number; pagesTotal: number } | undefined, message: { pagesDone: number; pagesTotal: number }): boolean =>
    progress === undefined || message.pagesDone > progress.pagesDone || (progress.pagesTotal === 0 && message.pagesTotal > 0);

/**
 * Applies one message of the Worker to the row, in one mutation (the row is written conditionally, so it is one write; the delete records that follow it are not in its transaction). Dropped when the row is no longer `processing` or the message is a progress
 * that does not go forward; an `orphan` when the row is gone or being deleted, names another job, or already failed this one. A `done` takes the
 * lease on the assembly and answers `assemble`; a lease held by another delivery answers `held`, and the next check settles it.
 * `heartbeat`: the check's own progress, which refreshes the row's sign of life even when no page was added.
 */
export const applyExtractionMessage = internalMutation
    .input({ ...vMessage, heartbeat: v.optional(v.boolean()) })
    .output(vOutcome)
    .mutation(async ({ args, ctx }) => {
        let file;

        try {
            file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });
        } catch {
            return DROPPED;
        }

        const orphan = async (): Promise<Outcome> => {
            // A progress of a job nobody waits for is how a job that outlived its row is noticed: stop it, once in a while per job.
            const cancel = args.type === "progress" && (await claimOnce(ctx, ORPHAN_SCOPE, claimKeyOf(args.fileId, args.jobId), ORPHAN_CANCEL_TTL_MS));

            return { cancel, outcome: "orphan" };
        };

        if (!file || file.discardingAt !== undefined || file.extractionJobId !== args.jobId) {
            return await orphan();
        }

        // Failed (this job, a stop), or completed by something else (the Worker parser read it, or a job of another upload): the job is nobody's,
        // and what it writes goes. A job's own `done` cannot be here twice: the row it completed has had its slices and manifest recorded for deletion.
        if (file.extractionStatus === "failed" || file.extractionStatus === "completed") {
            return await orphan();
        }

        if (file.extractionStatus !== "processing") {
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
                patch: { extractionError: extractionMessageFor(reason, true), extractionReason: reason, extractionStatus: "failed" } as never,
                where,
            });

            // What a failed job wrote goes with it (it has no manifest, so nothing reads its slices). A slice write the Worker still has in flight can land
            // after this: it does not wait for one when it stops (`services/document-jobs/src/runner.ts`), and only a later message of the job, which the
            // row then answers as an orphan's, or a later erasure of the file empties it.
            if (done) {
                await recordObjectDeletes(ctx, [jobOutputPrefix(args.fileId, args.jobId)]);
            }

            return settled(done);
        }

        const claimedAt = await claimFence(ctx, DONE_SCOPE, claimKeyOf(args.fileId, args.jobId), { ttlMs: DONE_LEASE_MS });

        return claimedAt === null ? { outcome: "held" } : { claimedAt, outcome: "assemble" };
    });

/**
 * Keeps the assembled text, if the row still waits for this job. `saved: false` when it does not (another job, a cancel, a delete); `keep` says
 * whether the row names the text's key anyway, so a loser never deletes an object a saved row reads. When saved, the slices and the manifest, which
 * hold the same text again, are recorded for deletion and scheduled to go: the assembly does not spend its own subrequests on them.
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

        // The older text of the file (an earlier read), and what this job left that the text replaces; recorded like a file's own object, so the
        // sweep takes them up if the scheduled delete dies.
        const prefix = jobOutputPrefix(args.fileId, args.jobId);

        await recordObjectDeletes(ctx, [
            `${prefix}slices/`,
            `${prefix}manifest.json`,
            ...(file.extractedTextKey && file.extractedTextKey !== args.extractedTextKey ? [file.extractedTextKey] : []),
        ]);

        return { keep: true, saved: true };
    });

/** The job the row waits for and when it was last heard of, or `null` when the row no longer waits for it. */
export const documentJobLiveness = internalQuery
    .input({ fileId: v.id("chatFiles"), jobId: v.string() })
    .output(v.union(v.null(), v.object({ lastSeenAt: v.number(), startedAt: v.number() })))
    .query(async ({ args, ctx }) => {
        const file = await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: args.fileId } });

        if (!file || file.discardingAt !== undefined || file.extractionJobId !== args.jobId || file.extractionStatus !== "processing") {
            return null;
        }

        const startedAt = file.extractionPendingAt ?? file._creationTime;

        return { lastSeenAt: jobLastSeenAt(file) ?? startedAt, startedAt };
    });

export const scheduleDocumentJobCheck = internalMutation
    .input({ delayMs: v.number(), fileId: v.id("chatFiles"), jobId: v.string() })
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

/** Empties what a job wrote under `prefix`, except the text object the row names (its text may be one of the files under the prefix of an older job). */
const purgeJobOutput = async (ctx: ActionContext, fileId: Id<"chatFiles">, prefix: string): Promise<void> => {
    const keep = await ctx.runQuery(internal.agent.extraction_jobs.namedTextKey, { fileId });

    await deleteObjectsExcept(ctx.storage, prefix, keep);
};

/** Fails the row for a job that ended in a failure (what the job wrote is recorded for deletion by {@link applyExtractionMessage}). */
const failJob = async (ctx: ActionContext, message: { fileId: Id<"chatFiles">; jobId: string; reason: string }): Promise<void> => {
    await ctx.runMutation(internal.agent.extraction_jobs.applyExtractionMessage, { ...message, pagesDone: 0, pagesTotal: 0, type: "failed" });
};

/**
 * Fails the row as {@link failJob} does, for the scheduled check, which then empties the job's output when the row no longer waits for it. The failure and the record of
 * the delete are two writes to two `.global()` tables, which share no transaction: when the second throws, the first stands. On the queue a redelivery
 * finds the row failed and empties the output as an orphan's; a check that throws is not repeated (the next one finds the row settled and stops), so
 * the purge is made here, from the state the row is in AFTER the attempt, thrown or not. It is never made while the row still waits for the job: a
 * failure that lost to another write (a finish, say) leaves a live job's output alone.
 */
const failJobFromCheck = async (ctx: ActionContext, message: { fileId: Id<"chatFiles">; jobId: string; reason: string }): Promise<void> => {
    let failure: unknown;

    try {
        await failJob(ctx, message);
    } catch (error) {
        failure = error;
    }

    const waiting = await ctx.runQuery(internal.agent.extraction_jobs.documentJobLiveness, { fileId: message.fileId, jobId: message.jobId });

    if (waiting === null && isSafeJobPath(message.fileId, message.jobId)) {
        await purgeJobOutput(ctx, message.fileId, jobOutputPrefix(message.fileId, message.jobId));
    }

    if (failure !== undefined) {
        throw failure;
    }
};

/** Reads `done`'s output from R2 and settles the row. The lease is taken by {@link applyExtractionMessage}; it is given back if this throws, so a retry takes it. */
const assembleAndFinish = async (ctx: ActionContext, args: { claimedAt: number; fileId: Id<"chatFiles">; jobId: string }): Promise<void> => {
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
            // Its output is what failed to assemble (more than the most slices, say): nothing will read it, so it goes with the failure.
            await failJob(ctx, { fileId: args.fileId, jobId: args.jobId, reason });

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
    } catch (error) {
        await ctx
            .runMutation(internal.lib.claim_once.releaseKey, {
                claimedAt: args.claimedAt,
                key: claimKeyOf(args.fileId, args.jobId),
                scope: DONE_SCOPE,
            })
            .catch(() => undefined);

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
            await assembleAndFinish(ctx, { claimedAt: result.claimedAt, fileId: args.fileId, jobId: args.jobId });
        }

        if (result.outcome === "orphan" && isSafeJobPath(args.fileId, args.jobId)) {
            // The job's output is nobody's: a `done` or `failed` is its last word, so what it wrote goes now; a progress means it still runs.
            if (args.type !== "progress") {
                await purgeJobOutput(ctx, args.fileId, jobOutputPrefix(args.fileId, args.jobId));
            }

            if (result.cancel === true) {
                await ctx.runMutation(internal.agent.extraction_jobs.requestDocumentJobCancel, { fileId: args.fileId, jobId: args.jobId, purge: "job" });
            }
        }

        return null;
    });

/** Applies where the Worker says a job stands (`GET /jobs/:id`) as the message the queue would have carried, a `done` through the queue's own consumer. */
const settleFromStatus = async (
    ctx: ActionContext,
    message: { fileId: Id<"chatFiles">; jobId: string; pagesDone: number; pagesTotal: number },
    status: DocumentJobStatus,
): Promise<void> => {
    const { pagesDone, pagesTotal, reason, state } = status;

    if (state === "done") {
        // Assembling reads and writes R2 for as long as the text is long: it runs in a queue invocation of its own, not in this scheduled check.
        await enqueueJob(
            internal.agent.extraction_jobs.consumeExtractionMessage,
            { ...message, pagesDone, pagesTotal, type: "done" },
            { shardKey: ROOT_SHARD_KEY },
        );

        return;
    }

    if (state === "failed" || state === "cancelled") {
        await failJobFromCheck(ctx, { fileId: message.fileId, jobId: message.jobId, reason: reason ?? state });

        return;
    }

    // Still queued or running: its progress refreshes the row's sign of life, even when no page was added.
    await ctx.runMutation(internal.agent.extraction_jobs.applyExtractionMessage, { ...message, heartbeat: true, pagesDone, pagesTotal, type: "progress" });
};

/**
 * Asks the Worker where a job stands, when the row has heard nothing for {@link RECONCILE_QUIET_MS}, and settles the row from the answer: a lost
 * `done` is handed to the queue's consumer, a lost `failed` lands here; a job still running refreshes the row, so it never reads as stalled; a job
 * the Worker does not know fails. Reschedules itself while the row waits for the job and stops when it does not.
 *
 * Its own errors are logged and never thrown: the scheduler retries a job that throws, and the retry would start a second chain of checks beside the
 * one scheduled here.
 */
export const reconcileDocumentJob = internalAction
    .input({ fileId: v.id("chatFiles"), jobId: v.string() })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const live = await ctx.runQuery(internal.agent.extraction_jobs.documentJobLiveness, { fileId: args.fileId, jobId: args.jobId });

        if (live === null) {
            return null;
        }

        const now = Date.now();

        if (now - live.startedAt > JOB_MAX_AGE_MS) {
            await failJobFromCheck(ctx, { fileId: args.fileId, jobId: args.jobId, reason: "job_timeout" });

            return null;
        }

        const message = { fileId: args.fileId, jobId: args.jobId, pagesDone: 0, pagesTotal: 0 };

        try {
            if (now - live.lastSeenAt >= RECONCILE_QUIET_MS && canCallWorker(ctx)) {
                const answer = await createDocumentJobsClient(serviceFetch(ctx, "documentJobs"), DOCUMENT_JOBS_SECRET).status(args.jobId);

                if (answer.ok) {
                    await settleFromStatus(ctx, message, answer.status);
                } else if (answer.kind === "not_found") {
                    await failJobFromCheck(ctx, { fileId: args.fileId, jobId: args.jobId, reason: "container_failed" });
                }
            }
        } catch (error) {
            console.error(`Checking document job ${args.jobId} failed; the next check tries again:`, error);
        }

        await ctx.runMutation(internal.agent.extraction_jobs.scheduleDocumentJobCheck, {
            delayMs: RECONCILE_INTERVAL_MS,
            fileId: args.fileId,
            jobId: args.jobId,
        });

        return null;
    });

/**
 * Tells the Worker to stop a job and empties what it wrote: `job` its own prefix (a cancelled, replaced or given-up run), `file` everything under
 * `extracted/<fileId>/` (the file is being deleted). The prefix is emptied after the Worker answered, and never takes the text object the row names. The
 * Worker does not wait for a slice write it has in flight when it stops (`services/document-jobs/src/runner.ts`), so one can land after the purge: a
 * later message of the job, answered as an orphan's, empties it, and so does the file's erasure unless that erasure is itself this cancel, in which
 * case nothing does. When the Worker cannot be reached this throws after the purge, and the scheduler tries again (it gives up after its own retry
 * budget; a job ends by itself within two hours).
 */
export const cancelDocumentJob = internalAction
    .input({ fileId: v.id("chatFiles"), jobId: v.string(), purge: v.union(v.literal("file"), v.literal("job")) })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        if (!isSafeJobPath(args.fileId, args.jobId)) {
            return null;
        }

        const stopped = canCallWorker(ctx) ? await createDocumentJobsClient(serviceFetch(ctx, "documentJobs"), DOCUMENT_JOBS_SECRET).cancel(args.jobId) : true;

        await purgeJobOutput(ctx, args.fileId, args.purge === "file" ? `extracted/${args.fileId}/` : jobOutputPrefix(args.fileId, args.jobId));

        if (!stopped) {
            throw new Error(`Could not tell the document-jobs Worker to stop job ${args.jobId}`);
        }

        return null;
    });

interface SubmitArgs {
    fileId: Id<"chatFiles">;
    /** The person the flag is read for: the uploader, or whoever asked for the retry. Absent: the gate is closed. */
    userId?: string;
}

/**
 * What {@link submitDocumentJob} decided. `handled`: the row is settled or in a job's hands, so the caller reads nothing (a job is running and its
 * messages will settle the row, or a job already read it). Otherwise the caller reads the file with the Worker parser, as before (the gate was closed,
 * the file is not one the Worker takes, or the Worker could not take the job), and `seenJobId` is the job id the row had when the gate last looked
 * (`null`: none; absent: not known): the parser's own start is conditional on it, so a job that started meanwhile is never abandoned.
 * `unavailable`: a job was wanted and could not be started for a reason that may pass, so a file only a job can read may be tried again.
 */
export type SubmitOutcome = { handled: false; seenJobId?: null | string; unavailable?: boolean } | { handled: true };

/**
 * Submits the file to the jobs Worker when the gate passes. A failure to submit falls back once rather than failing the file: the flag is a rollout,
 * and a document the parser reads today must stay readable.
 */
export const submitDocumentJob = async (ctx: ActionContext, args: SubmitArgs): Promise<SubmitOutcome> => {
    // Before the binding, the secret and the flag: with any of them off (a rollback, an uploader without the flag), the parser must not read again
    // a file a job read, which would replace its text and could fail it for a limit the parser has and the job does not.
    const { jobId: seenJobId, state } = await ctx.runQuery(internal.agent.extraction_jobs.documentJobState, { fileId: args.fileId });

    if (state === "done") {
        return { handled: true };
    }

    // A running job whose binding or secret is gone cannot be settled: the parser takes the file over (and abandons that job) as it did before.
    if (!canCallWorker(ctx)) {
        return { handled: false, seenJobId };
    }

    // Before the flag as well: a flag turned off, or an uploader without it, must not abandon a job that is running.
    if (state === "running") {
        return { handled: true };
    }

    if (args.userId === undefined || !(await isFeatureFlagEnabled(DOCUMENT_JOBS_FLAG, args.userId))) {
        return { handled: false, seenJobId };
    }

    const jobId = newDocumentJobId();
    const claimed = await ctx.runMutation(internal.agent.extraction_jobs.startDocumentJob, { fileId: args.fileId, jobId });

    if (claimed.skip === true) {
        return { handled: true };
    }

    if (!claimed.started || claimed.key === undefined || claimed.mime === undefined) {
        return { handled: false, seenJobId };
    }

    // `ocr` is off, as the Worker parser's read is: a scan with no text layer answers `no_text` either way.
    const answer = await createDocumentJobsClient(serviceFetch(ctx, "documentJobs"), DOCUMENT_JOBS_SECRET).submit({
        fileId: args.fileId,
        format: "plain",
        jobId,
        key: claimed.key,
        mime: claimed.mime,
        ocr: false,
    });

    if (!answer.ok) {
        console.error(
            `The document-jobs Worker did not take file ${args.fileId} (${answer.kind}${answer.status === undefined ? "" : `, ${String(answer.status)}`}); reading it with the parser`,
        );
        // A throw here may come after the abandon was saved, with only its answer lost. Hand back the marker either way: the parser's start is
        // conditional on `abandoned:<id>`, so it reads only if the abandon was saved, and a row a Stop has just ended is never taken.
        const abandoned = await ctx.runMutation(internal.agent.extraction_jobs.abandonDocumentJob, { fileId: args.fileId, jobId }).catch((error: unknown) => {
            console.error(`Could not confirm giving up job ${jobId} of file ${args.fileId}; the parser reads only if the row names the abandoned job:`, error);

            return true;
        });

        // It may have taken the job and lost the answer: stop it and empty what it wrote, with the scheduler's retries. Whether this request is made
        // never decides the return below: a Stop that won must not be undone by a failure here.
        await ctx.runMutation(internal.agent.extraction_jobs.requestDocumentJobCancel, { fileId: args.fileId, jobId, purge: "job" }).catch((error: unknown) => {
            console.error(`Could not ask for job ${jobId} of file ${args.fileId} to be stopped:`, error);
        });

        // The row was no longer waiting for the job (a Stop came while the call was in flight, the file is going, or something finished it): the
        // parser reads nothing.
        return abandoned ? { handled: false, seenJobId: abandonedMarkerOf(jobId), unavailable: answer.kind === "unavailable" } : { handled: true };
    }

    // The file may have been deleted, or the row given another job, while the call was in flight: a cancel that came first found no job to stop (the
    // Worker counts an unknown job as stopped) and the job was created after it. Stop it now. This check never turns an accepted job into a read of
    // the parser: when it throws, the row keeps the job, and the next scheduled check settles it.
    try {
        if ((await ctx.runQuery(internal.agent.extraction_jobs.documentJobLiveness, { fileId: args.fileId, jobId })) === null) {
            await ctx.runMutation(internal.agent.extraction_jobs.requestDocumentJobCancel, { fileId: args.fileId, jobId, purge: "job" });
        }
    } catch (error) {
        console.error(`Checking that file ${args.fileId} still waits for its accepted job ${jobId} failed:`, error);
    }

    return { handled: true };
};
