/**
 * A finished run's result, announced in the owner's own paired messenger chat.
 *
 * Opt-in per routine or task (`deliverTo`, one of the owner's connections). What leaves is generic: the routine's name
 * (left out when its chat is locked, passcode-protected, deleted or archived) and a link, never the result or any chat
 * text. The mutation side ({@link queueMessengerDelivery}) decides whether to send and claims the run once; the action
 * ({@link sendMessengerDelivery}) re-reads everything at send time (`messenger/outbound.ts`).
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import { internalAction, internalQuery } from "../_generated/server";
import type { ActionCtx, MutationCtx } from "../_generated/server";
import { SITE_URL } from "../env";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { claimFence, releaseClaim } from "../lib/claim-once";
import { checkRateLimit, createRatelimit } from "../lib/rate-limiter";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { isDeliverable, isDeliveryPlatform } from "../messenger/delivery-target";
import type { PairedChat, SendOutcome } from "../messenger/outbound";
import { sendToPairedChat } from "../messenger/outbound";

/** A redelivered settle or a retried job inside this window sends once. */
const DELIVERY_CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The one retry after a rate limit, a server error or a read that failed before the send (a timeout is final: the platform may already have the message). */
export const DELIVERY_RETRY_DELAY_MS = 30_000;

const NAME_MAX = 80;

// eslint-disable-next-line no-control-regex -- control characters and line breaks are exactly what a name must not carry
const CONTROL_OR_BREAK = /[\u{0}-\u{1F}\u{7F}\u{2028}\u{2029}]+/gu;

/** The message: generic, with the routine's own name only while its chat may still be named. */
export const deliveryText = (name: string | undefined, url: string): string => {
    // Cut by code point, never by UTF-16 unit: a cut inside a surrogate pair would send half an emoji.
    const subject = name === undefined ? "A run" : `"${[...name.replaceAll(CONTROL_OR_BREAK, " ").trim()].slice(0, NAME_MAX).join("")}"`;

    return `${subject} has a result.\n${url}`;
};

export interface DeliveryRun {
    connectionId: Id<"messengerConnections">;
    kind: "task" | "trigger";
    name: string;
    /** The run's own key (its execution or round id): the same run is sent once. */
    runKey: string;
    /** The routine or task that named the connection: read again at send time, so turning it off stops a queued message. */
    sourceId: string;
    threadId: string;
    userId: string;
}

/**
 * `queued`: the send is scheduled. `skipped`: nothing is owed now (not deliverable, claimed before, over the cap) and
 * asking again would not change that. `failed`: the schedule itself failed and its claim was given back, so asking
 * again may succeed.
 */
export type QueueOutcome = "failed" | "queued" | "skipped";

/** The owner's hourly cap on announcements. */
const CAP = "messenger/delivery:free";

/**
 * Takes the one unit of the cap an announcement costs, after it is scheduled. It never fails the caller: the send is already
 * queued and its claim is held, so a unit the limiter could not take means at worst one more announcement fits the hour.
 */
const spendCapUnit = async (ctx: MutationCtx, userId: string): Promise<void> => {
    try {
        const spent = await checkRateLimit(ctx, CAP, { key: userId, throws: false });

        if (spent.limiterFailed === true) {
            console.warn("[messenger-delivery] Could not count the message against the cap");
        }
    } catch (error) {
        console.warn("[messenger-delivery] Could not count the message against the cap:", error instanceof Error ? error.name : "unknown");
    }
};

/**
 * Called from the mutation that records a run as finished with a result. Sends nothing, and never fails the caller,
 * unless the connection is still deliverable, the app's address is known, the run was not claimed before and the owner
 * is under their hourly cap. The order is: look at the cap, take the run's claim, schedule, and only then spend the cap's unit.
 * A schedule that throws gives the claim back and has spent nothing, so no failure (the scheduler's, or a refund's) can leave a
 * charge for a run that was never queued, and a redelivery is not charged twice.
 */
export const queueMessengerDelivery = async (ctx: MutationCtx, run: DeliveryRun): Promise<QueueOutcome> => {
    const claimKey = `${run.kind}:${run.runKey}`;
    let claimedAt: number | null = null;

    try {
        if (!SITE_URL || (await isAccountDeletionUnderway(ctx, run.userId))) {
            return "skipped";
        }

        const connection = await ctx.db.get("messengerConnections", run.connectionId);

        // Only the owner's own connection: the setting names an id, and ids are not authority.
        if (
            connection?.userId !== run.userId ||
            !isDeliverable(connection) ||
            !isDeliveryPlatform(connection.platform) ||
            !connection.platformChatId ||
            !connection.platformUserId
        ) {
            return "skipped";
        }

        claimedAt = await claimFence(ctx, "messenger-delivery", claimKey, { ttlMs: DELIVERY_CLAIM_TTL_MS, userId: run.userId });

        if (claimedAt === null) {
            return "skipped";
        }

        // Looked at, not spent: a unit is taken only once the send is scheduled, so a schedule that fails (or a refund that could not
        // run) never leaves a charge behind. A reached cap closes the run; a limiter that cannot answer throws, which gives the claim
        // back below, so a later try can ask again.
        const { remaining } = await createRatelimit(CAP, ctx.db as never).getRemaining(run.userId);

        if (remaining < 1) {
            return "skipped";
        }

        // On the owner's shard, named: the action reads the owner's rows (setting, connection, keys) where they live.
        await runAfterOnShard(
            ctx.scheduler,
            0,
            internal.notifications.messenger_delivery.sendMessengerDelivery,
            {
                connectionId: connection._id,
                kind: run.kind,
                name: run.name,
                platform: connection.platform,
                platformChatId: connection.platformChatId,
                platformUserId: connection.platformUserId,
                sourceId: run.sourceId,
                threadId: run.threadId,
                userId: run.userId,
            },
            run.userId,
        );

        await spendCapUnit(ctx, run.userId);

        return "queued";
    } catch (error) {
        console.warn("[messenger-delivery] Could not queue the message:", error instanceof Error ? error.name : "unknown");

        // Nothing was scheduled, so the claim must not stand: a redelivered settlement may try again.
        if (claimedAt !== null) {
            await releaseClaim(ctx, "messenger-delivery", claimKey, claimedAt);
        }

        return "failed";
    }
};

/**
 * The routine or task's CURRENT destination and whether its owner's account is being erased, read right before a send:
 * an owner who turned delivery off, picked another chat or began erasure after the send was queued stops it.
 */
export const readDeliveryTarget = internalQuery
    .input({ kind: v.union(v.literal("task"), v.literal("trigger")), sourceId: v.string(), userId: v.string() })
    .output(v.object({ connectionId: v.union(v.id("messengerConnections"), v.null()), deleting: v.boolean() }))
    .query(async ({ args, ctx }) => {
        const deleting = await isAccountDeletionUnderway(ctx, args.userId);
        const row =
            args.kind === "trigger" ? await ctx.db.get("triggers", args.sourceId as Id<"triggers">) : await ctx.db.get("tasks", args.sourceId as Id<"tasks">);

        return { connectionId: row?.userId === args.userId ? (row.deliverTo ?? null) : null, deleting };
    });

/**
 * Whether the routine or task still names the queued connection and its owner is not being erased (`current`), no longer does
 * (`changed`: a final refusal), or could not be read (`unreadable`: a transient failure, retried like a send's). The failure is
 * not logged: its text can carry a URL or a credential.
 */
const settingNow = async (ctx: Pick<ActionCtx, "runQuery">, args: Announcement): Promise<"changed" | "current" | "unreadable"> => {
    try {
        const target = await ctx.runQuery(internal.notifications.messenger_delivery.readDeliveryTarget, {
            kind: args.kind,
            sourceId: args.sourceId,
            userId: args.userId,
        });

        return target.deleting || target.connectionId !== args.connectionId ? "changed" : "current";
    } catch {
        return "unreadable";
    }
};

export interface Announcement extends PairedChat {
    attempt?: number;
    kind: "task" | "trigger";
    name: string;
    sourceId: string;
    threadId: string;
}

/**
 * Sends one announcement. The chat is named only while `readThreadLockState` still says it is open; a locked,
 * passcode-protected, deleted, archived or unreadable one gets the unnamed text. A failed send is logged by its fixed
 * reason, retried once when the reason is transient, and never throws.
 */
export const announceRun = async (ctx: Pick<ActionCtx, "runQuery" | "scheduler">, args: Announcement): Promise<void> => {
    if (!SITE_URL) {
        return;
    }

    const url = new URL(`/chat/${args.threadId}`, SITE_URL).href;

    // Right before the send, on every attempt: the setting may have been turned off or moved, or erasure begun, since it was queued.
    const target = await settingNow(ctx, args);

    if (target === "changed") {
        return;
    }

    // The chat is named only if it is open when the text is composed, which `sendToPairedChat` does after its last check, just
    // before the send. A lock committed after that read still gets the name out: nothing holds the chat across the send.
    const outcome: SendOutcome =
        target === "unreadable"
            ? { reason: "read_failed", status: "retry" }
            : await sendToPairedChat(ctx, args, async () => {
                  const lock = await ctx.runQuery(internal.notifications.phone_content.readThreadLockState, { threadId: args.threadId, userId: args.userId });

                  return deliveryText(lock === "open" ? args.name : undefined, url);
              });

    if (outcome.status === "sent") {
        return;
    }

    console.warn(`[messenger-delivery] ${args.platform} message not sent (${outcome.reason})`);

    if (outcome.status === "retry" && (args.attempt ?? 0) === 0) {
        try {
            await runAfterOnShard(
                ctx.scheduler,
                DELIVERY_RETRY_DELAY_MS,
                internal.notifications.messenger_delivery.sendMessengerDelivery,
                { ...args, attempt: 1 },
                args.userId,
            );
        } catch (error) {
            console.warn("[messenger-delivery] Could not schedule the retry:", error instanceof Error ? error.name : "unknown");
        }
    }
};

export const sendMessengerDelivery = internalAction
    .input({
        attempt: v.optional(v.number()),
        connectionId: v.id("messengerConnections"),
        kind: v.union(v.literal("task"), v.literal("trigger")),
        name: v.string(),
        platform: v.union(v.literal("slack"), v.literal("telegram")),
        platformChatId: v.string(),
        platformUserId: v.string(),
        sourceId: v.string(),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        await announceRun(ctx, args);

        return null;
    });
