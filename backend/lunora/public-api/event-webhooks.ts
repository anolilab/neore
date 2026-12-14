/**
 * The Events webhook subscription store (`eventWebhookSubscriptions`), on the owner's shard. One row per subscription key. The
 * internal functions here are what the router calls; the plain functions are what the tests drive, with an explicit `now`.
 *
 * A subscription holds a `scanSeq`: the last log position it has been scanned to. The sweep in `event-webhook-deliveries.ts` moves
 * it; the cursor the client persists is the watermark derived from it (`watermarkFor`).
 *
 * A subscription is written only after its callback has verified (`recordVerification`): nothing is queued for an unconfirmed URL.
 */
import { LunoraError, v } from "lunorash/server";

import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { isHostApproved } from "../auth/event-webhook-hosts";
import { watermarkFor } from "./event-webhook-deliveries";
import { endSubscription } from "./event-webhook-end";
import { hasAccountMove, isErasing } from "../lib/account-moves";
import { noteShardDue } from "../lib/shard-housekeeping";
import { MAX_SUBSCRIPTIONS } from "./events-webhook";

/** A subscribe whose expiry wake is not written is refused, so the client retries it (`lib/shard-housekeeping.ts`). */
const WAKE_NOT_WRITTEN = "The subscription's expiry wake could not be written, so it is not stored; retry the subscribe.";

/** Expired rows reclaimed per sweep call. The sweep runs again on the next tick while it reports more. */
const REAP_BATCH = 200;

/** How long a successful verification covers a (principal, URL) pair's later subscribes. */
export const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

export interface SubscribeWrite {
    argumentsKey: string;
    /** The decoded cursor: the position replay starts after. `null` is "start from now". */
    cursorSeq: number | null;
    grantedTtlMs: number;
    host: string;
    id: string;
    keyHash: string;
    maxAgeMs: number | null;
    name: string;
    principal: string;
    /** The verification ran just now and passed: cache it for this (principal, URL). */
    recordVerification: boolean;
    secretCiphertext: string;
    url: string;
    userId: string;
}

interface VerificationKey {
    principal: string;
    url: string;
    userId: string;
}

/** Whether a verification for this (principal, URL) is still inside its window. */
export const verificationCachedOn = async (ctx: Pick<QueryCtx, "db">, key: VerificationKey, now: number): Promise<boolean> => {
    const row = await ctx.db.eventWebhookVerifications.findFirst({ where: { principal: key.principal, url: key.url, userId: key.userId } });

    return row !== null && row !== undefined && row.verifiedUntil > now;
};

const recordVerificationOn = async (ctx: Pick<MutationCtx, "db">, key: VerificationKey, now: number): Promise<void> => {
    const row = await ctx.db.eventWebhookVerifications.findFirst({ where: { principal: key.principal, url: key.url, userId: key.userId } });

    if (row) {
        await ctx.db.patch("eventWebhookVerifications", row._id, { verifiedUntil: now + VERIFICATION_TTL_MS });

        return;
    }

    await ctx.db.insert("eventWebhookVerifications", {
        createdAt: now,
        principal: key.principal,
        url: key.url,
        userId: key.userId,
        verifiedUntil: now + VERIFICATION_TTL_MS,
    });
};

export type SubscribeOutcome =
    | { cursorSeq: number; expiresAt: number; kind: "granted"; truncated: boolean }
    | { kind: "account_erasing" }
    | { kind: "account_merging" }
    | { kind: "host_not_approved" }
    | { kind: "limit" };

/**
 * The mutation's answer on the wire: a flat object, with `refusal` set exactly when nothing was granted (the numbers are then 0).
 * A union of objects is typed `unknown` by the generated client, so the outcome is flattened here and rebuilt by the caller.
 */
const vSubscribeWire = v.object({
    cursorSeq: v.number(),
    expiresAt: v.number(),
    refusal: v.union(v.null(), v.literal("account_erasing"), v.literal("account_merging"), v.literal("host_not_approved"), v.literal("limit")),
    truncated: v.boolean(),
});

const toWire = (outcome: SubscribeOutcome) =>
    outcome.kind === "granted"
        ? { cursorSeq: outcome.cursorSeq, expiresAt: outcome.expiresAt, refusal: null, truncated: outcome.truncated }
        : { cursorSeq: 0, expiresAt: 0, refusal: outcome.kind, truncated: false };

/**
 * Creates the subscription, or refreshes it when a live one has the same key.
 *
 * A live refresh resets the TTL and replaces the secret, and its cursor is a no-op: the spec's "at or behind" rule, since the
 * subscription already has a position. An absent or expired key starts fresh at the supplied cursor, or at the log's end.
 * `truncated` is set when the cursor is behind what retention has pruned (the position then moves to `prunedThrough`, as `events/poll` does).
 */
export const subscribeOn = async (ctx: Pick<MutationCtx, "db">, input: SubscribeWrite, now: number): Promise<SubscribeOutcome> => {
    // The erasure's final drain of subscriptions runs after its marker is set, so a row written once the marker is there would survive it.
    if (await isErasing(ctx, input.userId)) {
        return { kind: "account_erasing" };
    }

    // A merge into another account ends this account's subscriptions when it clears them, so a subscription written meanwhile would not last.
    if (await hasAccountMove(ctx, input.userId, "merging")) {
        return { kind: "account_merging" };
    }

    if (!(await isHostApproved(ctx, input.userId, input.host))) {
        return { kind: "host_not_approved" };
    }

    const existing = await ctx.db.eventWebhookSubscriptions.findFirst({ where: { keyHash: input.keyHash, userId: input.userId } });
    const expiresAt = now + input.grantedTtlMs;

    if (existing && existing.expiresAt > now) {
        // A live refresh keeps the subscription's lifetime, so the deliveries it has queued stay its own (a row that has none takes one).
        const subscriptionLifetime = existing.subscriptionLifetime ?? crypto.randomUUID();

        await ctx.db.patch("eventWebhookSubscriptions", existing._id, {
            expiresAt,
            secretCiphertext: input.secretCiphertext,
            subscriptionLifetime,
            updatedAt: now,
        });

        if (input.recordVerification) {
            await recordVerificationOn(ctx, { principal: input.principal, url: input.url, userId: input.userId }, now);
        }

        // A dormant shard is reaped only when the tick reaches it: wake it at this expiry (`lib/shard-housekeeping.ts`).
        if (!(await noteShardDue(ctx, expiresAt + 1, input.userId))) {
            throw new LunoraError("INTERNAL", WAKE_NOT_WRITTEN);
        }

        const watermark = await watermarkFor(ctx, input.userId, input.keyHash, subscriptionLifetime, existing.scanSeq);

        return { cursorSeq: watermark, expiresAt, kind: "granted", truncated: false };
    }

    if (!existing) {
        // From the primary: a replica that has not seen a recent subscribe would undercount the slots, and the cap would be exceeded.
        const { page } = await ctx.db.eventWebhookSubscriptions.findMany({ consistency: "primary", limit: MAX_SUBSCRIPTIONS, where: { userId: input.userId } });

        // Expired rows hold a slot until the sweep reaps them, so this account's own are reaped here and do not count against the cap.
        const expired = page.filter((row) => row.expiresAt <= now);

        for (const row of expired) {
            await endSubscription(ctx, row, now);
        }

        if (page.length - expired.length >= MAX_SUBSCRIPTIONS) {
            return { kind: "limit" };
        }
    }

    // From the primary: a lagging replica would give an older position, and a new subscriber would replay events recorded since.
    const logWatermark = await ctx.db.mcpEventWatermarks.findFirst({ consistency: "primary", where: { userId: input.userId } });
    const latestSeq = logWatermark?.seq ?? 0;
    let scanSeq = latestSeq;
    let truncated = false;

    if (input.cursorSeq !== null) {
        scanSeq = Math.min(input.cursorSeq, latestSeq);

        // The poll's rule: only retention's pruning loses events a client can have missed, so a cursor behind `prunedThrough` is
        // truncated. Events a chat's deletion removed leave no gap.
        const prunedThrough = logWatermark?.prunedThrough ?? 0;

        if (scanSeq < prunedThrough) {
            scanSeq = prunedThrough;
            truncated = true;
        }
    }

    const fields = {
        argumentsKey: input.argumentsKey,
        expiresAt,
        id: input.id,
        keyHash: input.keyHash,
        // Zero is "no floor": the spec ignores maxAgeMs when there is no cursor.
        minTimestamp: input.cursorSeq !== null && input.maxAgeMs !== null ? now - input.maxAgeMs : 0,
        name: input.name,
        principal: input.principal,
        scanSeq,
        secretCiphertext: input.secretCiphertext,
        // A fresh lifetime for each row this subscribe writes: not the key's hash, which every re-subscribe of the key shares.
        subscriptionLifetime: crypto.randomUUID(),
        updatedAt: now,
        url: input.url,
    };

    if (existing) {
        // The expired row ends first: its deliveries belong to its former lifetime, which the new row does not hold, so they are drained as orphans.
        await endSubscription(ctx, existing, now);
    }

    await ctx.db.insert("eventWebhookSubscriptions", { ...fields, createdAt: now, userId: input.userId });

    if (input.recordVerification) {
        await recordVerificationOn(ctx, { principal: input.principal, url: input.url, userId: input.userId }, now);
    }

    // A dormant shard is reaped only when the tick reaches it: wake it at this expiry (`lib/shard-housekeeping.ts`).
    if (!(await noteShardDue(ctx, expiresAt + 1, input.userId))) {
        throw new LunoraError("INTERNAL", WAKE_NOT_WRITTEN);
    }

    // Events the log retains past the starting position are queued by the next sweep: wake the shard for it now, not at the expiry.
    if (scanSeq < latestSeq) {
        await noteShardDue(ctx, now, input.userId);
    }

    const watermark = await watermarkFor(ctx, input.userId, input.keyHash, fields.subscriptionLifetime, scanSeq);

    return { cursorSeq: watermark, expiresAt, kind: "granted", truncated };
};

/** Ends the subscription with this key; its queued deliveries are drained by the sweep. An expired row is removed too, but it is not one there was to end. */
export const unsubscribeOn = async (ctx: Pick<MutationCtx, "db">, userId: string, keyHash: string, now: number): Promise<boolean> => {
    // From the primary: a subscribe made a moment ago must be found, or its own cancellation reports NotFound.
    const row = await ctx.db.eventWebhookSubscriptions.findFirst({ consistency: "primary", where: { keyHash, userId } });

    if (!row) {
        return false;
    }

    await endSubscription(ctx, row, now);

    return row.expiresAt > now;
};

/** Removes up to one batch of expired subscriptions; the sweep drains their deliveries. Each delete is its own call, in order. */
export const reapExpiredOn = async (ctx: Pick<MutationCtx, "db">, now: number): Promise<{ hasMore: boolean; nextWakeAt?: number; removed: number }> => {
    // From the primary: a replica that has not seen a refresh would show the row expired, and the reap would delete a live subscription.
    const { page } = await ctx.db.eventWebhookSubscriptions.findMany({ consistency: "primary", limit: REAP_BATCH, where: { expiresAt: { lt: now } } });

    for (const row of page) {
        await endSubscription(ctx, row, now);
    }

    // The census keeps only the earliest wake, so the next expiry still to come is returned for the tick to arm (at expiresAt + 1, as
    // `subscribeOn` arms it). A shard holds at most one account's rows, so the page is the whole of them.
    const { page: remaining } = await ctx.db.eventWebhookSubscriptions.findMany({ consistency: "primary", limit: MAX_SUBSCRIPTIONS });
    let earliest: number | undefined;

    for (const row of remaining) {
        if (earliest === undefined || row.expiresAt < earliest) {
            earliest = row.expiresAt;
        }
    }

    return { hasMore: page.length === REAP_BATCH, ...(earliest !== undefined && { nextWakeAt: earliest + 1 }), removed: page.length };
};

export const subscribe = internalMutation
    .input({
        argumentsKey: v.string(),
        // Optional rather than nullable: the generated client types a nullable union as `unknown`. Absent means null.
        cursorSeq: v.optional(v.number()),
        grantedTtlMs: v.number(),
        host: v.string(),
        id: v.string(),
        keyHash: v.string(),
        maxAgeMs: v.optional(v.number()),
        name: v.string(),
        principal: v.string(),
        recordVerification: v.boolean(),
        secretCiphertext: v.string(),
        url: v.string(),
        userId: v.string(),
    })
    .output(vSubscribeWire)
    .mutation(async ({ args, ctx }) =>
        toWire(await subscribeOn(ctx, { ...args, cursorSeq: args.cursorSeq ?? null, maxAgeMs: args.maxAgeMs ?? null }, ctx.now)),
    );

export const unsubscribe = internalMutation
    .input({ keyHash: v.string(), userId: v.string() })
    .output(v.object({ found: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        return { found: await unsubscribeOn(ctx, args.userId, args.keyHash, ctx.now) };
    });

/** The router's check, before it runs the handshake: a cached verification skips the POST. */
export const verificationCached = internalQuery
    .input({ principal: v.string(), url: v.string(), userId: v.string() })
    .output(v.object({ cached: v.boolean() }))
    .query(async ({ args, ctx }) => {
        return { cached: await verificationCachedOn(ctx, args, ctx.now) };
    });

/** The shard sweep: reclaims expired subscriptions (`lib/shard-housekeeping.ts`). */
export const reapExpiredEventSubscriptions = internalMutation
    .output(v.object({ hasMore: v.boolean(), nextWakeAt: v.optional(v.number()), removed: v.number() }))
    .mutation(async ({ ctx }) => await reapExpiredOn(ctx, ctx.now));
