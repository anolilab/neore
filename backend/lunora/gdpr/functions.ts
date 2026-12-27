import type { Middleware } from "lunorash/server";
import { LunoraError } from "lunorash/server";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import { getSession } from "../auth/session";
import { authAction, authMutation, authQuery, rateLimit } from "../lib/crpc";
import { toEpochMs } from "../lib/epoch-ms";
import { MAX_LENGTH } from "../lib/validators";
import { emailLocaleOf } from "../email/locale";
import { EXPORT_EXPIRY_MS } from "./constants";
import { assertAccountDeletionAllowed, isAccountDeletionUnderway } from "./deletion-guard";
import { patchRow, withoutUndefined } from "../lib/patch";
import { systemDb } from "../lib/rls/scope";
import { noteShardActivity } from "../lib/shard-housekeeping";
import { scheduleObjectDeletion } from "../lib/storage-cleanup";
import { withDependency } from "../lib/dependency";
import { signedReadUrl } from "../lib/storage-read";

/**
 * An admin acting as the owner starts and downloads no export: it holds the owner's whole account, device-call output
 * and instruction files included. The status stays readable, as the API key list does, since it carries no content or
 * link; cancelling stays open too, as it only withdraws an export.
 *
 * It sits before `rateLimit("gdpr/request")`: a refused call must not spend the owner's quota, and an action's charge
 * commits in its own mutation, so the owner would otherwise meet TOO_MANY_REQUESTS after three refused attempts.
 */
const refuseImpersonation =
    <C extends { user: { impersonatedBy?: string | null } }>(refused: string): Middleware<C, C> =>
    ({ ctx, next }) => {
        if (ctx.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", `${refused} while impersonating`);
        }

        return next();
    };

export const getExportStatus = authQuery.query(async ({ ctx }) => {
    const { userId } = ctx.user;

    const request = await ctx.db
        .query("gdprRequests")
        .withIndex("by_user_and_type", (q) => q.eq("userId", userId).eq("requestType", "export"))
        .order("desc")
        .first();

    return request
        ? {
              _creationTime: request._creationTime,
              _id: request._id,
              completedAt: request.completedAt,
              currentStep: request.currentStep,
              errorMessage: request.errorMessage,
              expiresAt: request.expiresAt,
              hasFile: !!request.storageId,
              hasRevocationsFile: !!request.revocationsStorageId && (request.expiresAt === undefined || request.expiresAt > Date.now()),
              progress: request.progress,
              requestedAt: request.requestedAt,
              requestType: request.requestType,
              status: request.status,
              userEmail: request.userEmail,
              userId: request.userId,
          }
        : null;
});

/** The five states a `gdprRequests` row can be in. */
const vGdprRequestStatus = v.union(v.literal("pending"), v.literal("processing"), v.literal("completed"), v.literal("failed"), v.literal("cancelled"));

/**
 * Native `v.*`, not `v.from(zod)` — codegen infers the reference's return type
 * from the handler, and it cannot see through the zod wrapper, so the previous
 * validator generated `unknown`.
 *
 * The zod version carried `.passthrough()`, but the handler projects an explicit
 * field list (it does NOT spread the row), so nothing was passing through:
 * `downloadUrl`, `expiresAt`, `storageId` and `workflowId` are on the row and
 * deliberately absent from the response. Note this query — unlike its sibling
 * `getGdprStatus` — does NOT return `expiresAt`/`hasFile`.
 */
export const getDeletionStatus = authQuery
    .output(
        v.union(
            v.null(),
            v.object({
                _creationTime: v.number(),
                _id: v.id("gdprRequests"),
                completedAt: v.union(v.number(), v.null()),
                currentStep: v.union(v.string(), v.null()),
                errorMessage: v.union(v.string(), v.null()),
                progress: v.union(v.number(), v.null()),
                requestedAt: v.number(),
                requestType: v.literal("deletion"),
                status: vGdprRequestStatus,
                userEmail: v.string(),
                userId: v.string(),
            }),
        ),
    )
    .query(async ({ ctx }) => {
        const { userId } = ctx.user;

        const request = await ctx.db
            .query("gdprRequests")
            .withIndex("by_user_and_type", (q) => q.eq("userId", userId).eq("requestType", "deletion"))
            .order("desc")
            .first();

        return request
            ? {
                  _creationTime: request._creationTime,
                  _id: request._id,
                  completedAt: request.completedAt ?? null,
                  currentStep: request.currentStep ?? null,
                  errorMessage: request.errorMessage ?? null,
                  progress: request.progress ?? null,
                  requestedAt: request.requestedAt,
                  requestType: "deletion" as const,
                  status: request.status,
                  userEmail: request.userEmail,
                  userId: request.userId,
              }
            : null;
    });

// `profile.createdAt` is the account's own creation time, read from its `user`
// row. The query returns no response-time value, so its result depends only on
// stored data.
export const getDataAccessSummary = authQuery
    .output(
        v.object({
            dataSummary: v.object({
                files: v.number(),
                gdprRequests: v.number(),
                hasSettings: v.boolean(),
                prompts: v.number(),
            }),
            profile: v.object({
                createdAt: v.number(),
                email: v.string(),
                emailVerified: v.boolean(),
                name: v.string(),
            }),
        }),
    )
    .query(async ({ ctx }) => {
        const { email: userEmail, name: username, userId } = ctx.user;

        // OPTIMIZED: Use .count() instead of .take(10000).length for 100x speedup
        const [filesCount, promptsCount, hasSettings] = await Promise.all([
            // The caller's own rows — what the owner policies admit; `count()` cannot run behind them.
            systemDb(ctx).files.count({ userId }),
            systemDb(ctx).prompts.count({ userId }),
            ctx.db
                .query("userSettings")
                .withIndex("by_userId", (q) => q.eq("userId", userId))
                .first()
                .then((r) => !!r),
        ]);

        const gdprRequests = await ctx.db
            .query("gdprRequests")
            .withIndex("by_user_and_type", (q) => q.eq("userId", userId))
            .collect();

        const account = await ctx.db.user.findFirst({ where: { _id: ctx.db.asId("user", userId) } });

        if (!account) {
            throw new LunoraError("NOT_FOUND", "Account not found");
        }

        return {
            dataSummary: {
                files: filesCount,
                gdprRequests: gdprRequests.length,
                hasSettings,
                prompts: promptsCount,
            },
            profile: {
                // better-auth stores this as an ISO string; the output declares epoch milliseconds.
                createdAt: toEpochMs(account.createdAt),
                email: userEmail ?? "",
                emailVerified: !!userEmail,
                name: username ?? "",
            },
        };
    });

/**
 * One side of `getGdprStatus`, parameterised by which request kind it describes
 * so the `requestType` literal stays correlated with the key it hangs off —
 * `deletion` is never `"export"` and vice versa.
 *
 * This is `getDeletionStatus`'s shape PLUS `expiresAt` and `hasFile`; the two
 * queries project different subsets of the same row and always have.
 * `hasFile` is `!!row.storageId` — the storage id itself is never sent.
 */
const vGdprRequestSummary = <T extends "deletion" | "export">(requestType: T) =>
    v.object({
        _creationTime: v.number(),
        _id: v.id("gdprRequests"),
        completedAt: v.union(v.number(), v.null()),
        currentStep: v.union(v.string(), v.null()),
        errorMessage: v.union(v.string(), v.null()),
        expiresAt: v.union(v.number(), v.null()),
        hasFile: v.boolean(),
        // The export's second file, the removed callback hosts (`getExportRevocationsDownloadUrl`).
        hasRevocationsFile: v.boolean(),
        progress: v.union(v.number(), v.null()),
        requestedAt: v.number(),
        requestType: v.literal(requestType),
        status: vGdprRequestStatus,
        userEmail: v.string(),
        userId: v.string(),
    });

export const getGdprStatus = authQuery
    .output(
        v.from(
            v.object({
                deletion: v.union(v.null(), vGdprRequestSummary("deletion")),
                export: v.union(v.null(), vGdprRequestSummary("export")),
            }),
        ),
    )
    .query(async ({ ctx }) => {
        const { userId } = ctx.user;

        const [exportRequest, deletionRequest] = await Promise.all([
            ctx.db
                .query("gdprRequests")
                .withIndex("by_user_and_type", (q) => q.eq("userId", userId).eq("requestType", "export"))
                .order("desc")
                .first(),
            ctx.db
                .query("gdprRequests")
                .withIndex("by_user_and_type", (q) => q.eq("userId", userId).eq("requestType", "deletion"))
                .order("desc")
                .first(),
        ]);

        const formatRequest = <T extends "export" | "deletion">(request: typeof exportRequest, type: T) =>
            request
                ? {
                      _creationTime: request._creationTime,
                      _id: request._id,
                      completedAt: request.completedAt ?? null,
                      currentStep: request.currentStep ?? null,
                      errorMessage: request.errorMessage ?? null,
                      expiresAt: request.expiresAt ?? null,
                      hasFile: !!request.storageId,
                      hasRevocationsFile: !!request.revocationsStorageId && (request.expiresAt === undefined || request.expiresAt > Date.now()),
                      progress: request.progress ?? null,
                      requestedAt: request.requestedAt,
                      requestType: type,
                      status: request.status,
                      userEmail: request.userEmail,
                      userId: request.userId,
                  }
                : null;

        return {
            deletion: formatRequest(deletionRequest, "deletion"),
            export: formatRequest(exportRequest, "export"),
        };
    });

export const requestDataExport = authMutation
    .use(refuseImpersonation("A data export cannot be requested"))
    .use(rateLimit("gdpr/request"))
    .mutation(async ({ ctx }) => {
        const { userId } = ctx.user;
        const userEmail = ctx.user.email || "";

        const existingRequest = await ctx.db
            .query("gdprRequests")
            .withIndex("by_user_and_type", (q) => q.eq("userId", userId).eq("requestType", "export"))
            .order("desc")
            .first();

        if (existingRequest && (existingRequest.status === "pending" || existingRequest.status === "processing")) {
            throw new LunoraError("TOO_MANY_REQUESTS", "An export is already in progress");
        }

        // Create request record
        const requestId = await ctx.db.insert("gdprRequests", {
            requestedAt: ctx.now,
            requestType: "export",
            status: "pending",
            userEmail,
            userId,
        });

        // Its expiry and timeout are swept on this shard (`lib/shard-housekeeping.ts`).
        await noteShardActivity(ctx, userId);

        await ctx.scheduler.runAfter(0, internal.gdpr.workflow_actions.startExportWorkflow, {
            requestId,
            userEmail,
            userId,
        });

        // Log audit (lightweight operation)
        await ctx.db.insert("gdprAuditLog", {
            action: "export_requested",
            details: JSON.stringify({ requestId }),
            performedBy: userId,
            timestamp: ctx.now,
            userId,
        });

        ctx.log.event("gdpr.request_data_export", { requestType: "export" });

        return { requestId };
    });

export const requestAccountDeletion = authMutation.use(rateLimit("gdpr/request")).mutation(async ({ ctx }) => {
    const { userId } = ctx.user;

    // Fresh, non-impersonated session only — see `deletion-guard.ts`.
    assertAccountDeletionAllowed(await getSession(ctx));

    const userEmail = ctx.user.email || "";

    const existingRequest = await ctx.db
        .query("gdprRequests")
        .withIndex("by_user_and_type", (q) => q.eq("userId", userId).eq("requestType", "deletion"))
        .order("desc")
        .first();

    if (existingRequest && (existingRequest.status === "pending" || existingRequest.status === "processing")) {
        throw new LunoraError("TOO_MANY_REQUESTS", "A deletion request is already in progress");
    }

    // The confirmation is mailed after the settings are gone: the language is kept on the request, and cleared with the address.
    const settings = await ctx.db.userSettings.findFirst({ where: { userId } });
    const language = emailLocaleOf(settings?.appLanguage);
    const requestId = await ctx.db.insert("gdprRequests", {
        requestedAt: ctx.now,
        requestType: "deletion",
        status: "pending",
        userEmail,
        userId,
        ...(language && { userLanguage: language }),
    });

    // Its expiry and timeout are swept on this shard (`lib/shard-housekeeping.ts`).
    await noteShardActivity(ctx, userId);

    await ctx.scheduler.runAfter(0, internal.gdpr.workflow_actions.startDeletionWorkflow, {
        requestId,
        userEmail,
        ...(language && { userLanguage: language }),
        userId,
    });

    await ctx.db.insert("gdprAuditLog", {
        action: "deletion_requested",
        details: JSON.stringify({ requestId }),
        performedBy: userId,
        timestamp: ctx.now,
        userId,
    });

    ctx.log.event("gdpr.request_account_deletion", { requestType: "deletion" });

    return { requestId };
});

/** Whether the account is being erased or has been, for the sign-in that must then be refused (`auth/deletion-sign-in-guard.ts`). */
export const isDeletionUnderwayFor = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args: { userId }, ctx }) => await isAccountDeletionUnderway(ctx, userId));

/**
 * The page asked for the download on behalf of one account (`expectedUserId`); a session that has since become another account's must not
 * be handed that account's export under the first one's page. Refused when the two differ; an absent id asks nothing.
 */
const refuseOtherAccount = (userId: string, expectedUserId: string | undefined): void => {
    if (expectedUserId !== undefined && expectedUserId !== userId) {
        throw new LunoraError("FORBIDDEN", "This export belongs to another account than the one that asked for it");
    }
};

export const getExportDownloadUrl = authAction
    .use(refuseImpersonation("A data export cannot be downloaded"))
    .use(rateLimit("gdpr/request"))
    .input({ expectedUserId: v.optional(v.string().max(MAX_LENGTH.id)) })
    .output(v.object({ expiresAt: v.union(v.number(), v.null()), url: v.string() }))
    .action(async ({ args: { expectedUserId }, ctx }) => {
        const { userId } = ctx.user;

        refuseOtherAccount(userId, expectedUserId);

        const request = await ctx.runQuery(internal.gdpr.functions.getExportRequest, { userId });

        if (!request) {
            throw new LunoraError("NOT_FOUND", "No export request found");
        }

        if (request.status !== "completed") {
            throw new LunoraError("BAD_REQUEST", `Export is not ready (status: ${request.status}, step: ${request.currentStep || "unknown"})`);
        }

        if (!request.storageId) {
            throw new LunoraError("NOT_FOUND", "Export file was not generated. Please try requesting a new export.");
        }

        // The stored object can outlive the export until the expiry sweep deletes it, so the link must not.
        const secondsLeft = request.expiresAt ? Math.floor((request.expiresAt - Date.now()) / 1000) : Infinity;

        if (secondsLeft < 1) {
            throw new LunoraError("BAD_REQUEST", "Export has expired");
        }

        const { storageId } = request;
        const url = await withDependency("file storage", () => signedReadUrl(ctx.storage, String(storageId), Math.min(3600, secondsLeft)));

        if (!url) {
            throw new LunoraError("INTERNAL_SERVER_ERROR", "Failed to generate download URL. Please try again.");
        }

        await ctx.runMutation(internal.gdpr.functions.logAudit, {
            action: "export_downloaded",
            details: JSON.stringify({ requestId: request._id }),
            performedBy: userId,
            userId,
        });

        ctx.log.event("gdpr.get_export_download_url", { hasExpiry: Boolean(request.expiresAt) });

        return { expiresAt: request.expiresAt ?? null, url };
    });

/**
 * A link to the export's second file, the removed callback hosts, under the same rules as the main file's (`getExportDownloadUrl`): the
 * export is completed and has not expired, and the link is short-lived. Its own rate bucket: a download must not spend the quota of the
 * export request or the account deletion (`gdpr/request`). `null` when the export has no such file (one made before it).
 */
export const getExportRevocationsDownloadUrl = authAction
    .use(refuseImpersonation("A data export cannot be downloaded"))
    .use(rateLimit("gdpr/download"))
    .input({ expectedUserId: v.optional(v.string().max(MAX_LENGTH.id)) })
    .output(v.object({ expiresAt: v.union(v.number(), v.null()), url: v.union(v.string(), v.null()) }))
    .action(async ({ args: { expectedUserId }, ctx }) => {
        const { userId } = ctx.user;

        refuseOtherAccount(userId, expectedUserId);
        const request = await ctx.runQuery(internal.gdpr.functions.getExportRequest, { userId });

        if (!request || request.status !== "completed") {
            throw new LunoraError("NOT_FOUND", "No finished export found");
        }

        if (!request.revocationsStorageId) {
            return { expiresAt: request.expiresAt ?? null, url: null };
        }

        const secondsLeft = request.expiresAt ? Math.floor((request.expiresAt - Date.now()) / 1000) : Infinity;

        if (secondsLeft < 1) {
            throw new LunoraError("BAD_REQUEST", "Export has expired");
        }

        const { revocationsStorageId } = request;
        const url = await withDependency("file storage", () => signedReadUrl(ctx.storage, String(revocationsStorageId), Math.min(3600, secondsLeft)));

        if (!url) {
            throw new LunoraError("INTERNAL_SERVER_ERROR", "Failed to generate download URL. Please try again.");
        }

        await ctx.runMutation(internal.gdpr.functions.logAudit, {
            action: "export_revocations_downloaded",
            details: JSON.stringify({ requestId: request._id }),
            performedBy: userId,
            userId,
        });

        ctx.log.event("gdpr.get_export_revocations_download_url", { hasExpiry: Boolean(request.expiresAt) });

        return { expiresAt: request.expiresAt ?? null, url };
    });

export const getExportRequest = internalQuery.input({ userId: v.string() }).query(
    async ({ args: { userId }, ctx: context }) =>
        await context.db
            .query("gdprRequests")
            .withIndex("by_user_and_type", (q) => q.eq("userId", userId).eq("requestType", "export"))
            .order("desc")
            .first(),
);

/**
 * Drops an expired export's reference to its removed-host file after the object is gone, and the expiry with it once nothing else is
 * left to delete. Only the reference that was deleted is cleared, on a completed request past its expiry.
 */
export const clearExpiredRevocationsReference = internalMutation
    .input({ requestId: v.id("gdprRequests"), revocationsStorageId: v.string() })
    .output(v.null())
    .mutation(async ({ args: { requestId, revocationsStorageId }, ctx: context }) => {
        const request = await context.db.get("gdprRequests", requestId);

        if (!request || request.status !== "completed" || request.revocationsStorageId !== revocationsStorageId) {
            return null;
        }

        if (request.expiresAt === undefined || request.expiresAt >= context.now) {
            return null;
        }

        await patchRow(context.db, "gdprRequests", request, { expiresAt: undefined, revocationsStorageId: undefined });

        return null;
    });

export const getRequestById = internalQuery
    .input({ requestId: v.id("gdprRequests") })
    .query(async ({ args: { requestId }, ctx: context }) => await context.db.get("gdprRequests", requestId));

export const logAudit = internalMutation
    .input({
        action: v.string(),
        details: v.string(),
        performedBy: v.string(),
        userId: v.string(),
    })
    .output(v.null())
    .mutation(async ({ args, ctx: context }) => {
        await context.db.insert("gdprAuditLog", {
            action: args.action,
            details: args.details,
            performedBy: args.performedBy,
            timestamp: context.now,
            userId: args.userId,
        });

        return null;
    });

export const cancelStuckExport = authMutation.use(rateLimit("gdpr/request")).mutation(async ({ ctx }) => {
    const { userId } = ctx.user;

    const request = await ctx.db
        .query("gdprRequests")
        .withIndex("by_user_and_type", (q) => q.eq("userId", userId).eq("requestType", "export"))
        .order("desc")
        .first();

    if (request && (request.status === "pending" || request.status === "processing")) {
        await ctx.db.patch("gdprRequests", request._id, { status: "cancelled" });
        await ctx.db.insert("gdprAuditLog", {
            action: "export_cancelled",
            details: JSON.stringify({ action: "cancelled", requestId: request._id }),
            performedBy: userId,
            timestamp: ctx.now,
            userId,
        });

        ctx.log.event("gdpr.cancel_stuck_export", { cancelled: true });
    }
});

const vRequestStatus = v.union(v.literal("pending"), v.literal("processing"), v.literal("completed"), v.literal("failed"), v.literal("cancelled"));

/**
 * `fromStatus`, when given, makes the write conditional: it applies only while the request is still
 * in one of those statuses, so a write that computed its outcome earlier cannot overwrite a request
 * another path (a scheduled retry) has since completed or cancelled. It answers `false` when it did
 * not apply, `true` otherwise.
 */
export const updateRequestProgress = internalMutation
    .input({
        currentStep: v.optional(v.string()),
        downloadUrl: v.optional(v.string()),
        errorMessage: v.optional(v.string()),
        fromStatus: v.optional(v.array(vRequestStatus)),
        progress: v.optional(v.number()),
        requestId: v.id("gdprRequests"),
        // The export's second file, the removed callback hosts.
        revocationsStorageId: v.optional(v.id("_storage")),
        status: v.optional(vRequestStatus),
        storageId: v.optional(v.id("_storage")),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx: context }) => {
        const { fromStatus, requestId, ...updates } = args;
        const current = await context.db.get("gdprRequests", requestId);

        // A completed export is final: a replayed progress write must not move it back, or its download is refused while it reads processing.
        if (current?.requestType === "export" && current.status === "completed" && updates.status !== "completed") {
            return false;
        }

        if (fromStatus !== undefined && (current === null || !fromStatus.includes(current.status))) {
            // A refused write that names a stored file would orphan it once the request is cancelled or failed, so that file is deleted. A
            // completed request holds its file: a refused write there names the file it keeps, and nothing is deleted.
            if (current?.status !== "completed") {
                const refused = [updates.storageId, updates.revocationsStorageId].filter((id) => id !== undefined);

                if (refused.length > 0) {
                    await scheduleObjectDeletion(context, refused);
                }
            }

            return false;
        }

        const patch: Partial<Doc<"gdprRequests">> = {};

        if (updates.status !== undefined) {
            patch.status = updates.status;
        }

        if (updates.currentStep !== undefined) {
            patch.currentStep = updates.currentStep;
        }

        // A request in flight never goes back: a successor run of the workflow starts from the top and writes the early steps' values again,
        // and the percentage the owner sees must not fall. A request that was failed and is started over (`status` not `processing`) restarts.
        if (updates.progress !== undefined && !(current?.status === "processing" && (current.progress ?? 0) > updates.progress)) {
            patch.progress = updates.progress;
        }

        if (updates.storageId !== undefined) {
            patch.storageId = updates.storageId;
        }

        if (updates.revocationsStorageId !== undefined) {
            patch.revocationsStorageId = updates.revocationsStorageId;
        }

        if (updates.downloadUrl !== undefined) {
            patch.downloadUrl = updates.downloadUrl;
        }

        if (updates.errorMessage !== undefined) {
            patch.errorMessage = updates.errorMessage;
        }

        // A replayed completion keeps the time the export first completed: its download window starts there.
        if (updates.status === "completed" && current?.status !== "completed") {
            patch.completedAt = context.now;
            patch.expiresAt = context.now + EXPORT_EXPIRY_MS;
        }

        await context.db.patch("gdprRequests", requestId, withoutUndefined(patch));

        return true;
    });
