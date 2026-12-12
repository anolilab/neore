/**
 * Which messenger connections may be told about a finished run (`notifications/messenger-delivery.ts`): the owner's own,
 * active, paired to a one-to-one chat, on a platform that lets a bot write into a chat the person started.
 *
 * Telegram: "The user must have contacted your bot first" (core.telegram.org/bots/tutorial); pairing is that contact.
 * Slack: `chat.postMessage` takes a DM channel the person opened with the app (docs.slack.dev). Discord is left out: its
 * documentation says DMs "should generally be initiated by a user action" and names no rule for posting into one later.
 * WhatsApp is out of scope (templates outside its service window).
 */
import { LunoraError } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

export const DELIVERY_PLATFORMS = ["slack", "telegram"] as const;

export type DeliveryPlatform = (typeof DELIVERY_PLATFORMS)[number];

export const isDeliveryPlatform = (platform: string): platform is DeliveryPlatform => (DELIVERY_PLATFORMS as ReadonlyArray<string>).includes(platform);

interface DeliveryConnection {
    deliveryClearing?: boolean;
    direct?: boolean;
    platform: string;
    platformChatId?: string | null;
    platformUserId?: string | null;
    status: string;
}

/** Whether a send to this connection's paired chat would be accepted right now. */
export const isDeliverable = (connection: DeliveryConnection | null | undefined): boolean =>
    connection !== null &&
    connection !== undefined &&
    connection.status === "active" &&
    connection.deliveryClearing !== true &&
    connection.direct === true &&
    Boolean(connection.platformChatId) &&
    Boolean(connection.platformUserId) &&
    isDeliveryPlatform(connection.platform);

/** Rows one clearing mutation changes at most. */
export const CLEAR_MAX_ROWS = 50;

/**
 * Bytes one clearing mutation may read and write, counting each row twice (read, then replaced whole: removing a field
 * replaces the row). A row holds up to a few MB of prompt text, so the cap, not the row count, keeps a mutation inside the
 * transaction's budget.
 */
export const CLEAR_MAX_BYTES = 8 * 1024 * 1024;

/** What one clearing mutation may do: how many rows, and how many bytes read and written. A test passes a small one. */
export interface ClearBudget {
    maxBytes: number;
    maxRows: number;
}

export const CLEAR_BUDGET: ClearBudget = { maxBytes: CLEAR_MAX_BYTES, maxRows: CLEAR_MAX_ROWS };

/**
 * Clears rows one at a time until none is left (`true`) or the mutation's budget is spent (`false`: ask again). `read`
 * must return the next row still to clear, which `clear` removes from what `read` finds.
 */
export const clearWithinBudget = async <Row extends object>(
    read: () => Promise<null | Row>,
    clear: (row: Row) => Promise<void>,
    budget: ClearBudget = CLEAR_BUDGET,
): Promise<boolean> => {
    let spent = 0;

    for (let cleared = 0; cleared < budget.maxRows; cleared += 1) {
        const row = await read();

        if (row === null) {
            return true;
        }

        // Bytes, not characters: prompt text in another script takes up to four bytes a character.
        spent += 2 * new TextEncoder().encode(JSON.stringify(row)).byteLength;
        await clear(row);

        if (spent >= budget.maxBytes) {
            return false;
        }
    }

    return false;
};

/** The caller's own deliverable connection, or a refusal: a foreign or missing one reads as not found. */
export const requireDeliveryTarget = async (ctx: Pick<QueryCtx, "db">, userId: string, connectionId: Id<"messengerConnections">): Promise<void> => {
    const connection = await ctx.db.get("messengerConnections", connectionId);

    if (!connection || connection.userId !== userId) {
        throw new LunoraError("NOT_FOUND", "Connection not found");
    }

    if (!isDeliverable(connection)) {
        throw new LunoraError("BAD_REQUEST", "That connection cannot receive messages: pair it in a direct chat on Telegram or Slack first");
    }
};
