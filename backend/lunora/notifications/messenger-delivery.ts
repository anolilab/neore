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
import { internalAction } from "../_generated/server";
import type { ActionCtx, MutationCtx } from "../_generated/server";
import { SITE_URL } from "../env";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { claimOnce } from "../lib/claim-once";
import { checkRateLimit } from "../lib/rate-limiter";
import { isDeliverable, isDeliveryPlatform } from "../messenger/delivery-target";
import type { PairedChat } from "../messenger/outbound";
import { sendToPairedChat } from "../messenger/outbound";

/** A redelivered settle or a retried job inside this window sends once. */
const DELIVERY_CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The one retry after a rate limit, a server error or a timeout. */
export const DELIVERY_RETRY_DELAY_MS = 30_000;

const NAME_MAX = 80;

// eslint-disable-next-line no-control-regex -- control characters and line breaks are exactly what a name must not carry
const CONTROL_OR_BREAK = /[\u{0}-\u{1F}\u{7F}\u{2028}\u{2029}]+/gu;

/** The message: generic, with the routine's own name only while its chat may still be named. */
export const deliveryText = (name: string | undefined, url: string): string => {
    const subject = name === undefined ? "A run" : `"${name.replaceAll(CONTROL_OR_BREAK, " ").trim().slice(0, NAME_MAX)}"`;

    return `${subject} has a result.\n${url}`;
};

export interface DeliveryRun {
    connectionId: Id<"messengerConnections">;
    kind: "task" | "trigger";
    name: string;
    /** The run's own key (its execution or round id): the same run is sent once. */
    runKey: string;
    threadId: string;
    userId: string;
}

/**
 * Called from the mutation that records a run as finished with a result. Sends nothing, and never fails the caller,
 * unless the connection is still deliverable, the app's address is known, the run was not claimed before and the owner
 * is under their hourly cap.
 */
export const queueMessengerDelivery = async (ctx: MutationCtx, run: DeliveryRun): Promise<void> => {
    try {
        if (!SITE_URL || (await isAccountDeletionUnderway(ctx, run.userId))) {
            return;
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
            return;
        }

        if (!(await claimOnce(ctx, "messenger-delivery", `${run.kind}:${run.runKey}`, DELIVERY_CLAIM_TTL_MS, run.userId))) {
            return;
        }

        const withinCap = await checkRateLimit(ctx, "messenger/delivery:free", { key: run.userId, throws: false });

        if (!withinCap.ok) {
            return;
        }

        await ctx.scheduler.runAfter(0, internal.notifications.messenger_delivery.sendMessengerDelivery, {
            connectionId: connection._id,
            name: run.name,
            platform: connection.platform,
            platformChatId: connection.platformChatId,
            platformUserId: connection.platformUserId,
            threadId: run.threadId,
            userId: run.userId,
        });
    } catch (error) {
        console.warn("[messenger-delivery] Could not queue the message:", error instanceof Error ? error.name : "unknown");
    }
};

export interface Announcement extends PairedChat {
    attempt?: number;
    name: string;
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

    const lock = await ctx.runQuery(internal.notifications.phone_content.readThreadLockState, { threadId: args.threadId, userId: args.userId });
    const text = deliveryText(lock === "open" ? args.name : undefined, new URL(`/chat/${args.threadId}`, SITE_URL).href);
    const outcome = await sendToPairedChat(ctx, args, text);

    if (outcome.status === "sent") {
        return;
    }

    console.warn(`[messenger-delivery] ${args.platform} message not sent (${outcome.reason})`);

    if (outcome.status === "retry" && (args.attempt ?? 0) === 0) {
        try {
            await ctx.scheduler.runAfter(DELIVERY_RETRY_DELAY_MS, internal.notifications.messenger_delivery.sendMessengerDelivery, { ...args, attempt: 1 });
        } catch (error) {
            console.warn("[messenger-delivery] Could not schedule the retry:", error instanceof Error ? error.name : "unknown");
        }
    }
};

export const sendMessengerDelivery = internalAction
    .input({
        attempt: v.optional(v.number()),
        connectionId: v.id("messengerConnections"),
        name: v.string(),
        platform: v.union(v.literal("slack"), v.literal("telegram")),
        platformChatId: v.string(),
        platformUserId: v.string(),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        await announceRun(ctx, args);

        return null;
    });
