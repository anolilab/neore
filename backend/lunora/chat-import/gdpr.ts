/**
 * The chat-import module's erasure for account deletion (called by
 * `gdpr/steps/deletion-steps.ts`). A plain function over the caller's `ctx`.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { BATCH, type BatchResult, full } from "../gdpr/batch";
import { fitText, pickFields, RECORD_PAGE_ROWS } from "../gdpr/records-export";
import { MAX_LENGTH } from "../lib/validators";
import { scheduleObjectDeletion } from "../lib/storage-cleanup";
import { keptImportKeyFor } from "./restart";

/** Import jobs the user started, batched. A failed job's kept file goes with its row. */
export const eraseImportJobsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const importJobs = await ctx.db
        .query("chatImportJobs")
        .withIndex("by_user_and_status", (q) => q.eq("userId", userId))
        .take(BATCH);

    // A kept copy sits under a deterministic key even when the row no longer names it, so that key is scheduled too.
    await scheduleObjectDeletion(
        ctx,
        importJobs.flatMap((j) => [j.r2Key, keptImportKeyFor(userId, j._id)]),
    );
    await Promise.all(importJobs.map((j) => ctx.db.delete("chatImportJobs", j._id)));

    return { hasMore: full(importJobs) };
};

const IMPORT_JOB_FIELDS = [
    "completedAt",
    "createdAt",
    "currentStep",
    "failedConversations",
    "importedConversations",
    "progress",
    "provider",
    "status",
    "totalConversations",
] as const;
const IMPORT_ERROR_BYTES = 4096;

/** One chat-import run, as the export carries it: when, from where, how far it got and why it failed. Never the stored file's key nor the run's internal id. */
export const chatImportJobRow = (row: Pick<Doc<"chatImportJobs">, "_id" | (typeof IMPORT_JOB_FIELDS)[number] | "errorMessage">) => {
    const error = row.errorMessage === undefined ? undefined : fitText(row.errorMessage, IMPORT_ERROR_BYTES);

    return {
        ...pickFields(row, IMPORT_JOB_FIELDS),
        id: row._id as string,
        ...(error !== undefined && { errorMessage: error.text }),
        ...(error?.cut === true && { truncated: ["errorMessage"] }),
    };
};

/** One page of the person's chat-import runs, for the export's records (`gdpr/records-section.ts`). */
export const collectChatImportJobsForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), rows: v.array(v.any()) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("chatImportJobs")
            .withIndex("by_user_and_createdAt", (q) => q.eq("userId", userId))
            .paginate({ cursor: cursor ?? null, numItems: RECORD_PAGE_ROWS });

        return { cursor: page.isDone ? null : page.continueCursor, rows: page.page.map((row) => chatImportJobRow(row)) };
    });
