/**
 * The staging check behind `POST /admin/memory-vector-scope-check` (`vector-scope-check-http.ts`): before a memory search
 * filters `memory_scope`, a deployment must show that one user's walk (`vector-scope.ts`) finishes and that a filtered query
 * returns hits. It runs on the user's shard, in this order:
 *
 * 1. the walk is run to its end step by step (at most {@link MAX_WALK_STEPS}), through its own functions;
 * 2. the memories whose vector the walk would still change are counted (`keyless`);
 * 3. a probe memory of the user's own scope is written with a fixed 1024-wide unit vector (no model call), and a query
 *    filtered on `memory_scope: { $in: ["u"] }` is repeated until the probe's vector is among the hits;
 * 4. the probe goes again, in a `finally`, whatever failed.
 *
 * The answer and the log carry counts and flags only, never a memory's text.
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { searchVectors } from "../agent/vector/index";
import { claimRow } from "../lib/claim-once";
import { MAX_LENGTH } from "../lib/validators";
import { MEMORY_EMBEDDING_MODEL_NAME } from "./dedup";
import { deleteMemoryRows } from "./functions";
import { isMemoryVectorScopeDone, parseScopePlace, readMemoryVectorRow, SCOPE_CLAIM, scopeKeyToSet } from "./vector-scope";

/** Steps of the walk one check runs at most ({@link SCOPE_PAGE} memories each). */
export const MAX_WALK_STEPS = 200;

/** Memories one keyless read pages through, and how many pages it reads at most. */
export const KEYLESS_PAGE = 200;
export const KEYLESS_MAX_PAGES = 25;

/** The probe's fixed text: neutral, and what its cleanup recognises it by. */
export const PROBE_TEXT = "memory scope check probe";

/** The probe's vector: a fixed unit vector of the memory model's width. */
export const PROBE_VECTOR: number[] = Array.from({ length: 1024 }, (_, index) => (index === 0 ? 1 : 0));

/** Tries to find the probe in a filtered query, and the pause between them (Vectorize takes a moment to index an upsert). */
export const PROBE_TRIES = 6;
export const PROBE_RETRY_MS = 2000;

const PROBE_SCOPE = "u";

export interface MemoryVectorScopeCheckResult {
    done: boolean;
    filteredHits: number;
    keyless: number;
    /** The user's memories with a vector: a pass over none proves only the probe. */
    memoryVectors: number;
    probeFound: boolean;
}

const vCheckResult = v.object({ done: v.boolean(), filteredHits: v.number(), keyless: v.number(), memoryVectors: v.number(), probeFound: v.boolean() });

/** The account a check names, by its id or its address; `null` when none has it. The route refuses an unknown one. */
export const findCheckUser = internalQuery
    .input({ email: v.optional(v.string().max(MAX_LENGTH.short)), userId: v.optional(v.string().max(MAX_LENGTH.id)) })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args, ctx }) => {
        if (args.userId !== undefined) {
            const user = await ctx.db.user.findFirst({ where: { _id: args.userId as Id<"user"> } });

            return user ? (user._id as string) : null;
        }

        if (args.email === undefined) {
            return null;
        }

        const user = await ctx.db.user.findFirst({ where: { email: args.email } });

        return user ? (user._id as string) : null;
    });

/** Where the user's walk stands: finished, or the chain and cursor of the step that runs next. */
export const scopeWalkPlace = internalQuery
    .input({ userId: v.string() })
    .output(v.object({ chain: v.optional(v.number()), cursor: v.optional(v.string()), done: v.boolean() }))
    .query(async ({ args, ctx }) => {
        const claim = await claimRow(ctx, SCOPE_CLAIM, args.userId);
        const place = parseScopePlace(claim?.result);

        return {
            done: await isMemoryVectorScopeDone(ctx, args.userId),
            ...(place.chain !== undefined && { chain: place.chain }),
            ...(place.cursor !== undefined && { cursor: place.cursor }),
        };
    });

/** One page of the user's memories: how many have a vector the walk would still key or re-key. */
export const countKeylessMemoryVectors = internalQuery
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)), userId: v.string() })
    .output(v.object({ keyless: v.number(), next: v.union(v.string(), v.null()), vectors: v.number() }))
    .query(async ({ args, ctx }) => {
        const page = await ctx.db
            .query("memories")
            .withIndex("by_userId_type", (q) => q.eq("userId", args.userId))
            .paginate({ cursor: args.cursor ?? null, numItems: KEYLESS_PAGE });
        let keyless = 0;
        let vectors = 0;

        for (const memory of page.page) {
            if (!memory.embeddingId) {
                continue;
            }

            vectors += 1;

            if (scopeKeyToSet(memory, await readMemoryVectorRow(ctx.db, memory.embeddingId)) !== null) {
                keyless += 1;
            }
        }

        return { keyless, next: page.isDone ? null : page.continueCursor, vectors };
    });

/** Removes the probe memory with its vector (`deleteMemoryRows`, the one delete path). A row that is not the user's probe is left alone. */
export const removeScopeProbe = internalMutation
    .input({ memoryId: v.id("memories"), userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await ctx.db.get("memories", args.memoryId);

        if (row !== null && row.userId === args.userId && row.memory === PROBE_TEXT) {
            await deleteMemoryRows(ctx, [row], args.userId);
        }

        return null;
    });

export interface MemoryVectorScopeCheckOptions {
    /** Waits between two tries of the probe query; a test replaces it. */
    sleep?: (milliseconds: number) => Promise<void>;
}

const pause = async (milliseconds: number): Promise<void> => {
    await new Promise<void>((resolve) => {
        setTimeout(resolve, milliseconds);
    });
};

/** Runs the user's walk to its end, directly, step by step. Whether it is done. */
const runWalk = async (ctx: ActionCtx, userId: string): Promise<boolean> => {
    // Starts the walk, or takes over one whose chain died. A step it schedules races ours; the loser finds its place taken and does nothing.
    await ctx.runMutation(internal.memory.vector_scope.sweepMemoryVectorScope, {});

    for (let step = 0; step < MAX_WALK_STEPS; step += 1) {
        const place = await ctx.runQuery(internal.memory.vector_scope_check.scopeWalkPlace, { userId });

        if (place.done) {
            return true;
        }

        // No chain: nothing started a walk (an account being erased).
        if (place.chain === undefined) {
            return false;
        }

        await ctx.runMutation(internal.memory.vector_scope.stepMemoryVectorScope, {
            chain: place.chain,
            ...(place.cursor !== undefined && { cursor: place.cursor }),
        });
    }

    const last = await ctx.runQuery(internal.memory.vector_scope_check.scopeWalkPlace, { userId });

    return last.done;
};

/**
 * Memories of the user whose vector the walk would still change, and those with a vector at all. Throws when there are more
 * memories than the bounded read covers.
 */
const countKeyless = async (ctx: ActionCtx, userId: string): Promise<{ keyless: number; memoryVectors: number }> => {
    let keyless = 0;
    let memoryVectors = 0;
    let cursor: string | undefined;

    for (let page = 0; page < KEYLESS_MAX_PAGES; page += 1) {
        const result = await ctx.runQuery(internal.memory.vector_scope_check.countKeylessMemoryVectors, { userId, ...(cursor !== undefined && { cursor }) });

        keyless += result.keyless;
        memoryVectors += result.vectors;

        if (result.next === null) {
            return { keyless, memoryVectors };
        }

        cursor = result.next;
    }

    throw new Error("The user has more memories than the check reads");
};

/** Writes the probe, queries it through the scope filter and removes it; the probe is removed even when a step throws. */
const probe = async (
    ctx: ActionCtx,
    userId: string,
    sleep: (milliseconds: number) => Promise<void>,
): Promise<{ filteredHits: number; probeFound: boolean }> => {
    let memoryId: Id<"memories"> | null = null;
    let vectorId: string | undefined;

    try {
        memoryId = await ctx.runMutation(internal.memory.functions.saveMemory, { memory: PROBE_TEXT, type: "context", userId });

        if (memoryId === null) {
            throw new Error("The probe memory was not saved");
        }

        const [embeddingId] = await ctx.runMutation(internal.agent.vector.insertBatch, {
            vectorDimension: 1024,
            // Explicit `undefined`s: the generated reference renders optional keys as required.
            vectors: [
                {
                    memory_scope: PROBE_SCOPE,
                    messageId: undefined,
                    model: MEMORY_EMBEDDING_MODEL_NAME,
                    table: "memories",
                    threadId: undefined,
                    userId,
                    vector: PROBE_VECTOR,
                },
            ],
        });

        vectorId = embeddingId as string | undefined;

        if (vectorId === undefined) {
            throw new Error("The probe vector was not stored");
        }

        await ctx.runMutation(internal.memory.functions.linkMemoryEmbeddings, { links: [{ embeddingId: vectorId, memoryId, text: PROBE_TEXT }], userId });

        let filteredHits = 0;

        for (let attempt = 0; attempt < PROBE_TRIES; attempt += 1) {
            if (attempt > 0) {
                await sleep(PROBE_RETRY_MS);
            }

            const hits = await searchVectors(ctx, PROBE_VECTOR, {
                dimension: 1024,
                limit: 5,
                metadataFilter: { memory_scope: { $in: [PROBE_SCOPE] } },
                model: MEMORY_EMBEDDING_MODEL_NAME,
                searchAllMessagesForUserId: userId,
                table: "memories",
            });

            filteredHits = hits.length;

            if (hits.some((hit) => hit._id === vectorId)) {
                return { filteredHits, probeFound: true };
            }
        }

        return { filteredHits, probeFound: false };
    } finally {
        // The memory first (its delete takes a linked vector with it), then the vector, which may never have been linked.
        if (memoryId !== null) {
            await ctx.runMutation(internal.memory.vector_scope_check.removeScopeProbe, { memoryId, userId }).catch((error: unknown) => {
                console.error("[memory/vector-scope-check] Probe memory cleanup failed:", error);
            });
        }

        if (vectorId !== undefined) {
            await ctx.runMutation(internal.agent.vector.deleteBatch, { ids: [vectorId as Id<"embeddings_1024">] }).catch((error: unknown) => {
                console.error("[memory/vector-scope-check] Probe vector cleanup failed:", error);
            });
        }
    }
};

/** The whole check, on the user's shard. Exported for the tests; the route reaches it through {@link runMemoryVectorScopeCheck}. */
export const checkMemoryVectorScope = async (
    ctx: ActionCtx,
    userId: string,
    options: MemoryVectorScopeCheckOptions = {},
): Promise<MemoryVectorScopeCheckResult> => {
    const done = await runWalk(ctx, userId);
    const { keyless, memoryVectors } = await countKeyless(ctx, userId);
    const { filteredHits, probeFound } = await probe(ctx, userId, options.sleep ?? pause);
    const result = { done, filteredHits, keyless, memoryVectors, probeFound };

    ctx.log.event("memory.vector_scope_check", result);

    return result;
};

export const runMemoryVectorScopeCheck = internalAction
    .input({ userId: v.string() })
    .output(vCheckResult)
    .action(async ({ args, ctx }) => await checkMemoryVectorScope(ctx, args.userId));
