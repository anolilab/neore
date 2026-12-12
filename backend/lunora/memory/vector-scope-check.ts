/**
 * The staging check behind `POST /admin/memory-vector-scope-check` (`vector-scope-check-http.ts`): before a memory search
 * filters `memory_scope`, a deployment must show that one user's walk (`vector-scope.ts`) finishes and that a filtered query
 * returns hits. It runs on the user's shard, in this order:
 *
 * 1. the walk is run to its end step by step (at most {@link MAX_WALK_STEPS}), through its own functions;
 * 2. the memories whose vector the walk would still change are counted (`keyless`);
 * 3. a probe vector of the user's own scope (a memory vector alone, no memory row) is written with a fixed 1024-wide unit vector (no model call), and a query
 *    filtered on `memory_scope: { $in: ["u"] }` is repeated until the probe's vector is among the hits;
 * 4. the probe goes again, in a `finally`, whatever failed.
 *
 * The answer and the log carry counts and flags only, never a memory's text.
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import { internalAction, internalQuery } from "../_generated/server";
import { searchVectors } from "../agent/vector/index";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { claimRow } from "../lib/claim-once";
import { MAX_LENGTH } from "../lib/validators";
import { MEMORY_EMBEDDING_MODEL_NAME } from "./dedup";
import { isMemoryVectorScopeDone, parseScopePlace, readMemoryVectorRow, SCOPE_CLAIM, scopeKeyToSet } from "./vector-scope";

/** Steps of the walk one check runs at most ({@link SCOPE_PAGE} memories each). */
export const MAX_WALK_STEPS = 200;

/** Memories one keyless read pages through, and how many pages it reads at most. */
export const KEYLESS_PAGE = 200;
export const KEYLESS_MAX_PAGES = 32;

/** The probe's vector: a fixed unit vector of the memory model's width. */
export const PROBE_VECTOR: number[] = Array.from({ length: 1024 }, (_, index) => (index === 0 ? 1 : 0));

/** Tries to find the probe in a filtered query, and the pause between them (Vectorize takes a moment to index an upsert). */
export const PROBE_TRIES = 6;
export const PROBE_RETRY_MS = 2000;

const PROBE_SCOPE = "u";

export interface MemoryVectorScopeCheckResult {
    /** One of the user's own backfilled vectors came back through a filter on its own key; `null` when none is keyed. */
    backfilledFound: boolean | null;
    /** Every memory was read for the counts below; false when the account holds more than one check reads. */
    counted: boolean;
    done: boolean;
    /** The account is being erased: nothing ran, every other field is its zero. */
    erasing: boolean;
    filteredHits: number;
    keyless: number;
    /** The user's memories with a vector: a pass over none proves only the probes. */
    memoryVectors: number;
    /** The probe of another scope, indexed beside it, did not: the filter excludes, it does not only pass through. */
    otherScopeExcluded: boolean;
    /** The probe of the user's own scope came back through the filter. */
    probeFound: boolean;
    /** Both probe vectors were removed again; a check that could not remove them does not pass. */
    probeRemoved: boolean;
}

const vCheckResult = v.object({
    backfilledFound: v.union(v.boolean(), v.null()),
    counted: v.boolean(),
    done: v.boolean(),
    erasing: v.boolean(),
    filteredHits: v.number(),
    keyless: v.number(),
    memoryVectors: v.number(),
    otherScopeExcluded: v.boolean(),
    probeFound: v.boolean(),
    probeRemoved: v.boolean(),
});

/** The scope of the second probe: a bot id no bot has, so no chat ever reads it. */
const OTHER_PROBE_SCOPE = "b:memory-scope-check";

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
    .output(
        v.object({
            keyless: v.number(),
            next: v.union(v.string(), v.null()),
            // The page's first active memory whose vector carries its right key, for a filtered query on that key.
            sample: v.union(v.null(), v.object({ key: v.string(), vector: v.array(v.number()), vectorId: v.string() })),
            vectors: v.number(),
        }),
    )
    .query(async ({ args, ctx }) => {
        const page = await ctx.db
            .query("memories")
            .withIndex("by_userId_type", (q) => q.eq("userId", args.userId))
            .paginate({ cursor: args.cursor ?? null, numItems: KEYLESS_PAGE });
        let keyless = 0;
        let vectors = 0;
        let sample: { key: string; vector: number[]; vectorId: string } | null = null;

        for (const memory of page.page) {
            if (!memory.embeddingId) {
                continue;
            }

            vectors += 1;

            const row = await readMemoryVectorRow(ctx.db, memory.embeddingId);

            if (scopeKeyToSet(memory, row) !== null) {
                keyless += 1;
            } else if (sample === null && row?.memory_scope && !memory.supersededBy) {
                sample = { key: row.memory_scope, vector: row.vector, vectorId: row._id as string };
            }
        }

        return { keyless, next: page.isDone ? null : page.continueCursor, sample, vectors };
    });

/** Whether the account is being erased: the check refuses then (its walk stands down, and nothing may be written). */
export const isCheckBlocked = internalQuery
    .input({ userId: v.string() })
    .output(v.boolean())
    .query(async ({ args, ctx }) => await isAccountDeletionUnderway(ctx, args.userId));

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

/** One of the account's walked vectors, with its stored vector and key. */
type Sample = { key: string; vector: number[]; vectorId: string };

/**
 * Memories of the user whose vector the walk would still change, and those with a vector at all, over at most
 * `KEYLESS_MAX_PAGES` pages: `counted` false when the account holds more, and the check does not pass then.
 */
const countKeyless = async (ctx: ActionCtx, userId: string): Promise<{ counted: boolean; keyless: number; memoryVectors: number; sample: Sample | null }> => {
    let keyless = 0;
    let memoryVectors = 0;
    let sample: Sample | null = null;
    let cursor: string | undefined;

    for (let page = 0; page < KEYLESS_MAX_PAGES; page += 1) {
        const result = await ctx.runQuery(internal.memory.vector_scope_check.countKeylessMemoryVectors, { userId, ...(cursor !== undefined && { cursor }) });

        keyless += result.keyless;
        memoryVectors += result.vectors;
        sample ??= result.sample;

        if (result.next === null) {
            return { counted: true, keyless, memoryVectors, sample };
        }

        cursor = result.next;
    }

    return { counted: false, keyless, memoryVectors, sample };
};

/** A probe vector: a memory vector alone, with no memory row (retrieval maps a hit to a memory by its `embeddingId`). */
const probeVector = (scope: string, userId: string) => {
    // Explicit `undefined`s: the generated reference renders optional keys as required.
    return {
        memory_scope: scope,
        messageId: undefined,
        model: MEMORY_EMBEDDING_MODEL_NAME,
        table: "memories",
        threadId: undefined,
        userId,
        vector: PROBE_VECTOR,
    };
};

const filteredIds = async (ctx: ActionCtx, userId: string, vector: number[], scope: string): Promise<string[]> => {
    const hits = await searchVectors(ctx, vector, {
        dimension: 1024,
        // Wide enough that a vector tied with its exact duplicates (the same text saved twice) is still among the hits.
        limit: 50,
        metadataFilter: { memory_scope: { $in: [scope] } },
        model: MEMORY_EMBEDDING_MODEL_NAME,
        searchAllMessagesForUserId: userId,
        table: "memories",
    });

    return hits.map((hit) => hit._id as string);
};

/**
 * Writes two probes with the same vector, one of the user's own scope and one of another, waits until each comes back through
 * a filter on its own key (so both are indexed), and then reads whether the user's own filter left the other one out. Both are
 * removed in a `finally`, whatever failed; the answer is built only after that, so `probeRemoved` is what happened.
 */
const probe = async (
    ctx: ActionCtx,
    userId: string,
    sample: Sample | null,
    sleep: (milliseconds: number) => Promise<void>,
): Promise<{ backfilledFound: boolean | null; filteredHits: number; otherScopeExcluded: boolean; probeFound: boolean; probeRemoved: boolean }> => {
    let ids: string[] = [];
    let probeRemoved = true;
    let found: { backfilledFound: boolean | null; filteredHits: number; otherScopeExcluded: boolean; probeFound: boolean } = {
        backfilledFound: sample === null ? null : false,
        filteredHits: 0,
        otherScopeExcluded: false,
        probeFound: false,
    };

    try {
        ids = (await ctx.runMutation(internal.agent.vector.insertBatch, {
            vectorDimension: 1024,
            vectors: [probeVector(PROBE_SCOPE, userId), probeVector(OTHER_PROBE_SCOPE, userId)],
        })) as string[];

        const [own, other] = ids;

        if (own === undefined || other === undefined) {
            throw new Error("The probe vectors were not stored");
        }

        for (let attempt = 0; attempt < PROBE_TRIES; attempt += 1) {
            if (attempt > 0) {
                await sleep(PROBE_RETRY_MS);
            }

            const ownHits = await filteredIds(ctx, userId, PROBE_VECTOR, PROBE_SCOPE);
            const otherHits = await filteredIds(ctx, userId, PROBE_VECTOR, OTHER_PROBE_SCOPE);
            const otherIndexed = otherHits.includes(other);
            // A vector the walk patched moments ago may still be on its way to the index: it is asked again with the probes.
            let backfilledFound: boolean | null = null;

            if (sample !== null) {
                const sampleHits = found.backfilledFound === true ? [sample.vectorId] : await filteredIds(ctx, userId, sample.vector, sample.key);

                backfilledFound = sampleHits.includes(sample.vectorId);
            }

            found = {
                backfilledFound,
                filteredHits: ownHits.length,
                otherScopeExcluded: otherIndexed && !ownHits.includes(other),
                probeFound: ownHits.includes(own),
            };

            if (found.probeFound && otherIndexed && backfilledFound !== false) {
                break;
            }
        }
    } finally {
        if (ids.length > 0) {
            await ctx.runMutation(internal.agent.vector.deleteBatch, { ids: ids as Id<"embeddings_1024">[] }).catch((error: unknown) => {
                // A failed removal is part of the answer: the check does not pass then.
                probeRemoved = false;
                console.error("[memory/vector-scope-check] Probe vector cleanup failed:", error);
            });
        }
    }

    return { ...found, probeRemoved };
};

/** The whole check, on the user's shard. Exported for the tests; the route reaches it through {@link runMemoryVectorScopeCheck}. */
export const checkMemoryVectorScope = async (
    ctx: ActionCtx,
    userId: string,
    options: MemoryVectorScopeCheckOptions = {},
): Promise<MemoryVectorScopeCheckResult> => {
    // Answered as a field, not thrown: an error's code does not survive the call to the user's shard.
    if (await ctx.runQuery(internal.memory.vector_scope_check.isCheckBlocked, { userId })) {
        return {
            backfilledFound: null,
            counted: false,
            done: false,
            erasing: true,
            filteredHits: 0,
            keyless: 0,
            memoryVectors: 0,
            otherScopeExcluded: false,
            probeFound: false,
            probeRemoved: true,
        };
    }

    const done = await runWalk(ctx, userId);
    const { counted, keyless, memoryVectors, sample } = await countKeyless(ctx, userId);
    const probed = await probe(ctx, userId, sample, options.sleep ?? pause);
    const result = { counted, done, erasing: false, keyless, memoryVectors, ...probed };

    ctx.log.event("memory.vector_scope_check", result);

    return result;
};

export const runMemoryVectorScopeCheck = internalAction
    .input({ userId: v.string() })
    .output(vCheckResult)
    .action(async ({ args, ctx }) => await checkMemoryVectorScope(ctx, args.userId));
