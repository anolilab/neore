/**
 * Knowledge Base Embedding Deletion
 *
 * Background action to delete embeddings when a knowledge file is removed.
 * Runs as an action because vector deletion requires action context.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction } from "../_generated/server";

/** The wait before each retry of a delete that failed. The failure after the last one gives up. */
export const EMBEDDING_DELETE_RETRY_DELAYS_MS = [60 * 1000, 10 * 60 * 1000, 60 * 60 * 1000] as const;

/**
 * Deletes a batch of embeddings. A failed delete schedules the whole batch again, as one job: a row that is already gone is skipped, so
 * repeating it is safe. Never throws.
 */
export const deleteEmbeddingsBatch = internalAction
    .input({
        /** How many tries of this batch failed before this one. */
        attempt: v.optional(v.number()),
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
            const delay = EMBEDDING_DELETE_RETRY_DELAYS_MS[attempt];
            let cause = error;

            if (delay !== undefined) {
                try {
                    await ctx.scheduler.runAfter(delay, internal.knowledge.delete_embeddings.deleteEmbeddingsBatch, { attempt: attempt + 1, embeddingIds });
                    console.warn("[knowledge/deleteEmbeddings] Failed to delete embeddings, trying again later:", error);

                    return;
                } catch (scheduleError) {
                    cause = scheduleError;
                }
            }

            console.error(`[knowledge/deleteEmbeddings] Giving up, ${String(embeddingIds.length)} embeddings are left:`, cause);
        }
    });

export default deleteEmbeddingsBatch;
