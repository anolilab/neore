/**
 * The prompts module's erasure for account deletion (`gdpr/steps/deletion-steps.ts`
 * calls this). A plain function over the caller's `ctx`: the deletes stay in the
 * orchestrator's mutation, and the writes are the owner's.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { BATCH, type BatchResult, deleteOneByOne, full } from "../gdpr/batch";
import { fitVariables, RECORD_PAGE_ROWS } from "../gdpr/records-export";
import { MAX_LENGTH } from "../lib/validators";

/** The variable values the person typed into one chat's prompts, as the export carries them: the fields named here and no others. */
export const threadVariablesRow = (row: Pick<Doc<"threadVariables">, "threadId" | "updatedAt" | "variables">) => {
    const { truncated, variables } = fitVariables(row.variables);

    return { threadId: row.threadId, updatedAt: row.updatedAt, variables, ...(truncated && { truncated: ["variables"] }) };
};

/** The person's default variable values (one row a space), as the export carries them: the fields named here and no others. */
export const userVariableDefaultsRow = (row: Pick<Doc<"userVariableDefaults">, "organizationId" | "updatedAt" | "variables">) => {
    const { truncated, variables } = fitVariables(row.variables);

    return {
        updatedAt: row.updatedAt,
        variables,
        ...(row.organizationId !== undefined && { organizationId: row.organizationId }),
        ...(truncated && { truncated: ["variables"] }),
    };
};

/** One page of the variable values the person typed into chats, in the chats this shard holds, for the export's records (`gdpr/records-section.ts`). */
export const collectThreadVariablesForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), rows: v.array(v.any()) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("threadVariables")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .paginate({ cursor: cursor ?? null, numItems: RECORD_PAGE_ROWS });

        return { cursor: page.isDone ? null : page.continueCursor, rows: page.page.map((row) => threadVariablesRow(row)) };
    });

/** One page of the person's default variable values (`.global()`: through the ORM facade), for the export's records (`gdpr/records-section.ts`). */
export const collectUserVariableDefaultsForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), rows: v.array(v.any()) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db.userVariableDefaults.findMany({
            ...(cursor !== undefined && cursor !== null && { cursor }),
            limit: RECORD_PAGE_ROWS,
            where: { userId },
        });

        return { cursor: page.isDone ? null : (page.continueCursor ?? null), rows: page.page.map((row) => userVariableDefaultsRow(row)) };
    });

/**
 * The user's prompts, their version history, the per-thread variable values and
 * the variable defaults. All deleted in one parallel batch, as before.
 */
export const erasePromptsForUser = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const [prompts, threadVariables, userDefaults] = await Promise.all([
        ctx.db.prompts.findMany({ where: { userId } }).then((result) => result.page),
        ctx.db
            .query("threadVariables")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .collect(),
        ctx.db.userVariableDefaults.findMany({ where: { userId } }).then((result) => result.page),
    ]);

    // Parallel fetch all prompt history for all prompts
    const historyByPrompt = await Promise.all(
        prompts.map((prompt) => ctx.db.promptHistory.findMany({ where: { promptId: prompt._id } }).then((result) => result.page)),
    );

    // Flatten all history records
    const allHistory = historyByPrompt.flat();

    // Audited tables, so one delete at a time (`gdpr/batch.ts`). History goes first: it
    // is the child of a prompt.
    await deleteOneByOne(allHistory, (row) => ctx.db.delete("promptHistory", row._id));
    await deleteOneByOne(prompts, (row) => ctx.db.delete("prompts", row._id));
    await deleteOneByOne(threadVariables, (row) => ctx.db.delete("threadVariables", row._id));
    await deleteOneByOne(userDefaults, (row) => ctx.db.delete("userVariableDefaults", row._id));
};

/** One batch of the variable values the person typed into prompts, in whichever chats this shard holds. */
export const eraseThreadVariablesForUser = async (ctx: Pick<MutationCtx, "db">, userId: string): Promise<BatchResult> => {
    const rows = await ctx.db
        .query("threadVariables")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(BATCH);

    await deleteOneByOne(rows, (row) => ctx.db.delete("threadVariables", row._id));

    return { hasMore: full(rows) };
};
