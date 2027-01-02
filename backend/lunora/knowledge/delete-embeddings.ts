/**
 * Knowledge Base Embedding Deletion
 *
 * Background action to delete embeddings when a knowledge file is removed.
 * An action of its own, so a delete that fails does not undo the removal of the
 * passages and can be tried again.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction } from "../_generated/server";

/** The wait before each retry of a delete that failed. The failure after the last one gives up. */
export const EMBEDDING_DELETE_RETRY_DELAYS_MS = [60 * 1000, 10 * 60 * 1000, 60 * 60 * 1000] as const;

/** Answers that a retry cannot change: the delete refuses these ids, or this many. */
const PERMANENT_CODES: ReadonlySet<string> = new Set(["BAD_REQUEST", "BATCH_LIMIT_EXCEEDED", "PAYLOAD_TOO_LARGE", "VALIDATION_ERROR"]);

/**
 * Deletes a batch of embeddings. A failed delete schedules the whole batch again, as one job: a row that is already gone is skipped, so
 * repeating it is safe. Never throws.
 */
export const deleteEmbeddingsBatch = internalAction
    .input({
        /** How many tries of this batch failed before this one. */
        attempt: v.optional(v.number().int().min(0)),
        embeddingIds: v.array(v.string()),
    })
    .action(async ({ args: { attempt = 0, embeddingIds }, ctx }) => {
        if (embeddingIds.length === 0) {
            return;
        }

        try {
            await ctx.runMutation(internal.agent.vector.deleteBatch, {
                ids: embeddingIds,
            });
        } catch (error) {
            const code = (error as { code?: unknown } | null)?.code;
            const delay = typeof code === "string" && PERMANENT_CODES.has(code) ? undefined : EMBEDDING_DELETE_RETRY_DELAYS_MS[attempt];
            let reason: unknown = error;

            if (delay !== undefined) {
                try {
                    await ctx.scheduler.runAfter(delay, internal.knowledge.delete_embeddings.deleteEmbeddingsBatch, { attempt: attempt + 1, embeddingIds });
                    console.warn("[knowledge/deleteEmbeddings] Failed to delete embeddings, trying again later:", error);

                    return;
                } catch (scheduleError) {
                    reason = { cause: scheduleError, error };
                }
            }

            console.error(`[knowledge/deleteEmbeddings] Giving up, up to ${String(embeddingIds.length)} embeddings are left:`, reason);
        }
    });

export default deleteEmbeddingsBatch;
