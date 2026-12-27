/**
 * The messenger module's erasure for account deletion (called by
 * `gdpr/steps/residual-deletion-steps.ts`). A plain function over the caller's
 * `ctx`; batching follows `gdpr/batch.ts`.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { BATCH, type BatchResult, full } from "../gdpr/batch";
import { pickFields, RECORD_PAGE_ROWS } from "../gdpr/records-export";
import { MAX_LENGTH } from "../lib/validators";

/** Messenger connections (their encrypted keys are removed earlier, by `deleteUserSettings`' sibling steps). */
export const eraseMessengerConnectionsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const rows = await ctx.db
        .query("messengerConnections")
        .withIndex("by_user_and_platform", (q) => q.eq("userId", userId))
        .take(BATCH);
    // The deleted connections whose settings were still being cleared (`delivery-clearing.ts`): ids only.
    const clearings = await ctx.db
        .query("messengerClearings")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(BATCH);

    await Promise.all(rows.map((row) => ctx.db.delete("messengerConnections", row._id)));
    await Promise.all(clearings.map((row) => ctx.db.delete("messengerClearings", row._id)));

    return { hasMore: full(rows) || full(clearings) };
};

/** A messenger connection whose routines and tasks are still being detached after it was unpaired, as the export carries it: the connection and when the sweep last looked. */
export const messengerResetRow = (row: Pick<Doc<"messengerClearings">, "_id" | "attemptedAt" | "connectionId">) => {
    return { ...pickFields(row, ["attemptedAt", "connectionId"] as const), id: row._id as string };
};

/** One page of the person's unpaired messenger connections still being detached, for the export's records (`gdpr/records-section.ts`). */
export const collectMessengerResetsForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), rows: v.array(v.any()) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("messengerClearings")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .paginate({ cursor: cursor ?? null, numItems: RECORD_PAGE_ROWS });

        return { cursor: page.isDone ? null : page.continueCursor, rows: page.page.map((row) => messengerResetRow(row)) };
    });
