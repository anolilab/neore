/**
 * The Events webhook delivery queue (`eventWebhookDeliveries`, part 2b), on the owner's shard. One row per (subscription, log
 * position) that matched, plus one `gap` row where retention skipped events. The shard sweep scans each live subscription's log
 * forward and queues the rows; a queued row is sent by `events-webhook-send.ts`, which claims it here and records the outcome here.
 *
 * Retries (SEP-3415, "Delivery model"): at most `MAX_ATTEMPTS` attempts, and no retry past `RETRY_WINDOW_MS` from the first. A
 * `410`, a `413` or a redirect is refused and never retried. Each attempt keeps the `webhook-id` and regenerates the timestamp
 * and the signature (that happens in the wire module, per attempt).
 *
 * The watermark (SEP-3415, "webhook event delivery"): the cursor a delivery carries is the position at or before which every event
 * is delivered or abandoned. It is the subscription's scan position, held back to just below its lowest pending delivery.
 *
 * Every queued row carries the `subscriptionLifetime` of the subscription that queued it. Ending a subscription deletes its row only
 * (`event-webhook-end.ts`); the rows it queued then belong to no live lifetime. They are orphans: never claimed, never counted in a
 * watermark, and drained here in bounded batches (as the due loop meets them while another subscription is live). Settled rows are purged after `SETTLED_RETENTION_MS`.
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { isHostApproved } from "../auth/event-webhook-hosts";
import { enqueueJob, enqueueJobAfterCommit } from "../lib/job-queue";
import { noteShardDue } from "../lib/shard-housekeeping";
import { isThreadLocked } from "../lib/thread-lock";
import { endSubscription } from "./event-webhook-end";
import { MAX_SUBSCRIPTIONS, subscriptionIdOf } from "./events-webhook";
import { messageIdOf } from "./events-webhook-wire";

export const MAX_ATTEMPTS = 4;
/** The wait after failed attempts 1, 2 and 3. */
export const BACKOFF_MS = [60_000, 180_000, 420_000];
export const RETRY_WINDOW_MS = 15 * 60 * 1000;
/** A claimed delivery's lease: the sweep and the sender both leave it alone until it lapses. Longer than one attempt's deadline. */
export const LEASE_MS = 2 * 60 * 1000;

export const SCAN_BATCH = 100;
const DUE_BATCH = 50;
/** Pages of subscriptions one sweep reads: a ceiling, far above the one account's cap a shard holds. */
const MAX_SUBSCRIPTION_PAGES = 50;

/** Rows one sweep deletes per kind (orphans, settled): far below the 50,000-write limit of a transaction, and a page small enough to read. */
export const DRAIN_BATCH = 1000;
/** How long a delivered or abandoned row is kept before the sweep deletes it. */
export const SETTLED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

type Db = Pick<MutationCtx, "db">;

/** What a send needs, read on the claim. `data` is the event's payload as JSON text, `{}` for a gap. */
export const vDeliveryWork = v.object({
    attempt: v.number(),
    cursorSeq: v.number(),
    data: v.string(),
    eventId: v.string(),
    kind: v.string(),
    name: v.string(),
    secretCiphertext: v.string(),
    subscriptionId: v.string(),
    timestamp: v.number(),
    url: v.string(),
    userId: v.string(),
    webhookId: v.string(),
});

export type DeliveryWork = Infer<typeof vDeliveryWork>;

export const vOutcome = v.object({ category: v.string(), kind: v.string() });

/**
 * The highest seq the retention sweep has expired for `userId`: the poll's own gap rule (`events.ts`, `prunedThrough`). A gap is
 * reported only behind it, so a chat's deleted or hidden events leave none.
 */
const prunedThroughOf = async (ctx: Db, userId: string): Promise<number> => {
    // From the primary, as the poll reads it: a replica that lags a prune would hide the gap.
    const watermark = await ctx.db.mcpEventWatermarks.findFirst({ consistency: "primary", where: { userId } });

    return watermark?.prunedThrough ?? 0;
};

/**
 * The cursor position for a subscription: its scan position, held back below its lowest pending delivery. `exceptId` is a row that
 * does not hold the cursor back: a gap, whose position is its own (the cursor it carries is its seq, not the row below it).
 */
export const watermarkFor = async (
    ctx: Db,
    userId: string,
    keyHash: string,
    lifetime: string,
    scanSeq: number,
    exceptId?: Id<"eventWebhookDeliveries">,
): Promise<number> => {
    // Pending rows of this lifetime only, lowest seq first: settled rows and an earlier lifetime's orphans are never read, so the
    // bound holds however many have accumulated.
    const { page } = await ctx.db.eventWebhookDeliveries.findMany({
        limit: 2,
        orderBy: [{ seq: "asc" }],
        where: { keyHash, status: "pending", subscriptionLifetime: lifetime, userId },
    });
    const lowest = page.find((row) => row._id !== exceptId);

    return lowest === undefined ? scanSeq : Math.min(scanSeq, lowest.seq - 1);
};

/** The poll's predicate (`hiddenByThread` in `events.ts`): a locked or trashed chat. Each thread is read once per call, from the primary. */
const hiddenThreadsOf = (ctx: Db) => {
    const cache = new Map<string, boolean>();

    return async (data: string): Promise<boolean> => {
        const { threadId } = JSON.parse(data) as { threadId?: unknown };

        if (typeof threadId !== "string") {
            return false;
        }

        const known = cache.get(threadId);

        if (known !== undefined) {
            return known;
        }

        // Only the lock and trash state are needed, so the rest of a large chat's document is not returned.
        const thread = (await ctx.db.threads.findFirst({
            consistency: "primary",
            select: ["lockedAt", "deleted"],
            where: { _id: threadId as Id<"threads"> },
        })) as { deleted?: boolean; lockedAt?: number | null } | null;
        const isHidden = thread !== null && (isThreadLocked(thread) || thread.deleted === true);

        cache.set(threadId, isHidden);

        return isHidden;
    };
};

const matchesArguments = (argumentsKey: string, data: string): boolean => {
    if (argumentsKey === "{}") {
        return true;
    }

    const { threadId } = JSON.parse(argumentsKey) as { threadId?: unknown };

    return (JSON.parse(data) as { threadId?: unknown }).threadId === threadId;
};

interface QueueInput {
    eventId: string;
    keyHash: string;
    kind: "event" | "gap";
    name: string;
    seq: number;
    subscriptionLifetime: string;
    timestamp: number;
    userId: string;
}

const insertDelivery = async (ctx: Db, input: QueueInput, now: number): Promise<void> => {
    await ctx.db.insert("eventWebhookDeliveries", {
        attempts: 0,
        createdAt: now,
        eventId: input.eventId,
        firstAttemptAt: 0,
        keyHash: input.keyHash,
        kind: input.kind,
        lastError: "",
        leaseUntil: 0,
        name: input.name,
        nextAttemptAt: now,
        seq: input.seq,
        status: "pending",
        subscriptionLifetime: input.subscriptionLifetime,
        timestamp: input.timestamp,
        updatedAt: now,
        userId: input.userId,
        webhookId: messageIdOf(),
    });
};

const finish = async (ctx: Db, row: { _id: Id<"eventWebhookDeliveries"> }, status: string, lastError: string, now: number): Promise<void> => {
    await ctx.db.patch("eventWebhookDeliveries", row._id, { inFlightUntil: 0, lastError, leaseUntil: 0, status, updatedAt: now });
};

/**
 * Claims one queued delivery for an attempt: returns what the send needs, or `null` when there is nothing to send (already
 * settled, or its subscription has ended or lost its host, which settles it here).
 */
export const claimOn = async (ctx: Db, deliveryId: Id<"eventWebhookDeliveries">, now: number): Promise<DeliveryWork | null> => {
    const row = await ctx.db.get("eventWebhookDeliveries", deliveryId);

    // One attempt at a time: a redelivered job, or a second sweep's send, finds the attempt in flight, or a retry not yet due, and leaves it.
    if (!row || row.status !== "pending" || (row.inFlightUntil ?? 0) > now || row.nextAttemptAt > now) {
        return null;
    }

    const sub = await ctx.db.eventWebhookSubscriptions.findFirst({ where: { keyHash: row.keyHash, userId: row.userId } });

    // A row of an earlier lifetime of the same key is an orphan: the subscription that queued it has ended.
    if (!sub || sub.expiresAt <= now || sub.subscriptionLifetime !== row.subscriptionLifetime) {
        await finish(ctx, row, "abandoned", "subscription_ended", now);

        return null;
    }

    if (!(await isHostApproved(ctx, row.userId, new URL(sub.url).hostname))) {
        await finish(ctx, row, "abandoned", "host_not_approved", now);

        return null;
    }

    // The retry budget, checked before anything is sent: a row whose attempts are used up, or whose window has passed while it waited, is abandoned.
    // The window is measured from the first attempt, which is 0 until one is made, so a first attempt is never past it.
    if (row.attempts >= MAX_ATTEMPTS || (row.firstAttemptAt !== 0 && now - row.firstAttemptAt > RETRY_WINDOW_MS)) {
        await finish(ctx, row, "abandoned", "retry_budget_spent", now);

        return null;
    }

    let data = "{}";
    // A payload pruned from the log between queueing and claiming is reported as a gap at its position, rather than dropped without a notice.
    let { kind } = row;

    if (row.kind === "event") {
        const event = await ctx.db.mcpEvents.findFirst({ where: { seq: row.seq, userId: row.userId } });

        if (event) {
            // The chat may have been locked or trashed since the row was queued: the payload is not handed to the callback then.
            if (await hiddenThreadsOf(ctx)(event.data)) {
                await finish(ctx, row, "abandoned", "event_hidden", now);

                return null;
            }

            data = event.data;
        } else if (row.seq <= (await prunedThroughOf(ctx, row.userId))) {
            kind = "gap";
        } else {
            // Gone but not retention's: the chat was deleted or trashed, which leaves no gap, as the poll leaves none.
            await finish(ctx, row, "abandoned", "event_removed", now);

            return null;
        }
    }

    // A gap carries its own position, held back only by an earlier pending row. An event carries the position before itself, which its own row also holds back.
    const cursorSeq =
        kind === "gap"
            ? await watermarkFor(ctx, row.userId, row.keyHash, row.subscriptionLifetime, row.seq, row._id)
            : await watermarkFor(ctx, row.userId, row.keyHash, row.subscriptionLifetime, sub.scanSeq);

    await ctx.db.patch("eventWebhookDeliveries", row._id, {
        attempts: row.attempts + 1,
        firstAttemptAt: row.firstAttemptAt === 0 ? now : row.firstAttemptAt,
        inFlightUntil: now + LEASE_MS,
        leaseUntil: now + LEASE_MS,
        updatedAt: now,
    });

    return {
        attempt: row.attempts + 1,
        cursorSeq,
        data,
        eventId: row.eventId,
        kind,
        name: row.name,
        secretCiphertext: sub.secretCiphertext,
        subscriptionId: subscriptionIdOf(row.keyHash),
        timestamp: row.timestamp,
        url: sub.url,
        userId: row.userId,
        webhookId: row.webhookId,
    };
};

/**
 * Records one attempt's outcome. A delivered or refused row settles. A failed row is retried after its backoff, unless it has used
 * its attempts or the next try would fall past the retry window, in which case it is abandoned. An outcome for an attempt other than
 * the row's current one (`attempt` is the claim's number) is stale and is ignored.
 */
export const recordAttemptOn = async (
    ctx: Db,
    deliveryId: Id<"eventWebhookDeliveries">,
    attempt: number,
    outcome: { category: string; kind: string },
    now: number,
): Promise<void> => {
    const row = await ctx.db.get("eventWebhookDeliveries", deliveryId);

    if (!row || row.status !== "pending" || row.attempts !== attempt) {
        return;
    }

    if (outcome.kind === "delivered") {
        await finish(ctx, row, "delivered", "", now);

        return;
    }

    if (outcome.kind === "refused") {
        await finish(ctx, row, "abandoned", outcome.category, now);

        return;
    }

    const backoff = BACKOFF_MS[Math.min(row.attempts - 1, BACKOFF_MS.length - 1)] ?? 0;
    const retryAt = now + backoff;

    if (row.attempts >= MAX_ATTEMPTS || retryAt - row.firstAttemptAt > RETRY_WINDOW_MS) {
        await finish(ctx, row, "abandoned", outcome.category, now);

        return;
    }

    await ctx.db.patch("eventWebhookDeliveries", row._id, {
        inFlightUntil: 0,
        lastError: outcome.category,
        leaseUntil: 0,
        nextAttemptAt: retryAt,
        updatedAt: now,
    });
    // The retry is due at `retryAt`: the shard's tick is armed for it, so the retry is sent then rather than on the daily sweep.
    await noteShardDue(ctx, retryAt, row.userId);
};

/** The effects a sweep asks for: a send of one queued delivery, or the terminated notice for a removed host. */
export interface DispatchEffects {
    deliver: (deliveryId: Id<"eventWebhookDeliveries">, userId: string) => Promise<void>;
    terminate: (input: { secretCiphertext: string; subscriptionId: string; url: string; userId: string }) => Promise<void>;
}

/**
 * Scans each live subscription's log forward from its position, queues a delivery for each match (and a gap row where retention
 * skipped events), drains the rows of ended subscriptions and purges old settled rows (one bounded batch each), then queues the due
 * deliveries. A subscription whose host has left the allowlist is ended here (its row deleted first, its deliveries drained as
 * orphans), and its `terminated` notice is queued.
 */
export const dispatchOn = async (ctx: Db, now: number, effects: DispatchEffects): Promise<{ queued: number }> => {
    // Every subscription row of the shard, expired ones included: an expired row still owns its lifetime until it is reaped, and
    // `claimOn` settles its deliveries. Read page by page up to a ceiling, so a shard with more rows than one page is still scanned
    // whole; only a read that hit the ceiling is partial and re-arms the shard.
    const stored: Doc<"eventWebhookSubscriptions">[] = [];
    let subsDone = false;
    let subsCursor: string | undefined;

    for (let read = 0; read < MAX_SUBSCRIPTION_PAGES && !subsDone; read += 1) {
        const subsPage = await ctx.db.eventWebhookSubscriptions.findMany({
            consistency: "primary",
            cursor: subsCursor,
            limit: MAX_SUBSCRIPTIONS,
            orderBy: [{ _creationTime: "asc" }],
        });

        stored.push(...subsPage.page);
        subsDone = subsPage.isDone;
        subsCursor = subsPage.continueCursor ?? undefined;
    }

    // A row written before lifetimes existed has no verification record to rely on: it is not scanned and not sent, and its owner's
    // next subscribe gives it one. `claimOn` settles anything queued for it.
    const all: (Doc<"eventWebhookSubscriptions"> & { subscriptionLifetime: string })[] = [];

    for (const sub of stored) {
        if (sub.subscriptionLifetime !== undefined) {
            all.push({ ...sub, subscriptionLifetime: sub.subscriptionLifetime });
        }
    }

    const known = new Set(all.map((sub) => sub.subscriptionLifetime));
    let shardKey = all[0]?.userId;
    // Work the store reports as unfinished is armed to come back for it, rather than waiting for a wake.
    let morePending = !subsDone;
    const prunedThrough = new Map<string, number>();
    const hidden = hiddenThreadsOf(ctx);

    for (const sub of all) {
        if (sub.expiresAt <= now) {
            continue;
        }

        if (!(await isHostApproved(ctx, sub.userId, new URL(sub.url).hostname))) {
            await endSubscription(ctx, sub, now);
            known.delete(sub.subscriptionLifetime);
            await effects.terminate({
                secretCiphertext: sub.secretCiphertext,
                subscriptionId: subscriptionIdOf(sub.keyHash),
                url: sub.url,
                userId: sub.userId,
            });

            continue;
        }

        let { scanSeq } = sub;
        let pruned = prunedThrough.get(sub.userId);

        if (pruned === undefined) {
            pruned = await prunedThroughOf(ctx, sub.userId);
            prunedThrough.set(sub.userId, pruned);
        }

        // The poll's rule: a gap only where retention pruned past the position, never for a deleted or hidden chat's events.
        if (scanSeq < pruned) {
            await insertDelivery(
                ctx,
                {
                    eventId: "",
                    keyHash: sub.keyHash,
                    kind: "gap",
                    name: "",
                    seq: pruned,
                    subscriptionLifetime: sub.subscriptionLifetime,
                    timestamp: 0,
                    userId: sub.userId,
                },
                now,
            );
            scanSeq = pruned;
        }

        const { isDone: rowsDone, page: rows } = await ctx.db.mcpEvents.findMany({
            limit: SCAN_BATCH,
            orderBy: [{ seq: "asc" }],
            where: { seq: { gt: scanSeq }, userId: sub.userId },
        });

        morePending ||= !rowsDone;

        for (const row of rows) {
            scanSeq = row.seq;

            // A locked or trashed chat's events are kept from the callback, as the poll keeps them from its caller.
            if (row.timestamp >= sub.minTimestamp && row.name === sub.name && matchesArguments(sub.argumentsKey, row.data) && !(await hidden(row.data))) {
                await insertDelivery(
                    ctx,
                    {
                        eventId: row.eventId,
                        keyHash: sub.keyHash,
                        kind: "event",
                        name: row.name,
                        seq: row.seq,
                        subscriptionLifetime: sub.subscriptionLifetime,
                        timestamp: row.timestamp,
                        userId: sub.userId,
                    },
                    now,
                );
            }
        }

        if (scanSeq !== sub.scanSeq) {
            await ctx.db.patch("eventWebhookSubscriptions", sub._id, { scanSeq, updatedAt: now });
        }
    }

    // Orphans: rows whose lifetime no subscription holds. With no live lifetime every row is one, so a batch is read and deleted whole.
    // With live ones no index can seek "not in", so an orphan is deleted where the due loop meets it instead, and a settled one by the
    // retention purge: nothing is read here that is not deleted. Only when the subscription read was complete: `known` is then
    // every live lifetime, where a partial page would drain a live row.
    if (subsDone && known.size === 0) {
        const { isDone: orphansDone, page: orphans } = await ctx.db.eventWebhookDeliveries.findMany({ limit: DRAIN_BATCH, where: {} });

        for (const row of orphans) {
            await ctx.db.delete("eventWebhookDeliveries", row._id);
        }

        shardKey ??= orphans[0]?.userId;
        morePending ||= !orphansDone;
    }

    // Settled rows past their retention, one batch per status.
    for (const status of ["delivered", "abandoned"]) {
        const { isDone: settledDone, page: settled } = await ctx.db.eventWebhookDeliveries.findMany({
            limit: DRAIN_BATCH,
            where: { status, updatedAt: { lt: now - SETTLED_RETENTION_MS } },
        });

        for (const row of settled) {
            await ctx.db.delete("eventWebhookDeliveries", row._id);
        }

        morePending ||= !settledDone;
    }

    const { isDone: dueDone, page: due } = await ctx.db.eventWebhookDeliveries.findMany({
        limit: DUE_BATCH,
        where: { nextAttemptAt: { lte: now }, status: "pending" },
    });
    let queued = 0;
    let leased = false;
    let earliestLease = Infinity;

    morePending ||= !dueDone;

    for (const row of due) {
        shardKey ??= row.userId;

        // An orphan is not sent: its subscription has ended, so it is deleted here. With a partial subscription read the live set is
        // unknown, so the check is left to the claim, which reads the row's own subscription.
        if (subsDone && !known.has(row.subscriptionLifetime)) {
            await ctx.db.delete("eventWebhookDeliveries", row._id);

            continue;
        }

        if (row.leaseUntil > now) {
            // Its lease may lapse after this sweep's wake fires, so the shard is armed for the earliest one.
            earliestLease = Math.min(earliestLease, row.leaseUntil);

            continue;
        }

        await ctx.db.patch("eventWebhookDeliveries", row._id, { leaseUntil: now + LEASE_MS, updatedAt: now });
        await effects.deliver(row._id, row.userId);
        queued += 1;
        leased = true;
    }

    // A leased delivery whose outcome is lost is due again when its lease lapses: the shard is armed for that moment, since the
    // sweep may not come back for it. Work a full page left behind is armed for now.
    if (leased) {
        earliestLease = Math.min(earliestLease, now + LEASE_MS);
    }

    if (earliestLease !== Infinity) {
        await noteShardDue(ctx, earliestLease, shardKey);
    }

    if (morePending) {
        await noteShardDue(ctx, now, shardKey);
    }

    return { queued };
};

export const claimDelivery = internalMutation
    .input({ deliveryId: v.id("eventWebhookDeliveries") })
    .output(v.union(v.null(), vDeliveryWork))
    .mutation(async ({ args, ctx }) => await claimOn(ctx, args.deliveryId, ctx.now));

export const recordAttempt = internalMutation
    .input({ attempt: v.number(), deliveryId: v.id("eventWebhookDeliveries"), outcome: vOutcome })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await recordAttemptOn(ctx, args.deliveryId, args.attempt, args.outcome, ctx.now);

        return null;
    });

/** The shard sweep (`lib/shard-housekeeping.ts`): queues matches and due sends, and ends subscriptions whose host was removed. */
export const dispatchEventWebhooks = internalMutation.output(v.object({ queued: v.number() })).mutation(
    async ({ ctx }) =>
        await dispatchOn(ctx, ctx.now, {
            deliver: async (deliveryId, userId) => {
                await enqueueJob(internal.public_api.events_webhook_send.sendDelivery, { deliveryId }, { shardKey: userId });
            },
            // The notice claims nothing, so it must not go out for a sweep that failed and left the subscription in place.
            terminate: async (input) => {
                await enqueueJobAfterCommit(ctx, internal.public_api.events_webhook_send.sendTerminated, input, { shardKey: input.userId });
            },
        }),
);
