/** Erasure, export and retention of `composerDrafts`, on the person's own shard. */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation, internalQuery } from "../_generated/server";
import { fitText, pickFields, RECORD_ROW_BYTES } from "../gdpr/records-export";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";
import { DELETE_BATCH } from "./policy";
import { readDraftBody } from "./store";

/** Drafts one page of the export holds: each is at most {@link RECORD_ROW_BYTES}, and a query's result stays under 1 MiB. */
const EXPORT_PAGE = 6;

/** Account deletion ("delete-user-drafts"): one batch, `hasMore` while any may be left. */
export const deleteUserDrafts = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const { page } = await ctx.db.composerDrafts.findMany({ limit: DELETE_BATCH, where: { userId } });

        for (const row of page) {
            await ctx.db.delete("composerDrafts", row._id);
        }

        return { hasMore: page.length === DELETE_BATCH };
    });

/**
 * The person switched it off, which is a promise that what is there goes. Only rows from before that moment: switched on again while
 * batches are still to come, what was typed since stays. Ended rows stay until their day: they hold no text, only which draft
 * ended when and on which device, and keep a save that comes late from another device from bringing back what was sent.
 */
export const eraseDraftsBefore = internalMutation
    .input({ before: v.number(), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { before, userId }, ctx }) => {
        const { page } = await ctx.db.composerDrafts.findMany({ limit: DELETE_BATCH, where: { state: "open", updatedAt: { lte: before }, userId } });

        for (const row of page) {
            await ctx.db.delete("composerDrafts", row._id);
        }

        if (page.length === DELETE_BATCH) {
            await runAfterOnShard(ctx.scheduler, 0, internal.drafts.gdpr.eraseDraftsBefore, { before, userId }, userId);
        }

        return null;
    });

/** Housekeeping sweep (`shardSweeps()`): drafts past their day, open or ended. A full batch goes on by itself. */
export const sweepExpiredDrafts = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const expired = await Promise.all(
            (["open", "ended"] as const).map(async (state) => {
                const { page } = await ctx.db.composerDrafts.findMany({ limit: DELETE_BATCH, where: { expiresOn: { lte: ctx.now }, state } });

                return page;
            }),
        );

        for (const row of expired.flat()) {
            await ctx.db.delete("composerDrafts", row._id);
        }

        if (expired.some((page) => page.length === DELETE_BATCH)) {
            await ctx.scheduler.runAfter(0, internal.drafts.gdpr.sweepExpiredDrafts, {});
        }

        return null;
    });

/** The person's open drafts for their own export (`gdpr/records-section.ts`). An ended one holds no text, only that a draft ended. */
export const collectDraftsForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), rows: v.array(v.any()) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db.composerDrafts.findMany({
            ...(cursor !== undefined && cursor !== null && { cursor }),
            limit: EXPORT_PAGE,
            where: { state: "open", userId },
        });

        return {
            cursor: page.isDone ? null : (page.continueCursor ?? null),
            rows: await Promise.all(
                page.page.map(async (row) => {
                    const text = await readDraftBody(row);
                    // The rest of the row (ids, times, counts) takes far less than the 1 KiB left for it.
                    const fitted = text === undefined ? undefined : fitText(text, RECORD_ROW_BYTES - 1024);

                    return {
                        ...pickFields(row, ["slot", "updatedAt", "draftFrom", "held", "left"]),
                        device: row.device?.kind,
                        ...(fitted !== undefined && { text: fitted.text }),
                        ...(fitted?.cut === true && { truncated: true }),
                    };
                }),
            ),
        };
    });
