/**
 * Admin Cleanup Functions
 *
 * Backend functions for the admin cleanup dashboard.
 * Allows admins to preview and execute bulk removal of inactive anonymous users.
 *
 * All public functions require admin role.
 */
import { env } from "cloudflare:workers";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import { adminAction, adminMutation, adminQuery, rateLimit } from "../lib/crpc";
import { withoutUndefined } from "../lib/patch";
import { beginCleanupLease, CLEANUP_LIVE_MS, heartbeatCleanupMarker, keepCleanupMarker, markCleanupDeletionBegun } from "../lib/account-moves";
import { cascadeDeleteUserNow } from "../auth/hooks";
import { deleteEventWebhookHostsOf } from "../auth/gdpr";
import { callOnShard } from "../lib/cross-shard";
import { decryptKey, encryptKey } from "../lib/encryption";
import { guestRetryIdentifier } from "../lib/guest-merge-hand-over";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { isShardRoutingEnabled } from "../lib/shard-namespace";
import { MAX_LENGTH } from "../lib/validators";
import {
    addMessageRow,
    addThreadRow,
    approxRowBytes,
    type BreakdownEntry,
    type CensusCursor,
    classifyThread,
    FOOTPRINT_PAGE_SIZE,
    finishCurrentThread,
    forCursor,
    keepTop,
    knownClassFor,
    largestRowsOf,
    LARGEST_SHARD_COUNT,
    LARGEST_THREAD_COUNT,
    mergeBreakdowns,
    withRootShard,
    type FootprintState,
    MAX_SHARD_CALLS_PER_ACTION,
    type PendingShard,
    rootOnlyCensus,
    type ScanEntry,
    type ThreadClass,
    SHARDS_PER_CALL,
    startCensus,
    startFootprint,
    runScanRounds,
    willRetry,
} from "./shard-footprint-logic";

const DEFAULT_THRESHOLD_DAYS = 30;
const DEFAULT_BATCH_SIZE = 100;

// =============================================================================
// Config
// =============================================================================

/**
 * Get current cleanup configuration.
 * Returns defaults if no config document exists yet.
 */
export const getCleanupConfig = adminQuery
    .output(v.object({ batchSize: v.number(), isEnabled: v.boolean(), thresholdDays: v.number() }))
    .query(async ({ ctx }) => {
        const config = await ctx.db.cleanupConfigs.findFirst({});

        return {
            batchSize: config?.batchSize ?? DEFAULT_BATCH_SIZE,
            isEnabled: config?.isEnabled ?? false,
            thresholdDays: config?.thresholdDays ?? DEFAULT_THRESHOLD_DAYS,
        };
    });

/**
 * Update cleanup configuration.
 * Creates a config document if none exists.
 */
export const updateCleanupConfig = adminMutation
    .use(rateLimit("admin/write"))
    .input({
        batchSize: v.optional(v.number()),
        isEnabled: v.optional(v.boolean()),
        thresholdDays: v.optional(v.number()),
    })
    .mutation(async ({ args: input, ctx }) => {
        const existing = await ctx.db.cleanupConfigs.findFirst({});

        if (existing) {
            const patch: Partial<Doc<"cleanupConfigs">> = {};

            if (input.thresholdDays !== undefined) {
                patch["thresholdDays"] = input.thresholdDays;
            }

            if (input.batchSize !== undefined) {
                patch["batchSize"] = input.batchSize;
            }

            if (input.isEnabled !== undefined) {
                patch["isEnabled"] = input.isEnabled;
            }

            await ctx.db.patch("cleanupConfigs", existing._id, withoutUndefined(patch));
        } else {
            await ctx.db.insert("cleanupConfigs", {
                batchSize: input.batchSize ?? DEFAULT_BATCH_SIZE,
                isEnabled: input.isEnabled ?? false,
                thresholdDays: input.thresholdDays ?? DEFAULT_THRESHOLD_DAYS,
            });
        }

        ctx.log.event("admin.update_cleanup_config", { created: !existing, isEnabled: input.isEnabled });

        return null;
    });

// =============================================================================
// Preview
// =============================================================================

/**
 * Preview how many anonymous users are eligible for cleanup.
 * Does not delete anything.
 */
export const previewCleanup = adminQuery
    .input({ now: v.number() })
    .output(v.object({ eligibleCount: v.number(), thresholdDays: v.number() }))
    .query(async ({ args, ctx }) => {
        const config = await ctx.db.cleanupConfigs.findFirst({});
        const thresholdDays = config?.thresholdDays ?? DEFAULT_THRESHOLD_DAYS;
        const cutoff = args.now - thresholdDays * 24 * 60 * 60 * 1000;

        // A count, not a page: the preview only reports how many rows the cleanup
        // would touch, and a capped read would report the cap instead of the truth.
        const eligibleCount = await ctx.db.user.count({ isAnonymous: true, updatedAt: { lt: cutoff } });

        return { eligibleCount, thresholdDays };
    });

// =============================================================================
// Execute
// =============================================================================

/**
 * Execute cleanup of inactive anonymous users.
 * Processes up to `batchSize` users per run.
 * In dry-run mode returns counts without deleting.
 */
export const executeCleanup = adminAction
    .use(rateLimit("admin/cleanup"))
    .input({
        // Native validator rather than `v.from(z.boolean().default(false))`:
        // codegen reads `v.*` directly, and an absent boolean is already falsy at
        // both use sites below, so the zod default was doing nothing the optional
        // does not.
        dryRun: v.optional(v.boolean()),
    })
    .output(v.object({ deletedCount: v.number(), durationMs: v.number(), eligibleCount: v.number() }))
    .action(async ({ args: input, ctx }) => {
        const start = Date.now();

        const config = await ctx.runQuery(internal.admin.cleanup.getCleanupConfigInternal, {});
        const budget = { calls: CLEANUP_CALLS_PER_ACTION };
        let eligibleCount = 0;
        let deletedCount = 0;
        let cursor: string | undefined;

        // A page of guests at a time. A guest the cleanup keeps (a merge is moving it, a marker is left, a budget ran out) does not count as
        // progress: when a whole page is kept, the next page is read, so guests that are always refused do not block the ones behind them.
        for (let page = 0; page < MAX_ELIGIBLE_PAGES; page += 1) {
            const eligible = await ctx.runQuery(internal.admin.cleanup.getEligibleUsers, {
                ...(cursor !== undefined && { cursor }),
                limit: config.batchSize,
                now: start,
                thresholdMs: config.thresholdDays * 24 * 60 * 60 * 1000,
            });

            eligibleCount += eligible.users.length;

            if (input.dryRun) {
                break;
            }

            const results = await Promise.allSettled(eligible.users.map(async (user) => await eraseGuest(user._id as Id<"user">, budget)));
            let progressed = false;

            for (const result of results) {
                if (result.status === "fulfilled") {
                    if (result.value === "deleted") {
                        deletedCount += 1;
                    }

                    progressed ||= result.value === "deleted";
                } else {
                    // A guest that fails does not stop the page: the next page is read when none was deleted.
                    console.error("Cleanup: failed to delete user:", result.reason);
                }
            }

            if (progressed || eligible.cursor === null) {
                break;
            }

            cursor = eligible.cursor;
        }

        const durationMs = Date.now() - start;

        await ctx.runMutation(internal.admin.cleanup.writeCleanupLog, {
            deletedCount,
            durationMs,
            eligibleCount,
            mode: input.dryRun ? "dry_run" : "execute",
            runAt: Date.now(),
            triggeredBy: ctx.user.userId,
        });

        ctx.log.event("admin.execute_cleanup", {
            deletedCount,
            dryRun: input.dryRun === true,
            durationMs,
            eligibleCount,
        });

        return { deletedCount, durationMs, eligibleCount };
    });

// =============================================================================
// Logs
// =============================================================================

/**
 * List cleanup run history, newest first.
 */
export const listCleanupLogs = adminQuery
    .input({
        cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
        // The bound is applied in the handler, and stays there. Codegen sees
        // through `v.from` since cli@176, so the original reason is gone —
        // but moving the bound to the boundary would change behaviour, not just
        // location: the handler CLAMPS with `Math.min(100, Math.max(1, …))`,
        // whereas a boundary check REJECTS. `limit: 500` would go from returning
        // 100 rows to a validation error for every existing caller.
        limit: v.optional(v.number()),
    })
    .output(
        v.object({
            continueCursor: v.optional(v.union(v.string(), v.null())),
            isDone: v.boolean(),
            logs: v.array(
                v.object({
                    _creationTime: v.number(),
                    _id: v.string(),
                    deletedCount: v.number(),
                    durationMs: v.number(),
                    eligibleCount: v.number(),
                    mode: v.union(v.literal("dry_run"), v.literal("execute")),
                    runAt: v.number(),
                    triggeredBy: v.string(),
                }),
            ),
        }),
    )
    .query(async ({ args: input, ctx }) => {
        const result = await ctx.db.cleanupLogs.findMany({
            cursor: input.cursor ?? null,
            limit: Math.min(100, Math.max(1, input.limit ?? 20)),
            orderBy: [{ runAt: "desc" }],
        });

        return {
            continueCursor: result.continueCursor,
            isDone: result.isDone,
            logs: result.page.map((log) => {
                return {
                    ...log,
                    _id: log._id as string,
                    mode: log.mode as "dry_run" | "execute",
                };
            }),
        };
    });

// =============================================================================
// Internal helpers (called from executeCleanup action)
// =============================================================================

export const getCleanupConfigInternal = internalQuery
    .input({})
    .output(
        v.object({
            batchSize: v.number(),
            isEnabled: v.boolean(),
            thresholdDays: v.number(),
        }),
    )
    .query(async ({ ctx }) => {
        const config = await ctx.db.cleanupConfigs.findFirst({});

        return {
            batchSize: config?.batchSize ?? DEFAULT_BATCH_SIZE,
            isEnabled: config?.isEnabled ?? false,
            thresholdDays: config?.thresholdDays ?? DEFAULT_THRESHOLD_DAYS,
        };
    });

/** `now` comes from the action that calls this; a query must not read the clock. */
export const getEligibleUsers = internalQuery
    .input({ cursor: v.optional(v.string()), limit: v.number(), now: v.number(), thresholdMs: v.number() })
    .query(async ({ args: { cursor, limit, now, thresholdMs }, ctx }) => {
        const cutoff = now - thresholdMs;
        const result = await ctx.db.user.findMany({ cursor: cursor ?? null, limit, where: { isAnonymous: true, updatedAt: { lt: cutoff } } });

        return { cursor: result.isDone ? null : (result.continueCursor ?? null), users: result.page };
    });

/**
 * Takes the account's erasing marker for one cleanup run (`lib/account-moves.ts#beginCleanupLease`), unless a live guest merge is moving
 * it or an erasing marker is already there. Check and marker are one transaction. Run on the account's shard.
 */
export const beginCleanupErasure = internalMutation
    .input({ runId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ deletionBegun: v.boolean(), started: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        // A guest whose hand-over failed has a retry record until it lapses or the retry succeeds (`lib/guest-merge-hand-over.ts`): kept.
        const { page } = await ctx.db.verification.findMany({ consistency: "primary", where: { identifier: guestRetryIdentifier(args.userId) } });

        if (page.some((row) => new Date(row.expiresAt).getTime() > ctx.now)) {
            return { deletionBegun: false, started: false };
        }

        return await beginCleanupLease(ctx, args.userId, args.runId, ctx.now);
    });

/** Records on this run's marker that the pass has begun to delete the guest (`lib/account-moves.ts#markCleanupDeletionBegun`). */
export const cleanupBeginDeleting = internalMutation
    .input({ runId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ held: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        return { held: await markCleanupDeletionBegun(ctx, args.userId, args.runId, ctx.now) };
    });

/**
 * Refreshes this run's erasing marker (`lib/account-moves.ts#heartbeatCleanupMarker`), so the orphan sweep leaves a long run's marker alone,
 * and says whether the run still holds it.
 */
export const heartbeatCleanupErasure = internalMutation
    .input({ runId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ held: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        return { held: await heartbeatCleanupMarker(ctx, args.userId, args.runId, ctx.now) };
    });

/** Keeps this run's erasing marker for the next pass (`lib/account-moves.ts#keepCleanupMarker`): the guest is partly deleted. */
export const cleanupKeepMarker = internalMutation
    .input({ runId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ kept: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        return { kept: await keepCleanupMarker(ctx, args.userId, args.runId, ctx.now) };
    });

/**
 * What of a guest's chat data is left once its thread rows are gone, found by the user alone: its pins. A thread's other leftovers (streams,
 * summaries, grants) are keyed by a thread the guest no longer has, and the delete's own chain finishes them.
 */
export const userChatLeftovers = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ pins: v.boolean() }))
    .query(async ({ args, ctx }) => {
        const pin = await ctx.db.threadPins.findFirst({ consistency: "primary", where: { userId: args.userId } });

        return { pins: pin !== null && pin !== undefined };
    });

/**
 * The cleanup's destructive steps on the account's shard. Each is one call that checks the run still holds its erasing marker (and renews
 * it) and then does its work: a run an admin cleared, or whose marker is another run's, finds `held: false` and changes nothing.
 */
export const cleanupEraseHosts = internalMutation
    .input({ runId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean(), held: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        if (!(await heartbeatCleanupMarker(ctx, args.userId, args.runId, ctx.now))) {
            return { hasMore: false, held: false };
        }

        return { ...(await deleteEventWebhookHostsOf(ctx, args.userId)), held: true };
    });

export const cleanupCascadeDelete = internalMutation
    .input({ runId: v.string().max(MAX_LENGTH.id), userId: v.id("user") })
    .output(v.object({ held: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        if (!(await heartbeatCleanupMarker(ctx, args.userId, args.runId, ctx.now))) {
            return { held: false };
        }

        await cascadeDeleteUserNow(ctx, args.userId);

        return { held: true };
    });

export const cleanupDeleteUserRecord = internalMutation
    .input({ runId: v.string().max(MAX_LENGTH.id), userId: v.id("user") })
    .output(v.object({ held: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        if (!(await heartbeatCleanupMarker(ctx, args.userId, args.runId, ctx.now))) {
            return { held: false };
        }

        await ctx.db.delete("user", args.userId);

        return { held: true };
    });

/**
 * Clears the cleanup run's erasing marker of one named account, and nothing else: another kind of marker, the account deletion's erasing
 * marker, or another account's, stays. For a cleanup run that crashed and left the account refused to every later run
 * (`lib/account-moves.ts#beginCleanupLease`). A marker whose run showed a sign of life within {@link CLEANUP_LIVE_MS} is left (`live`): that
 * run is still working, and clearing its marker would let it and another run act on the account together. A marker with `deletionBegunAt`
 * set is left too, however old: it records that the guest's data is partly erased, and without it a later merge would copy what is left.
 */
/** The run id a cleared marker carries for the instant between its conditional take and its delete: no run has it. */
const CLEARED_RUN = "cleared-by-admin";

export const clearCleanupMarker = adminMutation
    .use(rateLimit("admin/write"))
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cleared: v.number(), live: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const { page } = await ctx.db.accountMoves.findMany({ consistency: "primary", where: { userId: args.userId } });
        let cleared = 0;
        let live = 0;

        for (const row of page) {
            // Only a cleanup run's marker (it names its run): the account deletion's marker has no `leaseId` and is its workflow's to end.
            if (row.kind !== "erasing" || row.leaseId === undefined || row.leaseId === null) {
                continue;
            }

            // A marker whose run had begun to delete the guest is the only record that the guest's data is partly gone, which a later merge
            // reads to refuse copying the rest: it is counted with the refused (`live`) and kept, for the next cleanup pass to take on.
            if (typeof row.deletionBegunAt === "number" || ctx.now - row.createdAt < CLEANUP_LIVE_MS) {
                live += 1;

                continue;
            }

            // Taken in one conditional write on what was read (the run id and the heartbeat time), then deleted: a heartbeat that refreshed the
            // marker in between changes the time, the write does not apply, and the marker stays. A run that finds its marker taken sees no
            // run id of its own any more, and stops.
            const taken = await ctx.db.patchIf("accountMoves", row._id, {
                patch: { leaseId: CLEARED_RUN },
                where: { createdAt: row.createdAt, leaseId: row.leaseId },
            });

            if (!taken.applied) {
                live += 1;

                continue;
            }

            await ctx.db.delete("accountMoves", row._id);
            cleared += 1;
        }

        ctx.log.event("admin.clear_cleanup_marker", { cleared, live });

        return { cleared, live };
    });

/** Pages of eligible guests one cleanup action reads at most, when every guest of a page is kept. */
const MAX_ELIGIBLE_PAGES = 5;

/**
 * Cross-shard calls (each a Worker subrequest) one cleanup action makes in all, counted for every call a guest costs, not for the host
 * batches alone. A guest reserves what it needs before it touches anything it cannot undo, so a pass past the budget keeps the guest whole.
 */
const CLEANUP_CALLS_PER_ACTION = 600;

// Every cross-shard call a pass makes is reserved before it is made: the base (the marker, the thread read, the row count, two spare), then
// for the threads a guard and a delete each plus one for the release when the pass ends there, or for a pass that finishes the host batches,
// the tail (the check read, the cascade, the record, the release and its retries). The rest of the invocation's subrequests (the config, the
// eligible-guest reads, the log) fit in the 400 this leaves under a Worker's 1,000.

/** The calls every guest starts with: the marker, the thread read, a first host batch and a heartbeat. Refunded when the guest is skipped. */
const GUEST_BASE_CALLS = 5;

/** The calls after the threads: the cascade, the record, and the marker's release with its retries. */
const GUEST_TAIL_CALLS = 10;

/** Rows of each table one host batch erases (`gdpr/batch.ts#BATCH`). */
const HOST_BATCH_ROWS = 100;

/** Threads one pass reads at most, whatever the budget: a read page. */
const MAX_THREADS_READ = 300;

/** Host batches (each a call, 100 hosts and 100 revocations) one account takes at most. */
const MAX_HOST_CALLS_PER_ACCOUNT = 200;

/** Tries to release the erasing marker of a guest whose record is already deleted. */
const MARKER_RELEASE_ATTEMPTS = 3;

/** An account the cleanup leaves for a later pass: not a failure. */
class AccountKept extends Error {}

interface CleanupBudget {
    calls: number;
}

/** Takes `calls` from the budget, or none: `false` when they are not there. */
const reserveCalls = (budget: CleanupBudget, calls: number): boolean => {
    if (budget.calls < calls) {
        return false;
    }

    budget.calls -= calls;

    return true;
};

/** The error Lunora throws when one transaction reads past its limit (`maxReadBytes`, 32 MiB): the shard call keeps its `code`. */
const isTransactionLimit = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "TRANSACTION_LIMIT_EXCEEDED";

/**
 * The account's first threads, `limit` at most. Lunora charges the stored documents of a page before `select` trims them, so a page of very
 * large chats can pass the read limit: the read is then tried again with half the rows (one at least), each try a call of the budget, and
 * `isDone` is the answer of the read that went through. Any other error, and a read of one row that still fails, are thrown as they are.
 */
const readUserThreads = async (
    userId: string,
    limit: number,
    budget: CleanupBudget,
    onUserShard: { shardKey: string },
): Promise<{ isDone: boolean; threads: { _id: string }[] }> => {
    let rows = limit;

    for (;;) {
        try {
            return await callOnShard(internal.admin.cleanup.getUserThreads, { limit: rows, userId }, onUserShard);
        } catch (error) {
            if (!isTransactionLimit(error) || rows <= 1) {
                throw error;
            }

            if (!reserveCalls(budget, 1)) {
                throw new AccountKept("the action's call budget is spent");
            }

            rows = Math.max(1, Math.floor(rows / 2));
        }
    }
};

/**
 * How many of a guest's `threadCount` threads one pass deletes with `callsLeft` calls in the budget (a guard and a delete each), and whether
 * that is all of them (`truncated`: the read came back full, so it may not be) with `reserved` calls (the host batches) and the tail's (`GUEST_TAIL_CALLS`) still to spare: only then does the pass go
 * on to the hosts, the cascade and the record. A pass that cannot finish takes as many threads as the whole budget allows, so a guest with
 * more threads than one pass holds still moves on every pass, and one with none to spare for the hosts is not held back by them.
 */
export const planThreadBatch = (threadCount: number, callsLeft: number, reserved = 0, truncated = false): { batch: number; complete: boolean } => {
    // A pass that finishes spends the deletion-start call too (`eraseGuest` reserves it with the threads), so it is counted here.
    const room = Math.max(0, Math.floor((callsLeft - reserved - GUEST_TAIL_CALLS - 1) / 2));

    // A read that came back full may have left threads behind: it is never the whole set, whatever the budget says afterwards.
    if (!truncated && threadCount <= room) {
        return { batch: threadCount, complete: true };
    }

    // Two calls are kept back: the one that records on the marker that deletion has begun, and the release or keep when the pass ends here.
    return { batch: Math.max(0, Math.min(threadCount, Math.floor((callsLeft - 2) / 2))), complete: false };
};

/**
 * One guest, start to end, on its own shard. `kept` when a live merge, another cleanup's marker, a refused thread's guest or the budget
 * leaves it for a later pass; throws when a step fails (the guest stays, and its marker goes). Every decision to keep the guest is made
 * before the first chat is deleted: the host batches come first, then the budget for all that follows is reserved, and only then do the
 * threads go. Each destructive step is one call that checks the run still holds its marker.
 */
export const eraseGuest = async (id: Id<"user">, budget: CleanupBudget): Promise<"deleted" | "kept"> => {
    if (!reserveCalls(budget, GUEST_BASE_CALLS)) {
        return "kept";
    }

    const userId = id as string;
    // The user's threads and settings live on THEIR shard, not the admin's this action runs on.
    const onUserShard = { shardKey: userId };
    const runId = crypto.randomUUID();
    // Set once anything of the guest has been deleted: from then on the pass never releases its marker, so no merge copies a partial guest.
    let deletionStarted = false;
    const lost = (): LunoraError => new LunoraError("CONFLICT", "This cleanup run's marker is gone, so the account is kept");

    try {
        // A guest that a merge is moving keeps its rows: the erasing marker would stop the merge and discard what it has not copied. The
        // check and the marker are admitted together (`lib/account-moves.ts#beginCleanupLease`), before anything of the guest is touched. The
        // marker stays until the record is gone: a bearer still valid meanwhile is refused when it adds or removes a callback host, so no row or
        // revocation is written after the erasure drained them. Inside the try: a start that fails after its insert releases the marker.
        const { deletionBegun, started } = await callOnShard(internal.admin.cleanup.beginCleanupErasure, { runId, userId }, onUserShard);

        if (!started) {
            // Skipped: nothing of the guest was touched, so the calls reserved for the rest go back; the lease request itself was made, and
            // stays charged.
            budget.calls += GUEST_BASE_CALLS - 1;

            return "kept";
        }

        // What the marker's own row says, from the write that took it: a pass that had begun deleting left the guest partly erased, so this pass keeps the marker on any deferral. Never taken from the plan.
        deletionStarted = deletionBegun;

        // Read no more than this pass can take. The read's own done flag says whether threads are left, whatever the shared budget has become
        // since (other guests spend it meanwhile): a page that is not the last keeps the guest for the next pass.
        const readLimit = Math.max(1, Math.min(MAX_THREADS_READ, Math.floor(budget.calls / 2)));
        const { isDone, threads } = await readUserThreads(userId, readLimit, budget, onUserShard);
        const truncated = !isDone;

        // How many host batches the approvals and revocations take, and how many threads this pass can take with the budget that is left. The approvals and the revocation history go only at
        // the point of no return, after the threads and before the cascade, so a guest that is kept keeps them.
        const rows = await callOnShard(internal.admin.cleanup.countWebhookRows, { userId }, onUserShard);
        const hostBatches = Math.min(MAX_HOST_CALLS_PER_ACCOUNT, Math.max(1, Math.ceil(Math.max(rows.hosts, rows.revocations) / HOST_BATCH_ROWS)));
        const plan = planThreadBatch(threads.length, budget.calls, hostBatches, truncated);

        // Only a pass that can finish reserves the host batches and the tail; one that cannot takes the threads it can and keeps the guest.
        if (!reserveCalls(budget, plan.batch * 2 + (plan.batch > 0 ? 1 : 0) + (plan.complete ? hostBatches + GUEST_TAIL_CALLS : 1))) {
            throw new AccountKept("the action's call budget is spent");
        }

        if (plan.batch === 0 && !plan.complete) {
            throw new AccountKept("the action's call budget is spent");
        }

        if (plan.batch > 0 && !deletionStarted) {
            // Recorded on the marker's row before the first thread goes, so it outlasts this pass, a lost reply and a takeover.
            const begun = await callOnShard(internal.admin.cleanup.cleanupBeginDeleting, { runId, userId }, onUserShard);

            if (!begun.held) {
                throw lost();
            }

            deletionStarted = true;
        }

        const threadResults = await Promise.allSettled(
            threads.slice(0, plan.batch).map(async (thread: { _id: string }) => {
                const guard = await callOnShard(internal.admin.cleanup.heartbeatCleanupErasure, { runId, userId }, onUserShard);

                if (!guard.held) {
                    throw lost();
                }

                return await callOnShard(internal.agent.threads.deleteAllForThreadIdAsync, { threadId: thread._id as Id<"threads"> }, onUserShard);
            }),
        );

        // A thread refused (a suggestion is being sent to a model) keeps the account: deleting the user record now would leave
        // that thread and its messages with no owner. The account is counted as failed and a later pass deletes it.
        const refused = threadResults.find((result) => result.status === "rejected");

        if (refused?.status === "rejected") {
            throw new LunoraError("CONFLICT", "A thread of this account could not be deleted, so the account is kept", { cause: refused.reason });
        }

        if (!plan.complete) {
            throw new AccountKept("more of the account's threads are left for a later pass");
        }

        // A resolved delete is not proof the chats are gone: `deleteAllForThreadIdAsync` removes a page and schedules the rest (`agent/threads.ts`).
        // The guest goes on only when a fresh read finds none; otherwise it is kept, and a later pass finds them gone.
        const remaining = await callOnShard(internal.admin.cleanup.getUserThreads, { limit: 1, userId }, onUserShard);

        if (remaining.threads.length > 0) {
            throw new AccountKept("the account's threads are still being deleted");
        }

        // A thread row goes only after its messages, so none are left behind it; its pins are found by the user and checked too.
        const leftovers = await callOnShard(internal.admin.cleanup.userChatLeftovers, { userId }, onUserShard);

        if (leftovers.pins) {
            throw new AccountKept("the account's pins are still being deleted");
        }

        // From here the approvals, the session rows and the record go: the pass is past the point of no return, and the row says so.
        if (!deletionStarted) {
            const begun = await callOnShard(internal.admin.cleanup.cleanupBeginDeleting, { runId, userId }, onUserShard);

            if (!begun.held) {
                throw lost();
            }

            deletionStarted = true;
        }

        // The point of no return for the approvals: a batch a call, as the deletion workflow does, so the user-record delete never shares one
        // write budget with them. The calls were reserved above; rows that appeared since (none can: the marker refuses a new approval) would
        // need more, and a pass past its budget keeps the guest for the next, which finds the threads gone and goes on from here.
        for (let call = 0; ; call += 1) {
            if (call >= MAX_HOST_CALLS_PER_ACCOUNT || (call >= hostBatches && !reserveCalls(budget, 1))) {
                throw new AccountKept("the account's callback hosts are not all erased in this pass");
            }

            const batch = await callOnShard(internal.admin.cleanup.cleanupEraseHosts, { runId, userId }, onUserShard);

            if (!batch.held) {
                throw lost();
            }

            if (!batch.hasMore) {
                break;
            }
        }

        // The session and account rows, by index, along with the other user-owned tables, through the one function that owns them.
        const cascaded = await callOnShard(internal.admin.cleanup.cleanupCascadeDelete, { runId, userId: id }, onUserShard);

        if (!cascaded.held) {
            throw lost();
        }

        const removed = await callOnShard(internal.admin.cleanup.cleanupDeleteUserRecord, { runId, userId: id }, onUserShard);

        if (!removed.held) {
            throw lost();
        }
    } catch (error) {
        // The account stays: it must not be left locked as being deleted. Only this run's marker goes (it names its run, so another run's or
        // an account deletion's stays); a release that fails is logged, and the error that stopped the run is the one rethrown.
        try {
            if (deletionStarted) {
                // The guest is partly deleted: its marker stays, kept for the next pass, which finishes the deletion. A merge meanwhile stops
                // for it, so none copies the partial chats.
                await callOnShard(internal.admin.cleanup.cleanupKeepMarker, { runId, userId }, onUserShard);
            } else {
                await callOnShard(internal.lib.account_moves.endAccountMoveFor, { kind: "erasing", ownOnly: true, runId, userId }, onUserShard);
            }
        } catch (releaseError) {
            console.error(`Cleanup: user ${userId} was kept but its erasing marker could not be released or kept:`, releaseError);
        }

        if (error instanceof AccountKept) {
            return "kept";
        }

        throw error;
    }

    // The record is gone, so the guest counts as deleted whatever follows. The marker is released in a call of its own (the `user` and
    // `accountMoves` tables share no transaction), retried a few times; a release that still fails is reported, and does not change the
    // count (the orphan sweep clears it, `lib/account-moves-sweep.ts`).
    for (let attempt = 1; attempt <= MARKER_RELEASE_ATTEMPTS; attempt += 1) {
        try {
            await callOnShard(internal.lib.account_moves.endAccountMoveFor, { finished: true, kind: "erasing", ownOnly: true, runId, userId }, onUserShard);

            break;
        } catch (error) {
            if (attempt === MARKER_RELEASE_ATTEMPTS) {
                console.error(`Cleanup: user ${userId} is deleted but its erasing marker could not be released:`, error);
            }
        }
    }

    return "deleted";
};

/** How many approved hosts and revocations the account holds, to plan the batches that erase them before anything is deleted. */
export const countWebhookRows = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hosts: v.number(), revocations: v.number() }))
    .query(async ({ args, ctx }) => {
        return {
            hosts: await ctx.db.eventWebhookHosts.count({ userId: args.userId }),
            revocations: await ctx.db.eventWebhookRevocations.count({ userId: args.userId }),
        };
    });

/**
 * The first `limit` of the account's threads (all of them without one), as ids, and whether the page was the last (`isDone`). `threads` is a
 * shard table, not a `.global()` one: `select` keeps the large documents out of what comes back, but the rows read are what a read costs,
 * so the bound is the row `limit` on the account's index (`by_user_and_status`, which leads with the user). A pass reads no more rows than
 * it can take, and the next pass's read starts past the threads this one deleted.
 */
export const getUserThreads = internalQuery
    .input({ limit: v.optional(v.number()), userId: v.string() })
    .output(v.object({ isDone: v.boolean(), threads: v.array(v.object({ _id: v.string() })) }))
    .query(async ({ args: { limit, userId }, ctx }) => {
        const { isDone, page } = await ctx.db.threads.findMany({ ...(limit !== undefined && { limit }), select: THREAD_ID_ONLY, where: { userId } });

        return {
            isDone,
            threads: page.map((row) => {
                return { _id: String(row._id) };
            }),
        };
    });

/** The one field the cleanup reads of a thread. */
export const THREAD_ID_ONLY = ["_id"] as const;

export const writeCleanupLog = internalMutation
    .input({
        deletedCount: v.number(),
        durationMs: v.number(),
        eligibleCount: v.number(),
        mode: v.union(v.literal("dry_run"), v.literal("execute")),
        runAt: v.number(),
        triggeredBy: v.string(),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await ctx.db.insert("cleanupLogs", args);

        return null;
    });

// =============================================================================
// Shard footprint
// =============================================================================
// Measures how much conversation data each user shard stores. `measureShardPage` runs on the
// shard it measures and reads one page per call (threads, then message rows); a caller continues
// until `done`. `getShardFootprint` drives a page of the shard census and returns totals only: no
// thread ids or shard keys are in its fields. Its cursor holds shard keys and the scan's index positions,
// which name threads, so it is sealed before it reaches the browser. Counts are approximate under concurrent writes.
// Beside the totals it reports counts by thread group and age band (the readings the retention
// plan's decisions need) and the sizes of the largest threads and shards, as bare numbers.

/** A breakdown entry's fields, spread into each validator that carries one. */
const breakdownEntryFields = {
    approxBytes: v.number(),
    group: v.union(v.literal("active"), v.literal("archived"), v.literal("other"), v.literal("pinned")),
    largeToolBytes: v.number(),
    largeToolRows: v.number(),
    messageRows: v.number(),
    sinceDays: v.number(),
    threads: v.number(),
    toolBytes: v.number(),
};

/** The scan state's fields, spread into each validator that carries it. */
const footprintFields = {
    approxBytes: v.number(),
    breakdown: v.array(v.object({ ...breakdownEntryFields })),
    carriedLargestRows: v.array(v.number()),
    currentClass: v.union(
        v.object({ group: v.union(v.literal("active"), v.literal("archived"), v.literal("other"), v.literal("pinned")), sinceDays: v.number() }),
        v.null(),
    ),
    currentRows: v.number(),
    currentThreadId: v.union(v.string(), v.null()),
    cursor: v.union(v.string(), v.null()),
    largest: v.array(v.object({ rows: v.number(), threadId: v.string() })),
    messageRows: v.number(),
    phase: v.union(v.literal("threads"), v.literal("messages"), v.literal("done")),
    threads: v.number(),
};

/**
 * One page of a shard's measurement. Message rows are read through their thread index, so a thread's rows arrive together,
 * and each thread a page starts is read once, all of them side by side, so a page reads its rows plus at most one thread
 * per row. `now` places each thread in its age band; the admin call passes the census's clock.
 */
export const measureShardPage = internalQuery
    .input({ now: v.number(), state: v.optional(v.object({ ...footprintFields })) })
    .output(v.object({ done: v.boolean(), pageRows: v.number(), state: v.object({ ...footprintFields }) }))
    .query(async ({ args, ctx }) => {
        const state: FootprintState = args.state ?? startFootprint();

        if (state.phase === "done") {
            return { done: true, pageRows: 0, state };
        }

        if (state.phase === "threads") {
            const page = await ctx.db.query("threads").paginate({ cursor: state.cursor, numItems: FOOTPRINT_PAGE_SIZE });
            let next = state;

            for (const thread of page.page) {
                next = addThreadRow(next, classifyThread(thread, args.now), approxRowBytes(thread));
            }

            return {
                done: false,
                pageRows: page.page.length,
                state: { ...next, cursor: page.isDone ? null : page.continueCursor, phase: page.isDone ? "messages" : "threads" },
            };
        }

        const page = await ctx.db.query("messages").withIndex("by_threadId_order_stepOrder").paginate({ cursor: state.cursor, numItems: FOOTPRINT_PAGE_SIZE });

        const startedThreads = [...new Set(page.page.map((row) => row.threadId))].filter((threadId) => knownClassFor(state, String(threadId)) === undefined);
        const startedClasses = new Map(
            await Promise.all(
                startedThreads.map(async (threadId): Promise<[string, ThreadClass]> => [
                    String(threadId),
                    classifyThread(await ctx.db.get("threads", threadId), args.now),
                ]),
            ),
        );
        let next = state;

        for (const row of page.page) {
            const threadId = String(row.threadId);
            // Rows are grouped by thread, so a row either continues the current thread or starts one read above.
            const threadClass = knownClassFor(next, threadId) ?? (startedClasses.get(threadId) as ThreadClass);
            const toolOutput = (row.message as { role?: unknown } | undefined)?.role === "tool";

            next = addMessageRow(next, { bytes: approxRowBytes(row), threadClass, threadId, toolOutput });
        }

        if (page.isDone) {
            return { done: true, pageRows: page.page.length, state: { ...finishCurrentThread(next), cursor: null, phase: "done" } };
        }

        return { done: false, pageRows: page.page.length, state: { ...next, cursor: page.continueCursor } };
    });

/**
 * One page of the census: the users, in `_id` order. A user's shard is keyed by its id. Users are the
 * census, not `shardActivity`, because the activity rows are a best-effort hint and can be missing.
 */
export const listShardKeysPage = internalQuery
    .input({ cursor: v.optional(v.string()), limit: v.number() })
    .output(v.object({ continueCursor: v.union(v.string(), v.null()), isDone: v.boolean(), shardKeys: v.array(v.string()) }))
    .query(async ({ args, ctx }) => {
        const page = await ctx.db.user.findMany({
            cursor: args.cursor ?? null,
            limit: args.limit,
            orderBy: [{ _id: "asc" }],
        });

        return {
            continueCursor: page.continueCursor,
            isDone: page.isDone,
            shardKeys: page.page.map((user) => String(user._id)).filter((shardKey) => shardKey !== ROOT_SHARD_KEY),
        };
    });

/** The census cursor an admin call carries: the census position and the shards still being measured. */
const censusCursorValidator = v.object({
    census: v.union(v.string(), v.null()),
    censusDone: v.boolean(),
    pending: v.array(v.object({ failures: v.optional(v.number()), shardKey: v.string(), state: v.object({ ...footprintFields }) })),
    startedAt: v.number(),
});

/**
 * The longest census cursor the encoder can return. Measured with the largest values every field allows: ten pending shards, each
 * with the full breakdown (4 groups × 7 age bands) and twenty carried largest-row counts, sealed, came to 70,527 characters. The bound is
 * about twice that, far below the 1 MiB request cap. A cursor longer than this is never a legitimate continuation, so the input refuses it.
 * `cursor-size` in the census tests keeps the worst case under this bound.
 */
export const CENSUS_CURSOR_MAX_LENGTH = 131_072;

/**
 * The opaque string an admin call returns and takes back, sealed (AES-GCM, its own key purpose): the shard keys and
 * index positions in it name users and threads, and the browser that holds it can neither read nor alter it.
 */
export const encodeCensusCursor = async (cursor: CensusCursor): Promise<string> => {
    const forBrowser = {
        ...cursor,
        pending: cursor.pending.map((entry) => {
            return { ...entry, state: forCursor(entry.state) };
        }),
    };

    return await encryptKey(JSON.stringify(forBrowser), "census-cursor");
};

/** The census cursor a sealed string holds, or `undefined` when the string is not one this module sealed. */
export const decodeCensusCursor = async (encoded: string): Promise<CensusCursor | undefined> => {
    // Only the current format: an unversioned string would be opened with the legacy master key.
    if (!encoded.startsWith("v1:")) {
        return undefined;
    }

    let json: unknown;

    try {
        json = JSON.parse(await decryptKey(encoded, "census-cursor"));
    } catch {
        return undefined;
    }

    const parsed = censusCursorValidator.safeParse(json);

    return parsed.ok ? parsed.value : undefined;
};

/** The census cursor after `page` of the census: the page's shards join the ones still pending. */
const addCensusPage = (carried: CensusCursor, page: { continueCursor: string | null; isDone: boolean; shardKeys: string[] }): CensusCursor => {
    return {
        ...carried,
        census: page.isDone ? null : page.continueCursor,
        censusDone: page.isDone,
        pending: [
            ...carried.pending,
            ...page.shardKeys.map((shardKey): PendingShard => {
                return { shardKey, state: startFootprint() };
            }),
        ],
    };
};

/** Reads one page of a shard at `now`. A failure is thrown, so the scan can count the shard as incomplete. */
const readShardPage =
    (now: number) =>
    async (entry: ScanEntry): Promise<{ done: boolean; state: FootprintState }> => {
        const result = await callOnShard(internal.admin.cleanup.measureShardPage, { now, state: entry.state }, { shardKey: entry.shardKey });

        return { done: result.done, state: result.state };
    };

/**
 * Totals for the shards this call finished. A shard that is not finished yet is `pendingShards`: its
 * state travels in `continueCursor`, and its counts join the totals once a later call finishes it, so
 * no shard is counted twice. A shard that errors is `incompleteShards`, its counts are left out, and it
 * stays pending so a later call retries it. Continue with `continueCursor` until it is `null`.
 *
 * `breakdown`, `largestThreadRows` and `largestShardBytes` cover the same finished shards, so a caller merges pages
 * the same way: sum the breakdown by group and age band, and keep the largest numbers of the two lists.
 */
export const getShardFootprint = adminAction
    .use(rateLimit("admin/read"))
    .input({ cursor: v.optional(v.string().max(CENSUS_CURSOR_MAX_LENGTH)) })
    .output(
        v.object({
            abandonedShards: v.number(),
            approxBytes: v.number(),
            breakdown: v.array(v.object({ ...breakdownEntryFields })),
            continueCursor: v.union(v.string(), v.null()),
            incompleteShards: v.number(),
            isDone: v.boolean(),
            /** The sizes of the largest finished shards, largest first. No shard key. */
            largestShardBytes: v.array(v.number()),
            /** The row counts of the largest finished threads, largest first. No thread id. */
            largestThreadRows: v.array(v.number()),
            messageRows: v.number(),
            pendingShards: v.number(),
            shards: v.number(),
            threads: v.number(),
        }),
    )
    .action(async ({ args, ctx }) => {
        const carried: CensusCursor | undefined = args.cursor === undefined ? startCensus(Date.now()) : await decodeCensusCursor(args.cursor);

        if (carried === undefined) {
            throw new LunoraError("INVALID_INPUT", "The footprint cursor is not valid. Start the measurement again without a cursor.");
        }

        // With routing collapsed (development) every census key reaches the root shard, so the root is measured once.
        let cursor = carried;

        if (!isShardRoutingEnabled(env)) {
            cursor = rootOnlyCensus(carried, ROOT_SHARD_KEY);
        } else if (!carried.censusDone) {
            // The root shard holds anonymous conversations that no user row owns, so the first call measures it too.
            const seeded = withRootShard(carried, ROOT_SHARD_KEY);

            cursor = seeded;

            if (seeded.pending.length < SHARDS_PER_CALL) {
                const page = await ctx.runQuery(internal.admin.cleanup.listShardKeysPage, {
                    cursor: seeded.census ?? undefined,
                    limit: SHARDS_PER_CALL - seeded.pending.length,
                });

                cursor = addCensusPage(seeded, page);
            }
        }

        const entries: ScanEntry[] = cursor.pending.map(({ shardKey, state }) => {
            return { shardKey, state, status: "active" };
        });

        await runScanRounds(entries, readShardPage(cursor.startedAt), MAX_SHARD_CALLS_PER_ACTION);

        const totals = {
            abandonedShards: 0,
            approxBytes: 0,
            breakdown: [] as BreakdownEntry[],
            continueCursor: null as string | null,
            incompleteShards: 0,
            isDone: false,
            largestShardBytes: [] as number[],
            largestThreadRows: [] as number[],
            messageRows: 0,
            pendingShards: 0,
            shards: 0,
            threads: 0,
        };
        const stillPending: PendingShard[] = [];
        const failureNames: string[] = [];
        const failuresBefore = new Map<string, number>(cursor.pending.map((entry): [string, number] => [entry.shardKey, entry.failures ?? 0]));

        for (const entry of entries) {
            if (entry.status === "done") {
                totals.shards += 1;
                totals.approxBytes += entry.state.approxBytes;
                totals.messageRows += entry.state.messageRows;
                totals.threads += entry.state.threads;
                totals.breakdown = mergeBreakdowns(totals.breakdown, entry.state.breakdown);
                totals.largestShardBytes = keepTop([...totals.largestShardBytes, entry.state.approxBytes], LARGEST_SHARD_COUNT);
                totals.largestThreadRows = keepTop([...totals.largestThreadRows, ...largestRowsOf(entry.state)], LARGEST_THREAD_COUNT);
            } else if (entry.status === "failed") {
                // A page that read earlier in this call resets the count, so only the failures since then count.
                const failures = (entry.succeeded ? 0 : (failuresBefore.get(entry.shardKey) ?? 0)) + 1;

                failureNames.push(entry.errorName ?? "unknown");

                if (willRetry(failures)) {
                    // Keeps its last good state and its failure count, so a later call retries it from there.
                    totals.incompleteShards += 1;
                    stillPending.push({ failures, shardKey: entry.shardKey, state: entry.state });
                } else {
                    // Given up for this census: its counts stay out of the totals, and the census can finish without it.
                    totals.abandonedShards += 1;
                }
            } else {
                // A page that read successfully resets the failure count.
                stillPending.push({ shardKey: entry.shardKey, state: entry.state });
            }
        }

        totals.pendingShards = stillPending.length;
        totals.isDone = cursor.censusDone && stillPending.length === 0;
        totals.continueCursor = totals.isDone ? null : await encodeCensusCursor({ ...cursor, pending: stillPending });

        ctx.log.event("admin.shard_footprint_measured", {
            abandonedShards: totals.abandonedShards,
            failedBy: failureNames.toSorted((a, b) => a.localeCompare(b)).join(","),
            incompleteShards: totals.incompleteShards,
            isDone: totals.isDone,
            pendingShards: totals.pendingShards,
            shards: totals.shards,
        });

        return totals;
    });
