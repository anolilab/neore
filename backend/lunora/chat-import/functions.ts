import { LunoraError, v } from "lunorash/server";

/**
 * Chat import functions — cRPC procedures for importing conversations from
 * external AI chat providers (ChatGPT, Gemini, Claude.ai).
 *
 * Flow:
 *  1. Client parses export file and normalizes conversations.
 *  2. Client uploads the normalized JSON over TUS to the upload route
 *     (`lib/upload-route.ts`), which stages it under the caller's own prefix.
 *  3. Client calls startImportJob with the upload id — this kicks off a
 *     server-side workflow that processes conversations in batches.
 *  4. Client polls getImportStatus for real-time progress.
 */
import { internal } from "../_generated/internal";
import { isUploadId, stagingKeyFor } from "../lib/chat-upload-staging";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import { scheduleObjectDeletion } from "../lib/storage-cleanup";
import { MAX_LENGTH } from "../lib/validators";
import { isRestartable, keptImportKeyFor, resumeProgress } from "./restart";

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const getImportStatus = authQuery
    .output(
        v.union(
            v.object({
                _id: v.string(),
                canRestart: v.boolean(),
                completedAt: v.union(v.number(), v.null()),
                createdAt: v.number(),
                currentStep: v.union(v.string(), v.null()),
                errorMessage: v.union(v.string(), v.null()),
                failedConversations: v.union(v.number(), v.null()),
                importedConversations: v.number(),
                progress: v.union(v.number(), v.null()),
                provider: v.string(),
                status: v.string(),
                totalConversations: v.number(),
            }),
            v.null(),
        ),
    )
    .query(async ({ ctx }) => {
        const { userId } = ctx.user;

        // Newest by `createdAt`: the index's status key would sort by status string first.
        const job = await ctx.db
            .query("chatImportJobs")
            .withIndex("by_user_and_createdAt", (q) => q.eq("userId", userId))
            .order("desc")
            .first();

        if (!job) {
            return null;
        }

        return {
            _id: job._id,
            canRestart: isRestartable(job),
            completedAt: job.completedAt ?? null,
            createdAt: job.createdAt ?? 0,
            currentStep: job.currentStep ?? null,
            errorMessage: job.errorMessage ?? null,
            failedConversations: job.failedConversations ?? null,
            importedConversations: job.importedConversations ?? 0,
            progress: job.progress ?? null,
            provider: job.provider ?? "",
            status: job.status ?? "pending",
            totalConversations: job.totalConversations ?? 0,
        };
    });

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/**
 * How many of a user's newest imports are read when releasing files. A kept file can only sit on the newest import: a
 * later start releases it while it is still failed, and a restart is only allowed for the newest one. Older kept files
 * (from before this release existed) are left to the seven-day reap.
 */
const RECENT_IMPORTS_RELEASED = 10;

/**
 * A new import makes every failed one unrestartable (only the newest import can restart), so the kept files of failed
 * imports are released now instead of waiting for the seven-day reap. Only the user's newest imports are read, so the
 * cost does not grow with their history. A file is released only under its own kept key, never a staging key that a
 * cancelled run still holds.
 */
export const releaseSupersededImportFiles = async (
    context: { db: { patch: (table: "chatImportJobs", id: never, value: { r2Key: string }) => Promise<unknown>; query: any }; scheduler: unknown },
    userId: string,
): Promise<void> => {
    const recent = await context.db
        .query("chatImportJobs")
        .withIndex("by_user_and_createdAt", (q: any) => q.eq("userId", userId))
        .order("desc")
        .take(RECENT_IMPORTS_RELEASED);
    const kept = recent.filter(
        (job: { _id: string; r2Key?: string; status: string }) => job.status === "failed" && job.r2Key === keptImportKeyFor(userId, job._id),
    );

    await Promise.all(kept.map((job: { _id: never }) => context.db.patch("chatImportJobs", job._id, { r2Key: "" })));
    await scheduleObjectDeletion(
        context,
        kept.map((job: { r2Key?: string }) => job.r2Key),
    );
};

/**
 * Start a new import job. The client must have already uploaded the normalized
 * conversations JSON to the upload route and passes the upload id here.
 *
 * This mutation creates a tracking record and kicks off a workflow that
 * processes conversations server-side.
 */
export const startImportJob = authMutation
    .use(rateLimit("chat-import/start"))
    .input({
        provider: v.union(v.literal("chatgpt"), v.literal("gemini"), v.literal("claude"), v.literal("claude-code"), v.literal("codex"), v.literal("neore")),
        totalConversations: v.number(),
        uploadId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ jobId: v.string() }))
    .mutation(async ({ args: input, ctx }) => {
        const { userId } = ctx.user;

        // The workflow reads this object into the caller's threads and then
        // deletes it, so only an object the caller uploaded may be named: the
        // key is rebuilt under the CALLER's staging prefix from the upload id.
        // Another user's upload id names an object of the caller's that does
        // not exist, and the workflow's read fails the job like any missing
        // file — it never reaches anyone else's. The key is the CHAT key, so a
        // reference-media upload cannot be named here at all; the workflow's read
        // (`steps.ts#processImportFile`) checks the object is chat JSON before it reads.
        if (!isUploadId(input.uploadId)) {
            throw new LunoraError("NOT_FOUND", "Upload not found");
        }

        const r2Key = stagingKeyFor(userId, input.uploadId);

        // Check for existing active import
        const existing = await ctx.db
            .query("chatImportJobs")
            .withIndex("by_user_and_status", (q) => q.eq("userId", userId).eq("status", "processing"))
            .first();

        if (existing) {
            throw new LunoraError("CONFLICT", "An import is already in progress. Please wait for it to complete.");
        }

        await releaseSupersededImportFiles(ctx, userId);

        const jobId = await ctx.db.insert("chatImportJobs", {
            createdAt: ctx.now,
            currentStep: "uploading",
            failedConversations: 0,
            importedConversations: 0,
            progress: 0,
            provider: input.provider,
            r2Key,
            runId: String(ctx.now),
            status: "processing",
            totalConversations: input.totalConversations,
            userId,
        });

        // Schedule the workflow to start immediately
        await ctx.scheduler.runAfter(0, internal.chat_import.workflow_actions.startImportWorkflow, {
            jobId,
            provider: input.provider,
            r2Key,
            runId: String(ctx.now),
            totalConversations: input.totalConversations,
            userId,
        });

        ctx.log.event("chat.start_import_job", { provider: input.provider, totalConversations: input.totalConversations });

        return { jobId };
    });

/**
 * Run a failed import again from the file it kept. It resumes after the
 * conversations already saved, so nothing imported before is imported twice;
 * conversations counted as failed are not retried.
 */
export const restartImportJob = authMutation
    .use(rateLimit("chat-import/start"))
    .input({
        jobId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .mutation(async ({ args: input, ctx }) => {
        const { userId } = ctx.user;
        const jobId = ctx.db.asId("chatImportJobs", input.jobId);
        const job = await ctx.db.get("chatImportJobs", jobId);

        if (!job || job.userId !== userId) {
            throw new LunoraError("NOT_FOUND", "Import job not found");
        }

        if (!isRestartable(job)) {
            throw new LunoraError("CONFLICT", "This import cannot be restarted");
        }

        // Only the newest import is restartable: an older failed one would import an outdated file over the user's later imports.
        const newest = await ctx.db
            .query("chatImportJobs")
            .withIndex("by_user_and_createdAt", (q) => q.eq("userId", userId))
            .order("desc")
            .first();

        if (newest?._id !== job._id) {
            throw new LunoraError("CONFLICT", "Only the most recent import can be restarted");
        }

        const existing = await ctx.db
            .query("chatImportJobs")
            .withIndex("by_user_and_status", (q) => q.eq("userId", userId).eq("status", "processing"))
            .first();

        if (existing) {
            throw new LunoraError("CONFLICT", "An import is already in progress. Please wait for it to complete.");
        }

        // `completedAt` and `errorMessage` go, so the reap scheduled for the failure no longer matches this job.
        // `progress` is the resume point, not the 100 the failed run left behind. `runId` is the new run: the failed run's
        // finalize, if it is redelivered now, no longer matches the job and does nothing.
        const runId = String(ctx.now);

        await patchRow(ctx.db, "chatImportJobs", job, {
            completedAt: undefined,
            currentStep: "processing_conversations",
            errorMessage: undefined,
            progress: resumeProgress(job.importedConversations + (job.failedConversations ?? 0), job.totalConversations),
            runId,
            status: "processing",
        });

        await ctx.scheduler.runAfter(0, internal.chat_import.workflow_actions.startImportWorkflow, {
            jobId,
            provider: job.provider,
            r2Key: job.r2Key ?? "",
            runId,
            totalConversations: job.totalConversations,
            userId,
        });

        ctx.log.event("chat.restart_import_job", { provider: job.provider });

        return null;
    });

/**
 * Cancel an active import job.
 */
export const cancelImportJob = authMutation
    .use(rateLimit("chat-import/start"))
    .input({
        jobId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .mutation(async ({ args: input, ctx }) => {
        const { userId } = ctx.user;
        // `jobId` arrives as a wire string; `asId` is the parse boundary that brands it.
        const jobId = ctx.db.asId("chatImportJobs", input.jobId);
        const job = await ctx.db.get("chatImportJobs", jobId);

        if (!job || job.userId !== userId) {
            throw new LunoraError("NOT_FOUND", "Import job not found");
        }

        if (job.status === "processing") {
            await ctx.db.patch("chatImportJobs", jobId, {
                completedAt: ctx.now,
                errorMessage: "Cancelled by user",
                status: "failed",
            });
        }

        ctx.log.event("chat.cancel_import_job", { cancelled: job.status === "processing" });

        return null;
    });
