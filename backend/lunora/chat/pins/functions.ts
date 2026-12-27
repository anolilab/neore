import { LunoraError, v } from "lunorash/server";

import type { Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import {
    ADMISSION_RECLAIM_BATCH,
    admitPinWriteAs,
    hasAccountMove,
    isAccountMoving,
    erasureStateOf,
    isErasing,
    otherPinWritesInFlight,
    pinWritesInFlightUntil,
    PIN_WRITE_LEASE_MS,
    reclaimStaleCleanupCandidates,
    refusesPinWrite,
    releasePinWrite,
} from "../../lib/account-moves";
import { authMutation, authQuery, internalMutation, internalQuery, rateLimit } from "../../lib/crpc";
import { chatLogger } from "../../lib/logger";
import { enqueueJob } from "../../lib/job-queue";
import { MAX_LENGTH } from "../../lib/validators";
import { systemDb } from "../../lib/rls/scope";
import { threadGateOutcome, throwUnlessGranted } from "../lib/thread-gate";
import { pinRouteOwnerOf } from "./pin-route-writes";
import { currentUserShard } from "../../lib/shard-context";
import { runAfterOnShard, runAfterWithRetry } from "../../lib/shard-scheduler";
import { isPinnableDocumentKind } from "./pinnable";

/** The highest image index an image pin may name; a reply has far fewer images. */
export const MAX_PINNED_IMAGE_INDEX = 999;

// What `createPin` takes: a document pin is made by `createDocumentPin` only.
const vPinKind = v.union(v.literal("message"), v.literal("image"));
// What a stored pin can be, as read back.
const vStoredPinKind = v.union(v.literal("message"), v.literal("image"), v.literal("document"));

/**
 * Whether a pin's kind and image fit together: an image pin names the image it pins (its index, and its storage path
 * when it has one), a message pin names neither. Pure; pinned by `pins/functions.test.ts`.
 */
export const isPinShapeValid = ({ imageIndex, imageKey, kind }: { imageIndex?: number; imageKey?: string; kind?: "image" | "message" }): boolean =>
    kind === "image" ? imageIndex !== undefined : imageIndex === undefined && imageKey === undefined;

export const getThreadPins = authQuery
    .input({
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(
        v.array(
            v.object({
                _creationTime: v.number(),
                _id: v.string(),
                createdAt: v.number(),
                documentId: v.optional(v.string()),
                documentKind: v.optional(v.string()),
                imageIndex: v.optional(v.number()),
                imageKey: v.optional(v.string()),
                kind: v.optional(vStoredPinKind),
                messageId: v.optional(v.string()),
                messageRole: v.string(),
                note: v.optional(v.string()),
                selectedText: v.optional(v.string()),
                threadId: v.string(),
                updatedAt: v.number(),
                userId: v.string(),
            }),
        ),
    )
    .query(async ({ args: { threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;

        // A pin quotes the chat's messages and documents, so the caller reads them only while the thread's grant stands: a revoked
        // grant reads none, locked or not. The grant is read from the primary, as the write gate reads it.
        if ((await threadGateOutcome(context, { level: "read", primary: true, threadId, unlockProof, userId })) !== "ok") {
            return [];
        }

        const pins = await context.db
            .query("threadPins")
            .withIndex("by_user_and_thread", (q) => q.eq("userId", userId).eq("threadId", threadId as Id<"threads">))
            .order("desc")
            .take(200);

        return pins;
    });

/**
 * The caller's pin of one document of the thread, or `null`. `getThreadPins` is capped at the newest 200 pins, so the canvas
 * toggle asks here instead: a document pinned long ago still reads as pinned and can be unpinned.
 */
export const getDocumentPin = authQuery
    .input({
        documentId: v.id("documents"),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args: { documentId, threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;

        // The same gate as `getThreadPins`: a revoked grant reads no pin.
        if ((await threadGateOutcome(context, { level: "read", primary: true, threadId, unlockProof, userId })) !== "ok") {
            return null;
        }

        const [pin] = await context.db
            .query("threadPins")
            .withIndex("by_user_and_document", (q) => q.eq("userId", userId).eq("documentId", documentId as Id<"documents">))
            .take(1);

        // A pin of the same document on another chat is not this chat's pin.
        return pin && pin.threadId === threadId ? pin._id : null;
    });

const PIN_EXPORT_PAGE = 100;

/**
 * One page of the caller's pins on a thread, for the owner's data export (`gdpr/steps.ts#collectConversations`), which reads
 * pages until `isDone`. A pin is the author's own record, so only the caller's pins are read: someone else's pin on the
 * thread is theirs.
 */
export const listPinsForExport = internalQuery
    .input({
        cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
        threadId: v.id("threads"),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(
                v.object({
                    _id: v.string(),
                    createdAt: v.number(),
                    documentId: v.optional(v.string()),
                    documentKind: v.optional(v.string()),
                    imageIndex: v.optional(v.number()),
                    imageKey: v.optional(v.string()),
                    kind: v.optional(vStoredPinKind),
                    messageId: v.optional(v.string()),
                    messageRole: v.string(),
                    note: v.optional(v.string()),
                    selectedText: v.optional(v.string()),
                    updatedAt: v.number(),
                }),
            ),
        }),
    )
    .query(async ({ args, ctx: context }) => {
        const result = await context.db
            .query("threadPins")
            .withIndex("by_user_and_thread", (q) => q.eq("userId", args.userId).eq("threadId", args.threadId))
            .paginate({ cursor: args.cursor, numItems: PIN_EXPORT_PAGE });

        return {
            continueCursor: result.continueCursor,
            isDone: result.isDone,
            page: result.page.map((pin) => {
                return {
                    _id: pin._id,
                    createdAt: pin.createdAt,
                    documentId: pin.documentId,
                    documentKind: pin.documentKind,
                    imageIndex: pin.imageIndex,
                    imageKey: pin.imageKey,
                    kind: pin.kind,
                    messageId: pin.messageId,
                    messageRole: pin.messageRole,
                    note: pin.note,
                    selectedText: pin.selectedText,
                    updatedAt: pin.updatedAt,
                };
            }),
        };
    });

/**
 * The threads another user owns where the caller has pinned something, each with its owner: the export reads the caller's pins
 * on them from the owner's shard (`gdpr/steps.ts#collectSharedPins`). The routes outlive the grant, so a revoked collaborator's
 * pins still export.
 */
export const listSharedPinRoutesForExport = internalQuery
    .input({
        cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
        // Routes per page, at most the export's page. The owner sweep asks for fewer, so one action stays within its shard-call budget.
        limit: v.optional(v.number()),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(v.object({ ownerId: v.string(), threadId: v.string() })),
        }),
    )
    .query(async ({ args, ctx: context }) => {
        // One bounded page per call: the export reads the next page until the last, so no result carries every route at once.
        const result = await context.db.sharedPinRoutes.findMany({
            consistency: "primary",
            cursor: args.cursor ?? undefined,
            limit: Math.min(Math.max(args.limit ?? PIN_EXPORT_PAGE, 1), PIN_EXPORT_PAGE),
            where: { userId: args.userId },
        });

        return {
            continueCursor: result.continueCursor ?? null,
            isDone: result.isDone,
            page: result.page.map((route) => {
                return { ownerId: route.ownerId, threadId: route.threadId };
            }),
        };
    });

/**
 * Records where the caller's pin on `threadId` lives when the caller is not the thread's owner, so the caller's export still finds
 * it once their grant is revoked. Runs on the owner's shard, where the pin is written.
 */
const recordSharedPinRoute = async (context: MutationCtx, threadId: Id<"threads">, userId: string, now: number): Promise<void> => {
    // The owner is read past row-level security: a collaborator is not the thread row's reader, so the caller's own view cannot give it.
    const thread = await systemDb(context).get("threads", threadId);

    if (thread?.userId === undefined || thread.userId === userId) {
        return;
    }

    const existing = await context.db.sharedPinRoutes.findFirst({ consistency: "primary", where: { threadId, userId } });

    if (existing) {
        return;
    }

    await context.db.insert("sharedPinRoutes", { createdAt: now, ownerId: thread.userId, threadId, userId });
};

/**
 * The routes one cleanup pass deletes. A delete is two global statements, so a pass (one page read, then 2 per route) stays under the
 * Worker's 50-statement budget: {@link CLEANUP_JOB_WORST}. The rest go by the continuation job.
 */
export const ROUTE_CLEANUP_BATCH = 20;

/**
 * The routes a refused write deletes inline, before its refusal is thrown. The write's admission and final check run in the same
 * mutation, so this is kept small; the continuation job takes the rest.
 */
export const REFUSAL_ROUTE_BATCH = 4;

/**
 * Worst case, in global statements, of one refused pin write: its admission (`ADMISSION_RECLAIM_BATCH` lease deletes), its inline
 * route cleanup (`REFUSAL_ROUTE_BATCH` deletes, with the owed row and its reads), and its checks, about 20. Under 50.
 */
export const REFUSED_WRITE_WORST = 2 * ADMISSION_RECLAIM_BATCH + 2 * REFUSAL_ROUTE_BATCH + 20;

/** Worst case, in global statements, of one cleanup pass: its page read, then 2 per route. Under 50. */
export const CLEANUP_JOB_WORST = 1 + 2 * ROUTE_CLEANUP_BATCH + 4;

/**
 * Schedules a route cleanup for after this mutation commits. `ctx.scheduler` is rolled back with the mutation, so a pin delete that fails
 * schedules nothing and removes no route, and the job never reads a pin the commit has not yet removed. `enqueueJob` is sent at once and
 * not undone, so it could run first and then fail the mutation after its routes were gone.
 */
const scheduleRouteCleanup = async (
    context: MutationCtx,
    threadId: Id<"threads">,
    userId: string,
    options: { delayMs?: number; survivesRollback?: boolean } = {},
): Promise<void> => {
    const { delayMs = 0, survivesRollback = false } = options;

    if (!survivesRollback) {
        await context.scheduler.runAfter(delayMs, internal.chat.pins.functions.finishPinRouteCleanup, { threadId, userId });

        return;
    }

    // A refused write rethrows, which rolls back a scheduled job while the route changes it made stay. So its cleanup goes by a queue
    // send, which a rollback does not undo: the job runs whether or not the refusal does.
    const thread = await systemDb(context).get("threads", threadId);

    if (thread?.userId !== undefined) {
        await enqueueJob(internal.chat.pins.functions.finishPinRouteCleanup, { threadId, userId }, { delayMs, shardKey: thread.userId });
    }
};

/**
 * Puts a route back for a write that may still need it. A refused write's restore is owed durably: its row (`owedId`, written before the routes
 * go) is what the cron pass dispatches, and the queue send here is only the fast path. A send that fails is logged, not thrown, so the refusal
 * still surfaces. Any other restore is in the cleanup's own transaction, so the scheduler retries it until the writes that need it run out.
 */
const restoreRoutes = async (
    context: MutationCtx,
    threadId: Id<"threads">,
    userId: string,
    createdAt: number,
    until: number,
    owedId: Id<"pendingPinRestores"> | null,
): Promise<void> => {
    const args = { createdAt, threadId, until, userId };

    if (owedId !== null) {
        try {
            await enqueueJob(internal.chat.pins.functions.restoreSharedPinRoutes, { ...args, owedId });
        } catch (error) {
            chatLogger.error("[pins] restore queue send failed; the cron will dispatch the owed restore", error);
        }

        return;
    }

    await runAfterWithRetry(context.scheduler, 0, internal.chat.pins.functions.restoreSharedPinRoutes, args, {
        backoff: "exponential",
        baseMs: 1000,
        forever: true,
        maxMs: 15_000,
    });
};

/**
 * Restores the route a cleanup took while a write was still in flight (`restoreRoutes`). The route names the thread's owner as it is now,
 * not the owner it named when it was deleted, since a merge may have moved the thread. A thread that is no longer on this shard is left
 * alone: the merge that moved it re-points the routes it kept. After `until`, a route is restored only while a pin of the collaborator
 * still needs it: a pin that survived is one the erasure did not sweep, and without one nothing needs the route, while the erasure's drain
 * may already have run.
 */
export const restoreSharedPinRoutes = internalMutation
    .input({
        createdAt: v.number(),
        // The owed row this restore settles. Only that row: another write's row for the same thread and collaborator has its own deadline.
        owedId: v.optional(v.id("pendingPinRestores")),
        threadId: v.id("threads"),
        until: v.number(),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .mutation(async ({ args, ctx: context }) => {
        const thread = await systemDb(context).get("threads", args.threadId);

        // Not on this shard: a merge moved it. The owed row stays for the cron, which sends it to the owner it names now.
        if (thread?.userId === undefined) {
            return null;
        }

        // The owed row, not the message, names the account, the deadline and the route time: a merge may have re-pointed the row since the job
        // was sent. A row already gone was settled by another path (an erasure may have drained it), so nothing is written.
        const owed = args.owedId === undefined ? null : await context.db.pendingPinRestores.findFirst({ consistency: "primary", where: { _id: args.owedId } });

        if (args.owedId !== undefined && owed === null) {
            return null;
        }

        // A row that names another owner waits for the cron, which sends it to the owner it names now.
        if (owed !== null && owed.ownerId !== thread.userId) {
            return null;
        }

        const userId = owed?.userId ?? args.userId;
        const until = owed?.until ?? args.until;
        const createdAt = owed?.routeCreatedAt ?? args.createdAt;

        const settle = async (): Promise<null> => {
            if (owed !== null) {
                await context.db.delete("pendingPinRestores", owed._id);
            }

            return null;
        };

        // An owner keeps no route to their own thread.
        if (thread.userId === userId) {
            return await settle();
        }

        // After the deadline, the route goes only with a pin that still needs it. An import into the account (a merge is moving its pins in)
        // is not finished, so its pin is not yet visible: the route stays until the import ends.
        // repo-rule-disable-next-line date-now-in-transaction -- the deadline is a write lease's end, so a slow mutation must see it pass
        if (Date.now() >= until) {
            const pins = await context.db
                .query("threadPins")
                .withIndex("by_user_and_thread", (q) => q.eq("userId", userId).eq("threadId", args.threadId))
                .take(1);

            if (pins.length === 0 && !(await hasAccountMove(context, userId, "importing"))) {
                return await settle();
            }
        }

        // Looked up for this owner, so a route the owner already has is found wherever it sits in the collaborator's routes.
        const route = await context.db.sharedPinRoutes.findFirst({
            consistency: "primary",
            where: { ownerId: thread.userId, threadId: args.threadId, userId },
        });

        if (route === null) {
            await context.db.insert("sharedPinRoutes", {
                createdAt,
                ownerId: thread.userId,
                threadId: args.threadId,
                userId,
            });
        }

        return await settle();
    });

/** A pending restore the queue has not run within this long is dispatched by the cron pass below. */
const PENDING_RESTORE_GRACE_MS = 60 * 1000;

/**
 * Owed restores one cron pass dispatches. Per row the pass patches the row (a read and a write, two statements) on top of its page read,
 * so 1 + 2 * PENDING_RESTORE_BATCH stays under the Worker's 50-statement budget.
 */
export const PENDING_RESTORE_BATCH = 20;
export const PENDING_RESTORE_WORST = 1 + 2 * PENDING_RESTORE_BATCH;

/**
 * The root cron's pass over the owed restores (`pendingPinRestores`). It takes the rows dispatched least recently and sends each to the owner
 * it names, where `restoreSharedPinRoutes` settles it. A row still there after its dispatch goes to the back of the line, so a row that cannot
 * settle yet (its thread is not on the owner's shard) does not hold back the rows behind it. Idempotent: a row the queue already settled is
 * gone, and a dispatch that repeats the restore changes nothing.
 */
export const dispatchPendingPinRestores = async (context: MutationCtx): Promise<void> => {
    const { now } = context;
    const { page } = await context.db.pendingPinRestores.findMany({
        consistency: "primary",
        limit: PENDING_RESTORE_BATCH,
        orderBy: [{ dispatchedAt: "asc" }],
        where: { dispatchedAt: { lte: now - PENDING_RESTORE_GRACE_MS } },
    });

    for (const row of page) {
        await runAfterOnShard(
            context.scheduler,
            0,
            internal.chat.pins.functions.restoreSharedPinRoutes,
            { createdAt: row.routeCreatedAt, owedId: row._id, threadId: row.threadId, until: row.until, userId: row.userId },
            row.ownerId,
        );
        await context.db.patch("pendingPinRestores", row._id, { dispatchedAt: now });
    }
};

export const restorePendingPinRoutes = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx: context }) => {
        await dispatchPendingPinRestores(context);

        return null;
    });

/**
 * Removes one batch of the caller's routes to a thread, once the caller holds no pin there: nothing is left to find through them. The
 * same rule runs when the last pin goes (`deletePin`). A full batch means more may remain, so a job on the thread owner's shard finishes
 * them (`finishPinRouteCleanup`); that job re-checks the pins and the in-flight writes, so it can run again safely.
 */
export const dropRoutesWithoutPins = async (
    context: MutationCtx,
    threadId: Id<"threads">,
    userId: string,
    writerId: string | null = null,
    refusal = false,
): Promise<void> => {
    const left = await context.db
        .query("threadPins")
        .withIndex("by_user_and_thread", (q) => q.eq("userId", userId).eq("threadId", threadId))
        .take(1);

    if (left.length > 0) {
        return;
    }

    // Nothing to remove, and the merge wait below reschedules itself: an owner, who keeps no route to their thread, schedules nothing.
    if ((await pinRouteOwnerOf(context.db, userId, threadId)) === null) {
        return;
    }

    // A guest merge is moving this account's pins, and the route it has not transferred yet is still the only way to find them: none is
    // taken until the merge ends. An erasure is not waited for: its drain removes every route, and a refused write takes back its own.
    if ((await isAccountMoving(context, userId, context.now)) && !(await isErasing(context, userId))) {
        await scheduleRouteCleanup(context, threadId, userId, { delayMs: PIN_WRITE_LEASE_MS, survivesRollback: refusal });

        return;
    }

    // A write in flight may still be using these routes, so none is taken while one is: the cleanup waits, and no delete has to be undone.
    // repo-rule-disable-next-line date-now-in-transaction -- a write's lease that ran out during this mutation is out
    if (await otherPinWritesInFlight(context, userId, writerId, Date.now())) {
        await scheduleRouteCleanup(context, threadId, userId, { delayMs: PIN_WRITE_LEASE_MS, survivesRollback: refusal });

        return;
    }

    // A guest merge can leave more than one route for the same user and thread, and a survivor is a link: every route goes, a batch at a time.
    const batch = refusal ? REFUSAL_ROUTE_BATCH : ROUTE_CLEANUP_BATCH;
    const { page } = await context.db.sharedPinRoutes.findMany({ consistency: "primary", limit: batch, where: { threadId, userId } });
    const first = page[0];

    if (first === undefined) {
        return;
    }

    // A refused write takes its routes back, so the restore it may owe is written first. A failure after the deletes below then cannot lose
    // it. The thread must be on this shard: without it the routes stay, since no restore could reach them. An owner needs no restore.
    let owedId: Id<"pendingPinRestores"> | null = null;

    if (refusal) {
        const thread = await systemDb(context).get("threads", threadId);

        if (thread?.userId === undefined) {
            return;
        }

        if (thread.userId !== userId) {
            // repo-rule-disable-next-line date-now-in-transaction -- the provisional deadline is a lease end, read on the same clock as the lease checks
            const written = Date.now();

            owedId = await context.db.insert("pendingPinRestores", {
                dispatchedAt: written,
                ownerId: thread.userId,
                routeCreatedAt: first.createdAt,
                threadId,
                // Provisional: the deadline is set below, once the writes still in flight are known.
                until: written + PIN_WRITE_LEASE_MS,
                userId,
            });
        }
    }

    for (const route of page) {
        await context.db.delete("sharedPinRoutes", route._id);
    }

    // The check above is not atomic with the delete: a write admitted after it may have read its route before the delete. That write
    // needs the batch back, so it is restored by a job that retries until the writes that need it have run out. The clock is read here,
    // not taken from the mutation's start: a lease that ran out during a slow mutation is out.
    // repo-rule-disable-next-line date-now-in-transaction -- a lease that ran out during a slow mutation is out, as the comment above says
    const now = Date.now();

    if (await otherPinWritesInFlight(context, userId, writerId, now)) {
        const until = (await pinWritesInFlightUntil(context, userId, now)) ?? now + PIN_WRITE_LEASE_MS;

        if (owedId !== null) {
            // The row gets the deadline of the writes still in flight, which the restore waits for.
            await context.db.patch("pendingPinRestores", owedId, { until });
        }

        await restoreRoutes(context, threadId, userId, first.createdAt, until, owedId);
        await scheduleRouteCleanup(context, threadId, userId, { delayMs: PIN_WRITE_LEASE_MS, survivesRollback: refusal });

        return;
    }

    // Nothing is in flight, so no route is needed and the row that owed one is settled.
    if (owedId !== null) {
        await context.db.delete("pendingPinRestores", owedId);
    }

    if (page.length < batch) {
        return;
    }

    await scheduleRouteCleanup(context, threadId, userId, { survivesRollback: refusal });
};

/**
 * One pass of a route cleanup, on the shard the thread is on: it does nothing where the thread is no longer (a guest merge moved it). It
 * waits while another admitted pin write of the account is in flight, then removes the routes it has no pin for (`dropRoutesWithoutPins`).
 */
export const finishRouteCleanup = async (context: MutationCtx, threadId: Id<"threads">, userId: string): Promise<void> => {
    const thread = await systemDb(context).get("threads", threadId);

    // This shard cannot see the pins of a thread that moved off it, so it takes no route here. The merge that moved it re-points the route
    // after the clear, so the route may name the new owner by now: the pass follows it there, where the thread is.
    if (!thread) {
        const movedTo = await pinRouteOwnerOf(context.db, userId, threadId);

        if (movedTo === null) {
            return;
        }

        if (movedTo !== currentUserShard()) {
            await runAfterOnShard(context.scheduler, 0, internal.chat.pins.functions.finishPinRouteCleanup, { threadId, userId }, movedTo);

            return;
        }

        // The route still names this shard, which no longer holds the thread: the owner's merge has cleared it but not yet re-pointed the
        // route. Wait for that merge and try again; once it has ended, nothing more is due here.
        if (await isAccountMoving(context, movedTo, context.now)) {
            await runAfterOnShard(context.scheduler, PIN_WRITE_LEASE_MS, internal.chat.pins.functions.finishPinRouteCleanup, { threadId, userId }, movedTo);
        }

        return;
    }

    // Nothing to remove: an owner keeps no route to their own thread, so a cleanup there schedules no further pass.
    const routeOwner = await pinRouteOwnerOf(context.db, userId, threadId);

    if (routeOwner === null) {
        return;
    }

    // The thread's owner is merging: the thread and its pins are moving to another shard, and this shard's view is partial until the
    // merge ends. The merge re-points the route to the new owner, so the pass waits and runs on the route's owner, which holds the thread
    // by then. It does not return here, since no further pass would ever run.
    if (thread.userId !== undefined && (await isAccountMoving(context, thread.userId, context.now))) {
        await runAfterOnShard(context.scheduler, PIN_WRITE_LEASE_MS, internal.chat.pins.functions.finishPinRouteCleanup, { threadId, userId }, routeOwner);

        return;
    }

    // repo-rule-disable-next-line date-now-in-transaction -- a write's lease that ran out during this mutation is out
    if (await otherPinWritesInFlight(context, userId, null, Date.now())) {
        await scheduleRouteCleanup(context, threadId, userId, { delayMs: PIN_WRITE_LEASE_MS });

        return;
    }

    await dropRoutesWithoutPins(context, threadId, userId);
};

/**
 * Finishes a route cleanup that `dropRoutesWithoutPins` left unfinished. It waits while another admitted pin write of the account is in
 * flight, since that write may still use the route, and then removes the next batch. Safe to run again: it only deletes routes the
 * caller has no pin for.
 */
export const finishPinRouteCleanup = internalMutation
    .input({ threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { threadId, userId }, ctx: context }) => {
        await finishRouteCleanup(context, threadId as Id<"threads">, userId);

        return null;
    });

/**
 * Writes a pin with its route. The route is a global row, outside this shard's transaction, so it is written BEFORE the pin: a
 * committed pin always has its route (erasure after a revoked grant finds the pin through it). A failed pin write leaves its route
 * behind on purpose. Removing it could race a concurrent writer that found the same route and is about to commit its own pin; a
 * route with no pin is harmless (every reader skips it), and account and thread deletion remove it.
 *
 * The one exception is a refusal: the account is being erased, so the route must not outlive it. A refused write can run after the
 * erasure's route drain (the route write is not in the refused transaction), so it takes the route back when the caller has no pin
 * on the thread and no other admitted write of the account is still in flight. A route that an in-flight write may still use stays:
 * the erasure waits for every admitted write to pass before it sweeps and drains, so such a route is drained with the rest.
 */
export const withSharedPinRoute = async <T>(
    context: MutationCtx,
    threadId: Id<"threads">,
    userId: string,
    now: number,
    write: () => Promise<T>,
    writerId: string | null = null,
): Promise<T> => {
    await recordSharedPinRoute(context, threadId, userId, now);

    try {
        return await write();
    } catch (error) {
        if (error instanceof LunoraError && error.code === "FORBIDDEN") {
            // The refusal is what the caller must see. A cleanup that fails is logged and left: the route it did not take back is harmless
            // (no pin reads it), and the erasure drains it.
            try {
                // This write's own lease goes first, so it does not hold back its own cleanup.
                if (writerId !== null) {
                    await releasePinWrite(context, userId, writerId);
                }

                await dropRoutesWithoutPins(context, threadId, userId, writerId, true);
            } catch (cleanupError) {
                chatLogger.error("[pins] a refused write's route cleanup failed; the refusal is returned", cleanupError);
            }
        }

        throw error;
    }
};

/**
 * Deletes one user's pins on one thread, on the thread owner's shard where a collaborator's pins are written. Account erasure calls it
 * for each route before the routes go (`gdpr/steps.ts#erasePinsOnOwnerShards`).
 */
export const eraseUserPinsOnThread = internalMutation
    .input({ threadId: v.id("threads"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args, ctx: context }) => {
        // One batch per call, so one transaction stays bounded; the caller repeats the call while `hasMore`. A deleted pin leaves the index.
        const batch = await context.db
            .query("threadPins")
            .withIndex("by_user_and_thread", (q) => q.eq("userId", args.userId).eq("threadId", args.threadId))
            .take(PIN_EXPORT_PAGE);

        for (const pin of batch) {
            await context.db.delete("threadPins", pin._id);
        }

        return { hasMore: batch.length === PIN_EXPORT_PAGE };
    });

/**
 * Moves one guest's pins on one thread to the new account, on the thread owner's shard, so a guest conversion keeps the pins the guest
 * made on a shared thread (`lib/account-merge.ts#runGuestMerge`). Moves nothing once an erasure of either account has begun
 * (`erasing`): the merge's lease lives on the new account's shard, out of reach here, so the erasure marker is the fence read
 * where the pins are written; a delivery that lost its lease while an erasure stopped the merge cannot hand the erased pins on.
 */
export const reassignUserPinsOnThread = internalMutation
    .input({ from: v.string().max(MAX_LENGTH.id), threadId: v.id("threads"), to: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ deferred: v.optional(v.boolean()), erasing: v.optional(v.boolean()), hasMore: v.boolean() }))
    .mutation(async ({ args, ctx: context }) => {
        // A cleanup candidate never confirmed and gone stale is a dead run's: removed, so it is neither an erasure nor a wait.
        await reclaimStaleCleanupCandidates(context, args.from, context.now);
        await reclaimStaleCleanupCandidates(context, args.to, context.now);

        const states = new Set([await erasureStateOf(context, args.from, context.now), await erasureStateOf(context, args.to, context.now)]);

        // Only an erasure stops the merge. A young unconfirmed candidate is the merge's own marker making the cleanup take it back: the
        // merge waits and calls again, keeping its progress.
        if (states.has("erasing")) {
            return { erasing: true, hasMore: false };
        }

        if (states.has("admitting")) {
            return { deferred: true, hasMore: false };
        }

        // One batch per call; the caller repeats it while `hasMore`. A pin the new account already has for the same document is dropped
        // instead of moved, so the account keeps one pin per document.
        const batch = await context.db
            .query("threadPins")
            .withIndex("by_user_and_thread", (q) => q.eq("userId", args.from).eq("threadId", args.threadId))
            .take(PIN_EXPORT_PAGE);

        for (const pin of batch) {
            const { documentId } = pin;
            const sameDocument =
                documentId === undefined
                    ? []
                    : await context.db
                          .query("threadPins")
                          .withIndex("by_user_and_document", (q) => q.eq("userId", args.to).eq("documentId", documentId))
                          .take(1);
            const [kept] = sameDocument;

            if (kept) {
                // The account keeps its one pin, and the guest's note is not lost with the duplicate: both notes are kept, in order.
                const notes = [kept.note, pin.note].filter((note): note is string => typeof note === "string" && note.length > 0);
                const merged = notes.join("\n\n");

                if (merged !== (kept.note ?? "")) {
                    await context.db.patch("threadPins", kept._id, { note: merged, updatedAt: context.now });
                }

                await context.db.delete("threadPins", pin._id);
            } else {
                await context.db.patch("threadPins", pin._id, { userId: args.to });
            }
        }

        return { hasMore: batch.length === PIN_EXPORT_PAGE };
    });

/**
 * A thread marked `deletingAt` is being deleted for good in pages (`agent/threads.ts`), so a pin made now would be erased by a later
 * page, or outlive the thread. Pins are refused from the moment the delete starts.
 */
const refuseWhileDeleting = async (context: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<void> => {
    const thread = await context.db.get("threads", threadId);

    if (thread?.deletingAt !== undefined) {
        throw new LunoraError("CONFLICT", "This chat is being deleted, so it cannot be pinned");
    }
};

export const createPin = authMutation
    .use(rateLimit("pins/create"))
    .input({
        imageIndex: v.optional(v.number().int().min(0).max(MAX_PINNED_IMAGE_INDEX)),
        // The image's key, a hash the web app matches against the message's images when the pin is shown; no address.
        imageKey: v.optional(v.string().max(MAX_LENGTH.short)),
        // Absent or "message" pins the whole message; "image" pins the image at `imageIndex`.
        kind: v.optional(vPinKind),
        messageId: v.string().max(MAX_LENGTH.id),
        messageRole: v.string().max(MAX_LENGTH.short),
        selectedText: v.optional(v.string().max(MAX_LENGTH.document)),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.string())
    .mutation(async ({ args: { imageIndex, imageKey, kind, messageId, messageRole, selectedText, threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;
        const { now } = context;

        if (!isPinShapeValid({ imageIndex, imageKey, kind })) {
            throw new LunoraError("BAD_REQUEST", "An image pin names the part it pins; a message pin names none");
        }

        // A pin is listed only through the thread's read grant (`getThreadPins`), so it is written only under that grant, locked or not.
        throwUnlessGranted(await threadGateOutcome(context, { level: "read", primary: true, threadId, unlockProof, userId }));
        await refuseWhileDeleting(context, threadId as Id<"threads">);

        // A refused write adds no lease; an admitted one adds its own, which lasts until it expires (`lib/account-moves.ts`).
        const writerId = await admitPinWriteAs(context, userId, now);

        if (writerId === null) {
            throw new LunoraError("FORBIDDEN", "Pins cannot be added while this account is being moved or erased");
        }

        const pinId = await withSharedPinRoute(
            context,
            threadId as Id<"threads">,
            userId,
            now,
            async () => {
                // The last check, after the route write and right before the insert. No external call sits between them, so an erasure
                // that fences this shard either runs before this check (the write is refused) or after the insert (its sweep sees the pin).
                // It reads the wall clock, not `now`: a write that stalled past its own lease must see that lease as expired.
                // repo-rule-disable-next-line date-now-in-transaction -- a write that stalled past its own lease must see it as expired, as the comment above says
                if (await refusesPinWrite(context, userId, Date.now(), writerId)) {
                    throw new LunoraError("FORBIDDEN", "Pins cannot be added while this account is being moved or erased");
                }

                return await context.db.insert("threadPins", {
                    createdAt: now,
                    // A message pin is stored as before (no kind), so old and new rows read the same.
                    ...(kind === "image" && { imageIndex, kind }),
                    ...(kind === "image" && imageKey !== undefined && { imageKey }),
                    messageId,
                    messageRole,
                    selectedText,
                    threadId: threadId as Id<"threads">,
                    updatedAt: now,
                    userId,
                });
            },
            writerId,
        );

        context.log.event("chat.create_pin", { hasSelectedText: selectedText !== undefined, kind: kind ?? "message", messageRole });

        return pinId;
    });

/**
 * Pins a finished visual or plan of the thread (`PINNABLE_DOCUMENT_KINDS`). The label is the document's own title, read
 * here rather than sent, and the pin quotes the message that made the document when it has one. Pinning a document that
 * is already pinned returns that pin, so one document is one pin.
 */
export const createDocumentPin = authMutation
    .use(rateLimit("pins/create"))
    .input({
        documentId: v.id("documents"),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.string())
    .mutation(async ({ args: { documentId, threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;
        const { now } = context;

        // Every document pin is read through the gate, locked or not: a thread the caller has no grant for is not found,
        // and an unlocked shared thread is readable only with its read grant. The grant is read from the primary, so a
        // replica that still holds a revoked grant cannot admit the write.
        throwUnlessGranted(await threadGateOutcome(context, { level: "read", primary: true, threadId, unlockProof, userId }));
        await refuseWhileDeleting(context, threadId as Id<"threads">);

        const document = await context.db.get("documents", documentId as Id<"documents">);

        if (!document || document.threadId !== threadId) {
            throw new LunoraError("NOT_FOUND", "Document not found in this chat");
        }

        if (!isPinnableDocumentKind(document.kind)) {
            throw new LunoraError("BAD_REQUEST", "Only visuals and plans can be pinned");
        }

        if (document.status === "streaming") {
            throw new LunoraError("BAD_REQUEST", "A document still being written cannot be pinned yet");
        }

        // A pin that already exists is returned as it is: no write, so no lease is renewed for it.
        const [existing] = await context.db
            .query("threadPins")
            .withIndex("by_user_and_document", (q) => q.eq("userId", userId).eq("documentId", document._id))
            .take(1);

        if (existing) {
            return existing._id;
        }

        // A refused write adds no lease; an admitted one adds its own, which lasts until it expires (`lib/account-moves.ts`).
        const writerId = await admitPinWriteAs(context, userId, now);

        if (writerId === null) {
            throw new LunoraError("FORBIDDEN", "Pins cannot be added while this account is being moved or erased");
        }

        const pinId = await withSharedPinRoute(
            context,
            threadId as Id<"threads">,
            userId,
            now,
            async () => {
                // The last check, as in `createPin`: after the route write, right before the insert.
                // repo-rule-disable-next-line date-now-in-transaction -- a write that stalled past its own lease must see it as expired
                if (await refusesPinWrite(context, userId, Date.now(), writerId)) {
                    throw new LunoraError("FORBIDDEN", "Pins cannot be added while this account is being moved or erased");
                }

                return await context.db.insert("threadPins", {
                    createdAt: now,
                    documentId: document._id,
                    documentKind: document.kind,
                    kind: "document",
                    messageId: document.messageId,
                    // Documents are made by the assistant, so the quoted message is an assistant message.
                    messageRole: "assistant",
                    selectedText: document.title,
                    threadId: threadId as Id<"threads">,
                    updatedAt: now,
                    userId,
                });
            },
            writerId,
        );

        context.log.event("chat.create_document_pin", { documentKind: document.kind });

        return pinId;
    });

export const updatePinNote = authMutation
    .use(rateLimit("pins/update"))
    .input({
        note: v.string().max(MAX_LENGTH.long),
        pinId: v.string().max(MAX_LENGTH.id),
        // The pin's thread: a collaborator's pin is stored on the thread owner's shard, and the call routes there by this id.
        threadId: v.optional(v.id("threads")),
    })
    .mutation(async ({ args: { note, pinId }, ctx: context }) => {
        const { userId } = context.user;
        const pin = await context.db.get("threadPins", pinId as Id<"threadPins">);

        if (!pin) {
            throw new LunoraError("NOT_FOUND", "Pin not found");
        }

        if (pin.userId !== userId) {
            throw new LunoraError("FORBIDDEN", "Cannot update another user's pin");
        }

        await context.db.patch("threadPins", pinId as Id<"threadPins">, {
            note,
            updatedAt: context.now,
        });
        context.log.event("chat.update_pin_note", { cleared: note.length === 0 });
    });

export const updatePinSelectedText = authMutation
    .use(rateLimit("pins/update"))
    .input({
        pinId: v.string().max(MAX_LENGTH.id),
        selectedText: v.string().max(MAX_LENGTH.document),
        // The pin's thread: a collaborator's pin is stored on the thread owner's shard, and the call routes there by this id.
        threadId: v.optional(v.id("threads")),
    })
    .mutation(async ({ args: { pinId, selectedText }, ctx: context }) => {
        const { userId } = context.user;
        const pin = await context.db.get("threadPins", pinId as Id<"threadPins">);

        if (!pin) {
            throw new LunoraError("NOT_FOUND", "Pin not found");
        }

        if (pin.userId !== userId) {
            throw new LunoraError("FORBIDDEN", "Cannot update another user's pin");
        }

        await context.db.patch("threadPins", pinId as Id<"threadPins">, {
            selectedText,
            updatedAt: context.now,
        });
        context.log.event("chat.update_pin_selected_text", { cleared: selectedText.length === 0 });
    });

export const deletePin = authMutation
    .use(rateLimit("pins/delete"))
    .input({
        pinId: v.string().max(MAX_LENGTH.id),
        // The pin's thread: a collaborator's pin is stored on the thread owner's shard, and the call routes there by this id.
        threadId: v.optional(v.id("threads")),
    })
    .mutation(async ({ args: { pinId }, ctx: context }) => {
        const { userId } = context.user;
        const pin = await context.db.get("threadPins", pinId as Id<"threadPins">);

        if (!pin) {
            throw new LunoraError("NOT_FOUND", "Pin not found");
        }

        if (pin.userId !== userId) {
            throw new LunoraError("FORBIDDEN", "Cannot delete another user's pin");
        }

        await context.db.delete("threadPins", pinId as Id<"threadPins">);

        // Only a collaborator holds a route to the thread. After this commits, the job finds the pin gone, or a pin a later write committed,
        // and removes the routes only if none is left.
        if ((await pinRouteOwnerOf(context.db, userId, pin.threadId)) !== null) {
            await scheduleRouteCleanup(context, pin.threadId, userId);
        }

        context.log.event("chat.delete_pin", { deleted: true });
    });
