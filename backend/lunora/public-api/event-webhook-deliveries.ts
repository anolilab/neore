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
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { isHostApproved } from "../auth/event-webhook-hosts";
import { enqueueJob } from "../lib/job-queue";
import { noteShardDue } from "../lib/shard-housekeeping";
import { MAX_SUBSCRIPTIONS, subscriptionIdOf } from "./events-webhook";
import { messageIdOf } from "./events-webhook-wire";

export const MAX_ATTEMPTS = 4;
/** The wait after failed attempts 1, 2 and 3. */
export const BACKOFF_MS = [60_000, 180_000, 420_000];
export const RETRY_WINDOW_MS = 15 * 60 * 1000;
/** A claimed delivery's lease: the sweep and the sender both leave it alone until it lapses. Longer than one attempt's deadline. */
export const LEASE_MS = 2 * 60 * 1000;

const SCAN_BATCH = 100;
const DUE_BATCH = 50;
const PENDING_BATCH = 500;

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
 * The position after which an empty or pruned log resumes: the seq of its oldest kept row, or, when it keeps none, the one after
 * the watermark (the same rule `events/poll` and `events/subscribe` use). The newest seq is the watermark's, never a row's.
 */
const oldestPositionOf = async (ctx: Db, userId: string): Promise<number> => {
    const row = await ctx.db.mcpEvents.findFirst({ orderBy: [{ seq: "asc" }], where: { userId } });

    if (row) {
        return row.seq;
    }

    const watermark = await ctx.db.mcpEventWatermarks.findFirst({ where: { userId } });

    return (watermark?.seq ?? 0) + 1;
};

/**
 * The cursor position for a subscription: its scan position, held back below its lowest pending delivery. `exceptId` is a row that
 * does not hold the cursor back: a gap, whose position is its own (the cursor it carries is its seq, not the row below it).
 */
export const watermarkFor = async (ctx: Db, userId: string, keyHash: string, scanSeq: number, exceptId?: Id<"eventWebhookDeliveries">): Promise<number> => {
    // Pending rows only, lowest seq first: settled rows are never read, so the bound holds however many have accumulated.
    const { page } = await ctx.db.eventWebhookDeliveries.findMany({
        limit: 2,
        orderBy: [{ seq: "asc" }],
        where: { keyHash, status: "pending", userId },
    });
    const lowest = page.find((row) => row._id !== exceptId);

    return lowest === undefined ? scanSeq : Math.min(scanSeq, lowest.seq - 1);
};

/** Erases every delivery of a subscription (unsubscribe, expiry, a removed host), one page at a time until none is left. */
export const deleteDeliveriesOf = async (ctx: Db, userId: string, keyHash: string): Promise<void> => {
    for (;;) {
        const { page } = await ctx.db.eventWebhookDeliveries.findMany({ limit: PENDING_BATCH, where: { keyHash, userId } });

        if (page.length === 0) {
            return;
        }

        for (const row of page) {
            await ctx.db.delete("eventWebhookDeliveries", row._id);
        }
    }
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

    if (!sub || sub.expiresAt <= now) {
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
            data = event.data;
        } else {
            kind = "gap";
        }
    }

    // A gap carries its own position, held back only by an earlier pending row. An event carries the position before itself, which its own row also holds back.
    const cursorSeq =
        kind === "gap" ? await watermarkFor(ctx, row.userId, row.keyHash, row.seq, row._id) : await watermarkFor(ctx, row.userId, row.keyHash, sub.scanSeq);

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
 * skipped events), then queues the due deliveries. A subscription whose host has left the allowlist is ended here, its
 * deliveries with it, and its `terminated` notice is queued.
 */
export const dispatchOn = async (ctx: Db, now: number, effects: DispatchEffects): Promise<{ queued: number }> => {
    const { isDone: subsDone, page: subs } = await ctx.db.eventWebhookSubscriptions.findMany({ limit: MAX_SUBSCRIPTIONS, where: { expiresAt: { gt: now } } });
    // Work the store reports as unfinished is armed to come back for it, rather than waiting for a wake. A page that is exactly
    // full but done (a shard at the subscription cap) does not re-arm the shard.
    let morePending = !subsDone;

    for (const sub of subs) {
        if (!(await isHostApproved(ctx, sub.userId, new URL(sub.url).hostname))) {
            await deleteDeliveriesOf(ctx, sub.userId, sub.keyHash);
            await ctx.db.delete("eventWebhookSubscriptions", sub._id);
            await effects.terminate({
                secretCiphertext: sub.secretCiphertext,
                subscriptionId: subscriptionIdOf(sub.keyHash),
                url: sub.url,
                userId: sub.userId,
            });

            continue;
        }

        let { scanSeq } = sub;
        const oldest = await oldestPositionOf(ctx, sub.userId);

        if (scanSeq + 1 < oldest) {
            await insertDelivery(ctx, { eventId: "", keyHash: sub.keyHash, kind: "gap", name: "", seq: oldest - 1, timestamp: 0, userId: sub.userId }, now);
            scanSeq = oldest - 1;
        }

        const { isDone: rowsDone, page: rows } = await ctx.db.mcpEvents.findMany({
            limit: SCAN_BATCH,
            orderBy: [{ seq: "asc" }],
            where: { seq: { gt: scanSeq }, userId: sub.userId },
        });

        morePending ||= !rowsDone;

        for (const row of rows) {
            scanSeq = row.seq;

            if (row.timestamp >= sub.minTimestamp && row.name === sub.name && matchesArguments(sub.argumentsKey, row.data)) {
                await insertDelivery(
                    ctx,
                    { eventId: row.eventId, keyHash: sub.keyHash, kind: "event", name: row.name, seq: row.seq, timestamp: row.timestamp, userId: sub.userId },
                    now,
                );
            }
        }

        if (scanSeq !== sub.scanSeq) {
            await ctx.db.patch("eventWebhookSubscriptions", sub._id, { scanSeq, updatedAt: now });
        }
    }

    const { isDone: dueDone, page: due } = await ctx.db.eventWebhookDeliveries.findMany({
        limit: DUE_BATCH,
        where: { nextAttemptAt: { lte: now }, status: "pending" },
    });
    let queued = 0;
    let leased = false;

    morePending ||= !dueDone;

    for (const row of due) {
        if (row.leaseUntil > now) {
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
        await noteShardDue(ctx, now + LEASE_MS);
    }

    if (morePending) {
        await noteShardDue(ctx, now);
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
            terminate: async (input) => {
                await enqueueJob(internal.public_api.events_webhook_send.sendTerminated, input, { shardKey: input.userId });
            },
        }),
);
