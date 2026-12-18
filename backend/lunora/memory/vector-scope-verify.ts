/**
 * The read-back that lets retrieval filter on `memory_scope` (`vector-scope.ts`). A vector the walk patched is upserted to the index
 * after the commit, and a failed upsert is logged and not retried (`docs/agents/lunora-upstream.md`), so a finished walk
 * does not say the index holds the keys. This action reads the index itself: the user's memories page by page (a cursor, until the
 * last page), the vector ids asked of Vectorize `getByIds` in chunks, and each one the index lacks, or holds with another key,
 * is upserted again from its row (`upsertNow`, so a failure throws here and not after a commit nobody reads).
 *
 * A run stays inside a worker's subrequest limit ({@link RUN_CALL_BUDGET} calls): when it is spent, the run saves its place and
 * schedules the next (`saveMemoryVectorVerifyProgress`), so a large shard is read over many short runs. The same passes run again
 * once a week on a verified shard (`RECHECK_CLAIM`, from the housekeeping sweep), for vectors linked since; the marker stays on meanwhile. The index answers from a
 * moment ago, so a pass that repaired anything is not trusted: a new pass starts, and only a whole pass that found nothing to
 * repair, with every row already carrying its key, records `verified:<ms>`.
 *
 * It stands down for an account being erased, writes no verified marker for a walk restarted meanwhile (the claim fence), and
 * leaves the filter off when it cannot finish: an index that cannot be read (the lease lapses and the sweep resumes it), a row
 * with no key. Counts only in the log, never a memory's text.
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx, MutationCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { setMemoryVectorBucket } from "../agent/table-writes";
import { vectorFilterKey } from "../agent/vector/index";
import { newMemoryBucket } from "../agent/vector/memory-bucket";
import { getVectorIndexName, vVectorId } from "../agent/vector/tables";
import { encodeVector } from "../embed";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { currentUserShard } from "../lib/shard-context";
import { MAX_LENGTH } from "../lib/validators";
import { claimRow } from "../lib/claim-once";
import { memoryScopeKey, rowScope } from "./retrieve-ranking";
import { isCurrentVerifyRun, readMemoryVectorRow, RECHECK_CLAIM, SCOPE_CLAIM, saveMemoryVectorVerifyProgress, VERIFIED_CLAIM } from "./vector-scope";

/** Memories one page reads (a vector row each). */
export const VERIFY_PAGE = 20;

/** Ids one `getByIds` call asks for (Vectorize's limit per call): a page is one call. */
export const GET_BY_IDS_CHUNK = 20;

/**
 * Calls (queries, mutations, index reads and writes) one run makes at most: a Worker's subrequest limit on the free plan is 50,
 * and the run's own scheduling and marker writes come on top. A page costs three calls and one more per repair.
 */
export const RUN_CALL_BUDGET = 40;

/**
 * Vectors one batch reads back and probes. A batch costs a `getByIds`, a filtered query per vector (the probe), and, for what it
 * repairs, a read of their values, an upsert each and a check: at most {@link BATCH_CALLS}. A run starts a batch only with that
 * much of its budget left, so a batch is never cut short, and the position within a page is saved at a batch boundary.
 */
export const PROBE_BATCH = 5;
export const BATCH_CALLS = 5 + 2 * PROBE_BATCH;

const INDEX_NAME = getVectorIndexName(1024);

/** A resume place within a page: the creation time and id of the last vector handled (`<ms>:<id>`). */
const afterOf = (entry: Pick<Entry, "at" | "vectorId">): string => `${String(entry.at)}:${entry.vectorId}`;

const parseAfter = (after: string): { at: number; id: string } => {
    const split = after.indexOf(":");

    return { at: Number(after.slice(0, split)), id: after.slice(split + 1) };
};

const isAfter = (entry: Pick<Entry, "at" | "vectorId">, place: { at: number; id: string }): boolean =>
    entry.at > place.at || (entry.at === place.at && entry.vectorId > place.id);

/** One memory vector the index should hold: its id and the metadata its upsert carries. */
const vEntry = v.object({
    archived: v.optional(v.boolean()),
    /** The row's creation time: with the id, its place in the page's order. */
    at: v.number(),
    /** The probe bucket the row stores (`agent/vector/memory-bucket.ts`); absent on a vector written before it existed. */
    bucket: v.optional(v.string()),
    /** Upserted again whatever the index answers (the one-time backfill of vectors written before the metadata index). */
    force: v.boolean(),
    key: v.string(),
    model_table_threadId: v.optional(v.string()),
    model_table_userId: v.optional(v.string()),
    /** The stored vector: the probe's query. */
    vector: v.array(v.number()),
    vectorId: v.string(),
});

type Entry = {
    archived?: boolean;
    at: number;
    bucket?: string;
    force: boolean;
    key: string;
    model_table_threadId?: string;
    model_table_userId?: string;
    vector: number[];
    vectorId: string;
};

/**
 * One page of the user's memory vectors: what the index should hold for each, and how many rows do not carry their key
 * (`unkeyed`: the walk is not right, so nothing is verified). The scan pages the vector table by user (`by_userId`, ordered by the
 * row's creation, which an edit of the memory never changes), so a memory edited mid-scan cannot move behind the cursor. A vector
 * no memory points to, or of a memory naming both a bot and a project (no key), is left out, as the walk leaves it. With
 * `backfill`, a vector created before the walk began is marked `force`: the walk skipped it as already keyed, but it may have been
 * written before the index had a metadata index on `memory_scope`, which Vectorize does not apply retroactively. `blocked` for an
 * account being erased.
 */
export const memoryVectorEntriesPage = internalQuery
    .input({
        backfill: v.optional(v.boolean()),
        /** With the run's claim and token: a page is not served to a superseded job. */
        claimedAt: v.optional(v.number()),
        cursor: v.optional(v.string().max(MAX_LENGTH.cursor)),
        recheck: v.optional(v.boolean()),
        token: v.optional(v.string().max(MAX_LENGTH.id)),
        userId: v.string(),
    })
    .output(v.object({ blocked: v.boolean(), entries: v.array(vEntry), next: v.union(v.string(), v.null()), unkeyed: v.number() }))
    .query(async ({ args, ctx }) => {
        if (await isAccountDeletionUnderway(ctx, args.userId)) {
            return { blocked: true, entries: [], next: null, unkeyed: 0 };
        }

        // A job that no longer holds the claim reads nothing, so it repairs nothing.
        if (
            args.claimedAt !== undefined &&
            !(await isCurrentVerifyRun(ctx, args.userId, args.claimedAt, args.token, args.recheck === true ? RECHECK_CLAIM : VERIFIED_CLAIM))
        ) {
            return { blocked: true, entries: [], next: null, unkeyed: 0 };
        }

        const walk = args.backfill === true ? await claimRow(ctx, SCOPE_CLAIM, args.userId) : null;
        const page = await ctx.db
            .query("embeddings_1024")
            .withIndex("by_userId", (q) => q.eq("userId", args.userId))
            .paginate({ cursor: args.cursor ?? null, numItems: VERIFY_PAGE });
        const entries: Entry[] = [];
        let unkeyed = 0;

        for (const row of page.page) {
            if (row.table !== "memories") {
                continue;
            }

            const memory = await ctx.db
                .query("memories")
                .withIndex("embeddingId", (q) => q.eq("embeddingId", row._id))
                .first();
            const key = memory === null || memory.userId !== args.userId ? null : memoryScopeKey(rowScope(memory));

            if (key === null) {
                continue;
            }

            if (row.memory_scope !== key) {
                unkeyed += 1;

                continue;
            }

            entries.push({
                ...(row.archived !== undefined && { archived: row.archived }),
                at: row._creationTime,
                ...(row.memory_bucket !== undefined && { bucket: row.memory_bucket }),
                force: walk !== null && row._creationTime < walk.claimedAt,
                key,
                ...(row.model_table_threadId !== undefined && { model_table_threadId: row.model_table_threadId }),
                // From the memory's current owner, not the stored column: a merged guest's vector can still name the guest there.
                model_table_userId: vectorFilterKey(row.model, "memories", args.userId),
                vector: row.vector,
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

            if (row === null || row.table !== "memories" || row.userId !== args.userId) {
                continue;
            }

            // Only a vector some memory still points to: one a concurrent edit unlinked is not written back.
            const owner = await ctx.db
                .query("memories")
                .withIndex("embeddingId", (q) => q.eq("embeddingId", id))
                .first();

            if (owner !== null && owner.userId === args.userId) {
                found.push({ id: row._id as string, values: row.vector });
            }
        }

        return found;
    });

/**
 * Gives each of `ids` a probe bucket when its row has none (a vector written before the field existed): the vector's owner has to
 * own it, and a memory has to point to it. The row patch also queues the vector's index write after the commit. The bucket of
 * every id that has a row of the owner's, new or kept.
 */
export const ensureMemoryVectorBuckets = async (ctx: MutationCtx, userId: string, ids: ReadonlyArray<string>): Promise<{ bucket: string; id: string }[]> => {
    if (await isAccountDeletionUnderway(ctx, userId)) {
        return [];
    }

    const result: { bucket: string; id: string }[] = [];

    for (const id of ids) {
        const row = await readMemoryVectorRow(ctx.db, id);

        if (row === null || row.table !== "memories" || row.userId !== userId) {
            continue;
        }

        const memory = await ctx.db
            .query("memories")
            .withIndex("embeddingId", (q) => q.eq("embeddingId", id))
            .first();

        if (memory === null || memory.userId !== userId) {
            continue;
        }

        let bucket = row.memory_bucket;

        if (bucket === undefined) {
            bucket = newMemoryBucket();
            await setMemoryVectorBucket(ctx.db, row._id, bucket);
        }

        result.push({ bucket, id });
    }

    return result;
};

export const ensureMemoryVectorBucketsStep = internalMutation
    .input({ ids: v.array(vVectorId) })
    .output(v.array(v.object({ bucket: v.string(), id: v.string() })))
    .mutation(async ({ args, ctx }) => {
        const userId = currentUserShard();

        return userId === undefined ? [] : await ensureMemoryVectorBuckets(ctx, userId, args.ids);
    });

/** Saves where the run stopped, or that its pass is over (verified, or a new pass), unless the walk was restarted or the account is being erased since it began. */
export const saveMemoryVectorVerifyProgressStep = internalMutation
    .input({
        after: v.optional(v.string().max(MAX_LENGTH.id)),
        claimedAt: v.number(),
        cursor: v.optional(v.string().max(MAX_LENGTH.cursor)),
        dirty: v.boolean(),
        recheck: v.optional(v.boolean()),
        token: v.optional(v.string().max(MAX_LENGTH.id)),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const userId = currentUserShard();

        if (userId === undefined || (await isAccountDeletionUnderway(ctx, userId))) {
            return false;
        }

        return await saveMemoryVectorVerifyProgress(
            ctx,
            userId,
            args.claimedAt,
            {
                dirty: args.dirty,
                ...(args.cursor !== undefined && { cursor: args.cursor }),
                ...(args.after !== undefined && { after: args.after }),
                ...(args.token !== undefined && { token: args.token }),
            },
            ctx.now,
            args.recheck === true ? RECHECK_CLAIM : VERIFIED_CLAIM,
        );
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

/** What a run has spent of its call budget. */
interface Budget {
    calls: number;
    limit: number;
}

const spend = (budget: Budget, calls = 1): boolean => {
    if (budget.calls + calls > budget.limit) {
        return false;
    }

    budget.calls += calls;

    return true;
};

/**
 * One batch: the entries the index lacks or holds with another key are found by `getByIds`; those it returns are then probed with
 * the filtered query retrieval uses (the scope and the owning user), since `getByIds` also answers for a vector the metadata index
 * does not cover, which the filter never finds. Whatever fails either is upserted again. The forced ones skip both. How many were
 * upserted, plus those given a bucket (their write is queued by the patch and read back by the next pass). The caller has checked the batch fits the run's budget ({@link BATCH_CALLS}).
 */
const repairBatch = async (ctx: ActionCtx, userId: string, entries: Entry[], budget: Budget): Promise<number> => {
    // A vector with no probe bucket (written before the field) is given one. The patch queues its own index write, so the vector is
    // not upserted here as well: it is left for the next pass, which reads it back (a failed write is repaired then), and this one is
    // not clean. A forced vector is upserted below anyway.
    const unbucketed = entries.filter((entry) => entry.bucket === undefined);
    const deferred = new Set<Entry>();

    if (unbucketed.length > 0) {
        spend(budget);

        const rows = await ctx.runMutation(internal.memory.vector_scope_verify.ensureMemoryVectorBucketsStep, {
            ids: unbucketed.map((entry) => entry.vectorId as Id<"embeddings_1024">),
        });
        const assigned = new Map(rows.map((row) => [row.id, row.bucket]));

        for (const entry of unbucketed) {
            const bucket = assigned.get(entry.vectorId);

            if (bucket !== undefined) {
                entry.bucket = bucket;

                if (!entry.force) {
                    deferred.add(entry);
                }
            }
        }
    }

    const missing: Entry[] = entries.filter((entry) => entry.force);
    const toRead = entries.filter((entry) => !entry.force && !deferred.has(entry));

    if (toRead.length > 0) {
        spend(budget);

        const records = await ctx.vectors.getByIds(
            INDEX_NAME as Parameters<typeof ctx.vectors.getByIds>[0],
            toRead.map((entry) => entry.vectorId),
        );
        const held = new Map(records.map((record) => [record.id, record.metadata]));

        for (const entry of toRead) {
            const metadata = held.get(entry.vectorId);

            // Both keys the filtered query matches on: the scope and the owning user (a merged guest's vector can still name the guest).
            if (
                metadata?.memory_scope !== entry.key ||
                metadata.memory_bucket !== entry.bucket ||
                (entry.model_table_userId !== undefined && metadata.model_table_userId !== entry.model_table_userId)
            ) {
                missing.push(entry);

                continue;
            }

            // One query per vector: the filtered query is the only proof the index covers it.
            spend(budget);

            const found = await ctx.vectors.query(INDEX_NAME as Parameters<typeof ctx.vectors.query>[0], {
                filter: {
                    memory_scope: { $in: [entry.key] },
                    // The bucket splits identical embeddings into a few per query, so a short answer proves a vector missing.
                    ...(entry.bucket !== undefined && { memory_bucket: entry.bucket }),
                    ...(entry.model_table_userId !== undefined && { model_table_userId: entry.model_table_userId }),
                },
                topK: PROBE_TOP_K,
                vector: entry.vector,
            });

            // A full answer without the vector proves nothing: identical embeddings tie, the query keeps `PROBE_TOP_K` of them, and a
            // rewrite would leave the tie as it is. Only a short answer (the index returned everything that matches) says it is missing.
            if (found.matches.length < PROBE_TOP_K && found.matches.every((match) => match.id !== entry.vectorId)) {
                missing.push(entry);
            }
        }
    }

    if (missing.length === 0) {
        return deferred.size;
    }

    spend(budget);

    const rows = await ctx.runQuery(internal.memory.vector_scope_verify.memoryVectorValues, {
        ids: missing.map((entry) => entry.vectorId as Id<"embeddings_1024">),
        userId,
    });
    const stored = new Map(rows.map((row) => [row.id, row.values]));
    const upserted: string[] = [];

    for (const entry of missing) {
        const values = stored.get(entry.vectorId);

        if (values === undefined) {
            continue;
        }

        spend(budget);

        await ctx.vectors.upsertNow(INDEX_NAME as Parameters<typeof ctx.vectors.upsertNow>[0], {
            embed: () => values,
            id: entry.vectorId,
            input: encodeVector(values),
            // The columns the schema's `.vectorize(...)` lists, as its sync writes them.
            metadata: {
                ...(entry.archived !== undefined && { archived: entry.archived }),
                ...(entry.bucket !== undefined && { memory_bucket: entry.bucket }),
                memory_scope: entry.key,
                ...(entry.model_table_threadId !== undefined && { model_table_threadId: entry.model_table_threadId }),
                ...(entry.model_table_userId !== undefined && { model_table_userId: entry.model_table_userId }),
            },
        });
        upserted.push(entry.vectorId);
    }

    // A row deleted, retired, re-embedded or erased between the read and its upsert has its vector in the index again, after the
    // delete that removed it: asked once more, the ones no longer there are removed again, so a repair never outlives its row.
    if (upserted.length > 0) {
        spend(budget, 2);

        const remaining = await ctx.runQuery(internal.memory.vector_scope_verify.memoryVectorValues, {
            ids: upserted as Id<"embeddings_1024">[],
            userId,
        });
        const still = new Set(remaining.map((row) => row.id));
        const gone = upserted.filter((id) => !still.has(id));

        if (gone.length > 0) {
            await ctx.vectors.deleteByIds(INDEX_NAME as Parameters<typeof ctx.vectors.deleteByIds>[0], gone);
        }
    }

    return upserted.length + deferred.size;
};

/** Hits a probe asks for (the most Vectorize returns without values): duplicates of the same text rank beside the vector itself. */
const PROBE_TOP_K = 100;

/** Where a run starts, and what the pass has found so far. */
export interface VerifyStart {
    /** Vectors of the page at `cursor` already handled: the run goes on with the next. */
    after?: string;
    /** The one-time backfill pass of the first verification (see {@link memoryVectorEntriesPage}). */
    backfill?: boolean;
    /** The run's call budget: {@link RUN_CALL_BUDGET}, unless a test says otherwise. */
    callBudget?: number;
    cursor?: string;
    dirty: boolean;
    /** The periodic re-check of a verified shard, not the first verification. */
    recheck?: boolean;
    /** The token of the run the claim names: a job whose token is no longer the claim's exits without writing. */
    token?: string;
}

/** One verification run for `userId`, on the claim `claimedAt` (what the sweep armed), from `start`. Exported for the tests. */
export const verifyMemoryVectorScopeRun = async (ctx: ActionCtx, userId: string, claimedAt: number, start?: VerifyStart): Promise<VerifyScopeResult> => {
    const budget: Budget = { calls: 2, limit: start?.callBudget ?? RUN_CALL_BUDGET };
    let cursor = start?.cursor;
    let after = start?.after;
    let dirty = start?.dirty ?? false;
    let read = 0;
    let repaired = 0;
    let complete = false;

    // A page read, then batches of it while the budget holds room for one more.
    while (budget.calls + 1 + BATCH_CALLS <= budget.limit) {
        spend(budget);

        const result = await ctx.runQuery(internal.memory.vector_scope_verify.memoryVectorEntriesPage, {
            claimedAt,
            userId,
            ...(start?.recheck === true && { recheck: true }),
            ...(start?.token !== undefined && { token: start.token }),
            ...(start?.backfill === true && { backfill: true }),
            ...(cursor !== undefined && { cursor }),
        });

        if (result.blocked) {
            return { read, repaired, verified: false };
        }

        read += result.entries.length;
        dirty ||= result.unkeyed > 0;

        let stopped = false;

        // Resume after the last vector handled, by its place in the page's order (creation time, then id): a row deleted since the
        // last run cannot move the place, as a count of rows would.
        const place = after === undefined ? undefined : parseAfter(after);
        const remaining = place === undefined ? result.entries : result.entries.filter((entry) => isAfter(entry, place));
        const batches = chunks(remaining, PROBE_BATCH);
        let handled: string | undefined;

        for (const batch of batches) {
            if (budget.calls + BATCH_CALLS > budget.limit) {
                stopped = true;

                break;
            }

            const queued = await repairBatch(ctx, userId, batch, budget);

            repaired += queued;
            dirty ||= queued > 0;
            handled = afterOf(batch.at(-1) as Entry);
        }

        if (stopped) {
            // The place is inside the page: the next run reads it again and goes on after the vectors handled.
            after = handled ?? after;

            break;
        }

        after = undefined;

        if (result.next === null) {
            complete = true;
            cursor = undefined;

            break;
        }

        cursor = result.next;
    }

    const verified = await ctx.runMutation(internal.memory.vector_scope_verify.saveMemoryVectorVerifyProgressStep, {
        claimedAt,
        dirty,
        recheck: start?.recheck === true,
        ...(after !== undefined && { after }),
        ...(start?.token !== undefined && { token: start.token }),
        ...(!complete && cursor !== undefined && { cursor }),
    });

    ctx.log.event("memory.vector_scope_verified", { complete, dirty, queued: repaired, read, verified });

    return { read, repaired, verified };
};

/** Scheduled by the walk's end, by the sweep and by a run that spent its budget (`armMemoryVectorScopeVerify`), on the user's shard. */
export const verifyMemoryVectorScope = internalAction
    .input({
        after: v.optional(v.string().max(MAX_LENGTH.id)),
        backfill: v.optional(v.boolean()),
        claimedAt: v.number(),
        cursor: v.optional(v.string().max(MAX_LENGTH.cursor)),
        dirty: v.optional(v.boolean()),
        recheck: v.optional(v.boolean()),
        token: v.optional(v.string().max(MAX_LENGTH.id)),
        userId: v.string(),
    })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        await verifyMemoryVectorScopeRun(ctx, args.userId, args.claimedAt, {
            dirty: args.dirty ?? false,
            recheck: args.recheck === true,
            ...(args.after !== undefined && { after: args.after }),
            ...(args.backfill === true && { backfill: true }),
            ...(args.token !== undefined && { token: args.token }),
            ...(args.cursor !== undefined && { cursor: args.cursor }),
        });

        return null;
    });
