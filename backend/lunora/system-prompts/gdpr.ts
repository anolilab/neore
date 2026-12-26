/**
 * The system-prompts module's erasure for account deletion (called by
 * `gdpr/steps/residual-deletion-steps.ts`). A plain function over the caller's
 * `ctx`; batching follows `gdpr/batch.ts`.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { BATCH, type BatchResult, full } from "../gdpr/batch";
import { fitText, RECORD_PAGE_ROWS } from "../gdpr/records-export";
import { MAX_LENGTH } from "../lib/validators";

/** What a saved system prompt's fields may take in the export: the row stays under the page's bytes (`gdpr/records-export.ts`). */
const NAME_BYTES = 4096;
const DESCRIPTION_BYTES = 16 * 1024;
const PROMPT_BYTES = 96 * 1024;

/** A saved system prompt as the export carries it: the fields named here and no others, a long text cut to its share and the row naming what was cut. */
export const systemPromptPresetRow = (
    row: Pick<Doc<"systemPromptPresets">, "_id" | "createdAt" | "description" | "modelId" | "name" | "organizationId" | "prompt" | "updatedAt">,
) => {
    const name = fitText(row.name, NAME_BYTES);
    const description = row.description === undefined ? undefined : fitText(row.description, DESCRIPTION_BYTES);
    const prompt = fitText(row.prompt, PROMPT_BYTES);
    const truncated = [name.cut && "name", description?.cut === true && "description", prompt.cut && "prompt"].filter(
        (field): field is string => field !== false,
    );

    return {
        createdAt: row.createdAt,
        id: row._id as string,
        name: name.text,
        prompt: prompt.text,
        updatedAt: row.updatedAt,
        ...(description !== undefined && { description: description.text }),
        ...(row.modelId !== undefined && { modelId: row.modelId }),
        ...(row.organizationId !== undefined && { organizationId: row.organizationId }),
        ...(truncated.length > 0 && { truncated }),
    };
};

/** One page of the person's saved system prompts, for the export's records (`gdpr/records-section.ts`). */
export const collectSystemPromptPresetsForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), rows: v.array(v.any()) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("systemPromptPresets")
            .withIndex("by_userId_modelId", (q) => q.eq("userId", userId))
            .paginate({ cursor: cursor ?? null, numItems: RECORD_PAGE_ROWS });

        return { cursor: page.isDone ? null : page.continueCursor, rows: page.page.map((row) => systemPromptPresetRow(row)) };
    });

/** The user's saved system-prompt presets, batched. */
export const eraseSystemPromptPresetsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const presets = await ctx.db
        .query("systemPromptPresets")
        .withIndex("by_userId_modelId", (q) => q.eq("userId", userId))
        .take(BATCH);

    await Promise.all(presets.map((row) => ctx.db.delete("systemPromptPresets", row._id)));

    return { hasMore: full(presets) };
};
