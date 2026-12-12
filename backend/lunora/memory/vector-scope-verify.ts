/**
 * The read-back that lets retrieval filter on `memory_scope` (`vector-scope.ts`). A vector the walk patched is upserted to the
 * index after the commit, and a failed upsert is logged and not retried (`docs/agents/lunora-upstream.md`), so a finished walk
 * does not say the index holds the keys. This action reads the index itself: every page of the user's memories (a cursor, until
 * the last page), the vector ids asked of Vectorize `getByIds` in chunks, and each one the index lacks, or holds with another
 * key, is upserted again from its row (`upsertNow`, so a failure throws here and not after a commit nobody reads). The index
 * answers from a moment ago, so a run that repaired anything is not trusted: the sweep starts the next run once the lease
 * lapses, and only a whole run that finds nothing to repair, with every row already carrying its key, records `verified:<ms>`.
 *
 * It stands down for an account being erased, writes no verified marker for a walk restarted meanwhile (the claim fence), and
 * leaves the filter off when it cannot finish: more than {@link VERIFY_MAX_PAGES} pages, an index that cannot be read, a row
 * with no key. Counts only in the log, never a memory's text.
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { getVectorIndexName, vVectorId } from "../agent/vector/tables";
import { encodeVector } from "../embed";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { currentUserShard } from "../lib/shard-context";
import { MAX_LENGTH } from "../lib/validators";
import { memoryScopeKey, rowScope } from "./retrieve-ranking";
import { readMemoryVectorRow, recordMemoryVectorScopeVerified } from "./vector-scope";

/** Memories one page reads (a vector row each, without its values). */
export const VERIFY_PAGE = 100;

/** Pages one run reads at most: past it (10 000 memories) the run does not verify, and the filter stays off. */
export const VERIFY_MAX_PAGES = 100;

/** Ids one `getByIds` call asks for (Vectorize's limit per call). */
export const GET_BY_IDS_CHUNK = 20;

const INDEX_NAME = getVectorIndexName(1024);

/** One memory vector the index should hold: its id and the metadata its upsert carries. */
const vEntry = v.object({
    archived: v.optional(v.boolean()),
    key: v.string(),
    model_table_threadId: v.optional(v.string()),
    model_table_userId: v.optional(v.string()),
    vectorId: v.string(),
});

type Entry = {
    archived?: boolean;
    key: string;
    model_table_threadId?: string;
    model_table_userId?: string;
    vectorId: string;
};

/**
 * One page of the user's memories that own a vector: what the index should hold for each, and how many rows do not carry
 * their key (`unkeyed`: the walk is not right, so nothing is verified). A memory naming both a bot and a project has no key and
 * is left out, as the walk leaves it. `blocked` for an account being erased.
 */
export const memoryVectorEntriesPage = internalQuery
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)), userId: v.string() })
    .output(v.object({ blocked: v.boolean(), entries: v.array(vEntry), next: v.union(v.string(), v.null()), unkeyed: v.number() }))
    .query(async ({ args, ctx }) => {
        if (await isAccountDeletionUnderway(ctx, args.userId)) {
            return { blocked: true, entries: [], next: null, unkeyed: 0 };
        }

        const page = await ctx.db
            .query("memories")
            .withIndex("by_userId_type", (q) => q.eq("userId", args.userId))
            .paginate({ cursor: args.cursor ?? null, numItems: VERIFY_PAGE });
        const entries: Entry[] = [];
        let unkeyed = 0;

        for (const memory of page.page) {
            const key = memoryScopeKey(rowScope(memory));

            if (!memory.embeddingId || key === null) {
                continue;
            }

            const row = await readMemoryVectorRow(ctx.db, memory.embeddingId);

            if (row === null || row.table !== "memories" || row.userId !== memory.userId) {
                continue;
            }

            if (row.memory_scope !== key) {
                unkeyed += 1;

                continue;
            }

            entries.push({
                ...(row.archived !== undefined && { archived: row.archived }),
                key,
                ...(row.model_table_threadId !== undefined && { model_table_threadId: row.model_table_threadId }),
                ...(row.model_table_userId !== undefined && { model_table_userId: row.model_table_userId }),
                vectorId: row._id as string,
            });
        }

        return { blocked: false, entries, next: page.isDone ? null : page.continueCursor, unkeyed };
    });

/** The stored vectors of `ids`, for the ones the index lacked (only the user's own memory vectors). */
export const memoryVectorValues = internalQuery
    .input({ ids: v.array(vVectorId), userId: v.string() })
    .output(v.array(v.object({ id: v.string(), values: v.array(v.number()) })))
    .query(async ({ args, ctx }) => {
        // Nothing is re-upserted for an account being erased: the rows are going, and an upsert behind the erasure would outlive them.
        if (await isAccountDeletionUnderway(ctx, args.userId)) {
            return [];
        }

        const found: { id: string; values: number[] }[] = [];

        for (const id of args.ids) {
            const row = await readMemoryVectorRow(ctx.db, id);

            if (row !== null && row.table === "memories" && row.userId === args.userId) {
                found.push({ id: row._id as string, values: row.vector });
            }
        }

        return found;
    });

/** Records that the run found the index right, unless the walk was restarted or the account is being erased since it began. */
export const markMemoryVectorScopeVerified = internalMutation
    .input({ claimedAt: v.number() })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const userId = currentUserShard();

        if (userId === undefined || (await isAccountDeletionUnderway(ctx, userId))) {
            return false;
        }

        return await recordMemoryVectorScopeVerified(ctx, userId, args.claimedAt, ctx.now);
    });

export interface VerifyScopeResult {
    /** Memories read. */
    read: number;
    /** Vectors the index lacked or held with another key, upserted again. */
    repaired: number;
    /** Every page was read, nothing needed repair and every row carries its key: the marker was recorded. */
    verified: boolean;
}

const chunks = <T>(items: T[], size: number): T[][] => {
    const result: T[][] = [];

    for (let index = 0; index < items.length; index += size) {
        result.push(items.slice(index, index + size));
    }

    return result;
};

/** One page's repairs: the entries the index lacks or holds with another key are upserted again. How many. */
const repairPage = async (ctx: ActionCtx, userId: string, entries: Entry[]): Promise<number> => {
    const missing: Entry[] = [];

    for (const chunk of chunks(entries, GET_BY_IDS_CHUNK)) {
        const records = await ctx.vectors.getByIds(
            INDEX_NAME as Parameters<typeof ctx.vectors.getByIds>[0],
            chunk.map((entry) => entry.vectorId),
        );
        const keyOf = new Map(records.map((record) => [record.id, record.metadata?.memory_scope]));

        missing.push(...chunk.filter((entry) => keyOf.get(entry.vectorId) !== entry.key));
    }

    if (missing.length === 0) {
        return 0;
    }

    const rows = await ctx.runQuery(internal.memory.vector_scope_verify.memoryVectorValues, {
        ids: missing.map((entry) => entry.vectorId as Id<"embeddings_1024">),
        userId,
    });
    const stored = new Map(rows.map((row) => [row.id, row.values]));
    let repaired = 0;

    for (const entry of missing) {
        const values = stored.get(entry.vectorId);

        if (values === undefined) {
            continue;
        }

        await ctx.vectors.upsertNow(INDEX_NAME as Parameters<typeof ctx.vectors.upsertNow>[0], {
            embed: () => values,
            id: entry.vectorId,
            input: encodeVector(values),
            // The columns the schema's `.vectorize(...)` lists, as its sync writes them.
            metadata: {
                ...(entry.archived !== undefined && { archived: entry.archived }),
                memory_scope: entry.key,
                ...(entry.model_table_threadId !== undefined && { model_table_threadId: entry.model_table_threadId }),
                ...(entry.model_table_userId !== undefined && { model_table_userId: entry.model_table_userId }),
            },
        });
        repaired += 1;
    }

    return repaired;
};

/** One verification run for `userId`, on the claim `claimedAt` (what the sweep armed). Exported for the tests. */
export const verifyMemoryVectorScopeRun = async (ctx: ActionCtx, userId: string, claimedAt: number): Promise<VerifyScopeResult> => {
    let cursor: string | undefined;
    let read = 0;
    let repaired = 0;
    let unkeyed = 0;
    let complete = false;

    for (let page = 0; page < VERIFY_MAX_PAGES; page += 1) {
        const result = await ctx.runQuery(internal.memory.vector_scope_verify.memoryVectorEntriesPage, { userId, ...(cursor !== undefined && { cursor }) });

        if (result.blocked) {
            return { read, repaired, verified: false };
        }

        read += result.entries.length;
        unkeyed += result.unkeyed;
        repaired += await repairPage(ctx, userId, result.entries);

        if (result.next === null) {
            complete = true;

            break;
        }

        cursor = result.next;
    }

    const clean = complete && repaired === 0 && unkeyed === 0;
    const verified = clean && (await ctx.runMutation(internal.memory.vector_scope_verify.markMemoryVectorScopeVerified, { claimedAt }));

    ctx.log.event("memory.vector_scope_verified", { complete, read, repaired, unkeyed, verified });

    return { read, repaired, verified };
};

/** Scheduled by the walk's end and by the sweep (`armMemoryVectorScopeVerify`), on the user's shard. */
export const verifyMemoryVectorScope = internalAction
    .input({ claimedAt: v.number(), userId: v.string() })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        await verifyMemoryVectorScopeRun(ctx, args.userId, args.claimedAt);

        return null;
    });
