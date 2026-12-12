/**
 * The `memory_scope` key on a memory's vector (`memoryScopeKey` in `retrieve-ranking.ts`): a Vectorize metadata field on
 * `embeddings_1024`, so a memory search can filter a scope before its top-K cut. Every writer of a memory vector stamps it
 * (`insertBatch` refuses one without). Vectors written before the key existed get it here: a per-shard backfill, started
 * by the shard housekeeping sweep and by a memory search (a shard idle past the housekeeping horizon is not swept), walks
 * the user's memories {@link SCOPE_PAGE} at a time and sets the key on each memory's vector row. Lunora's vector sync
 * writes a patched row to the index after commit, so a patch is a row write with no model call.
 *
 * The walk's place is kept in a claim row that never expires (`lib/claim-once.ts`), so a finished shard costs one read on
 * later sweeps, and {@link isMemoryVectorScopeDone} says whether a shard's vectors are all keyed. A step runs only when it
 * is the one the saved place names (its chain and cursor): a late or repeated delivery, or a step of a chain another sweep
 * took over once its lease lapsed, writes and schedules nothing, so the chain never forks. Each step reads the vector row
 * again and patches only one that differs, so a rerun converges. A vector is patched only when it is the memory's own
 * (`table: "memories"`, the memory's owner); a memory without a vector row, or naming both a bot and a project (no key),
 * is left as it is. It stands down for an account being erased: the claim row is tagged with the user, and one written
 * behind the erasure would survive it.
 */
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx, MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { setMemoryVectorScope } from "../agent/table-writes";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { claimFence, claimRow, recordClaimResult } from "../lib/claim-once";
import { callOnShard } from "../lib/cross-shard";
import { currentUserShard } from "../lib/shard-context";
import { SYNC_RETRY } from "../agent/thread-search-triggers";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";
import { memoryScopeKey, rowScope } from "./retrieve-ranking";

/** Memory rows one step reads: each with a vector costs one vector read and at most one patch. */
export const SCOPE_PAGE = 32;

/** How long a step chain is trusted to be alive; past it, the next sweep resumes it from its saved place. */
export const SCOPE_LEASE_MS = 60 * 60 * 1000;

/** The claim holds the walk's place, so the claim purge must not take it: it never lapses in practice. */
const SCOPE_CLAIM_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/** Claim scope of the backfill; the key is the shard's user id. */
export const SCOPE_CLAIM = "memory-vector-scope";

/** The claim result of a finished walk, `done:<ms>` with the time it finished; a walk that finished before the time was kept left a plain `done`. */
const DONE = "done";

/**
 * A vector the walk patched is upserted to the index after the commit, and a failed upsert is logged and not retried, so a
 * finished walk does not say the index holds the keys: until `vector-scope-verify.ts` has read every memory vector back from the
 * index (`getByIds`), re-upserted what it lacked and found nothing wrong, retrieval does not filter on `memory_scope`. The
 * verification's claim holds `verified:<ms>` once it has; before that, its attempts and the lease of the one running.
 */
export const VERIFY_LEASE_MS = 15 * 60 * 1000;

/** Verification passes (or takeovers of a dead run) one shard gets in a row that found work left, before it is left alone. */
export const VERIFY_MAX_ATTEMPTS = 12;

/** The wait between a walk's end and its first verification, for the upserts the walk's patches queued to reach the index. */
const VERIFY_FIRST_DELAY_MS = 60 * 1000;

/** Claim scope of the index verification (`vector-scope-verify.ts`); the key is the shard's user id. */
export const VERIFIED_CLAIM = "memory-vector-scope-verified";

const VERIFIED = "verified";

const isDoneResult = (result: string | undefined): boolean => result === DONE || result?.startsWith(`${DONE}:`) === true;

/** The table memory vectors live in (bge-m3, 1024 wide). */
const VECTOR_TABLE = "embeddings_1024";

type ScopeDb = Pick<MutationCtx, "db">["db"];

/**
 * The key a memory's vector row should carry, or `null` when the walk leaves it as it is: the memory names no key (both a bot
 * and a project), the row is gone, is not a memory vector of the memory's owner (fail closed), or already carries the key.
 */
export const scopeKeyToSet = (memory: Pick<Doc<"memories">, "botId" | "projectId" | "userId">, row: Doc<"embeddings_1024"> | null): string | null => {
    const key = memoryScopeKey(rowScope(memory));

    return key === null || row === null || row.table !== "memories" || row.userId !== memory.userId || row.memory_scope === key ? null : key;
};

/** Reads a memory's vector row from the table memory vectors live in. An id of another table reads as no row. */
export const readMemoryVectorRow = async (db: Pick<ScopeDb, "get">, vectorId: string) => await db.get(VECTOR_TABLE, vectorId as Id<"embeddings_1024">);

/**
 * Sets the memory's scope key on its vector row. Does nothing for a vector row that is gone, is not a memory vector of the
 * memory's owner (fail closed), or already carries the key. Whether it patched.
 */
export const alignVectorScope = async (db: ScopeDb, memory: Pick<Doc<"memories">, "botId" | "projectId" | "userId">, vectorId: string): Promise<boolean> => {
    // A read that throws is a real fault: it fails the step, which rolls back and resumes from its saved place, so the walk
    // never marks done past a row it could not read.
    const row = await readMemoryVectorRow(db, vectorId);
    const key = scopeKeyToSet(memory, row);

    if (key === null || row === null) {
        return false;
    }

    await setMemoryVectorScope(db, row._id, key);

    return true;
};

/** Where the walk stands: the cursor of the next page (absent for the first), the chain that walks it and until when it is trusted. */
export interface ScopePlace {
    chain?: number;
    cursor?: string;
    leaseUntil?: number;
}

/** Pure: the saved place, or the start for a missing or unreadable one (every step is idempotent). */
export const parseScopePlace = (result: string | undefined): ScopePlace => {
    try {
        const parsed = JSON.parse(result ?? "{}") as ScopePlace;

        return {
            ...(typeof parsed.chain === "number" && { chain: parsed.chain }),
            ...(typeof parsed.cursor === "string" && { cursor: parsed.cursor }),
            ...(typeof parsed.leaseUntil === "number" && { leaseUntil: parsed.leaseUntil }),
        };
    } catch {
        return {};
    }
};

/** Saves `cursor` as the place under `chain` with a fresh lease, and schedules the step that reads from it. */
const continueScope = async (ctx: Pick<MutationCtx, "db" | "scheduler">, userId: string, claimedAt: number, chain: number, cursor: string | undefined) => {
    const place: ScopePlace = { chain, leaseUntil: Date.now() + SCOPE_LEASE_MS, ...(cursor !== undefined && { cursor }) };

    await recordClaimResult(ctx, SCOPE_CLAIM, userId, claimedAt, JSON.stringify(place));
    await runAfterOnShard(
        ctx.scheduler,
        0,
        internal.memory.vector_scope.stepMemoryVectorScope,
        { chain, ...(cursor !== undefined && { cursor }) },
        userId,
        SYNC_RETRY,
    );
};

/**
 * Starts this shard's backfill over from the beginning: its claim and its verification are removed, so the filter stays off until a new walk is
 * done and verified, and a running chain stands down at its next step. For rows that arrive with vectors a walk has not seen (a guest's,
 * moved in by the account merge), whatever key their copy carries.
 */
export const restartMemoryVectorScope = async (ctx: Pick<MutationCtx, "db">, userId: string): Promise<void> => {
    const claim = await claimRow(ctx, SCOPE_CLAIM, userId);

    if (claim !== null) {
        await ctx.db.delete("idempotencyClaims", claim._id);
    }

    // The keys the new walk sets are not in the index yet: the filter stays off until it is verified again.
    const verified = await claimRow(ctx, VERIFIED_CLAIM, userId);

    if (verified !== null) {
        await ctx.db.delete("idempotencyClaims", verified._id);
    }
};

/** Whether this shard's vectors have been read back from the index with their keys (`verified:<ms>`). One indexed read. */
export const isMemoryVectorScopeVerified = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<boolean> => {
    const claim = await claimRow(ctx, VERIFIED_CLAIM, userId);

    return claim?.result?.startsWith(`${VERIFIED}:`) === true;
};

/** What a verification claim that has not verified holds: runs started, until when the last is trusted, and the pass's place. */
interface VerifyState {
    attempts: number;
    cursor?: string;
    /** A page of this pass needed a repair or held a row without its key: the pass cannot mark the shard verified. */
    dirty: boolean;
    leaseUntil: number;
}

const parseVerifyState = (result: string | undefined): VerifyState => {
    try {
        const parsed = JSON.parse(result ?? "{}") as { attempts?: unknown; cursor?: unknown; dirty?: unknown; leaseUntil?: unknown };

        return {
            attempts: typeof parsed.attempts === "number" ? parsed.attempts : 0,
            ...(typeof parsed.cursor === "string" && { cursor: parsed.cursor }),
            dirty: parsed.dirty === true,
            leaseUntil: typeof parsed.leaseUntil === "number" ? parsed.leaseUntil : 0,
        };
    } catch {
        return { attempts: 0, dirty: false, leaseUntil: 0 };
    }
};

/** Saves the pass's place under a fresh lease and schedules the action run that reads from it. */
const scheduleVerify = async (
    ctx: Pick<MutationCtx, "db" | "scheduler">,
    userId: string,
    claimedAt: number,
    state: VerifyState,
    delayMs: number,
): Promise<void> => {
    await recordClaimResult(ctx, VERIFIED_CLAIM, userId, claimedAt, JSON.stringify({ ...state, leaseUntil: Date.now() + delayMs + VERIFY_LEASE_MS }));
    await runAfterOnShard(
        ctx.scheduler,
        delayMs,
        internal.memory.vector_scope_verify.verifyMemoryVectorScope,
        { claimedAt, ...(state.cursor !== undefined && { cursor: state.cursor }), dirty: state.dirty, userId },
        userId,
    );
};

/**
 * Starts a verification of the finished walk's vectors against the index, or takes over one whose run died (its lease lapsed)
 * from its saved place, unless the shard is verified, one is running or {@link VERIFY_MAX_ATTEMPTS} passes or takeovers in a row
 * found work left. The run is an action (`verifyMemoryVectorScope`): the index is read and written there.
 */
export const armMemoryVectorScopeVerify = async (ctx: Pick<MutationCtx, "db" | "scheduler">, userId: string, delayMs: number): Promise<void> => {
    const existing = await claimRow(ctx, VERIFIED_CLAIM, userId);

    if (existing?.result?.startsWith(`${VERIFIED}:`) === true) {
        return;
    }

    const state = parseVerifyState(existing?.result);

    if (state.leaseUntil > Date.now() || state.attempts >= VERIFY_MAX_ATTEMPTS) {
        return;
    }

    const claimedAt = existing?.claimedAt ?? (await claimFence(ctx, VERIFIED_CLAIM, userId, { ttlMs: SCOPE_CLAIM_TTL_MS, userId }));

    if (claimedAt === null) {
        return;
    }

    await scheduleVerify(ctx, userId, claimedAt, { ...state, attempts: state.attempts + 1 }, delayMs);
};

/**
 * What a verification run saved: it stopped at `cursor` with its call budget spent (the next run goes on from there), or, with no
 * cursor, it read the last page. A finished pass that found nothing wrong records `verified:<ms>`; one that repaired something
 * starts a new pass, which re-reads what it repaired (one attempt, up to {@link VERIFY_MAX_ATTEMPTS}). Only for the run whose
 * claim still holds the key: a restarted walk took it away. Whether the shard is now verified.
 */
export const saveMemoryVectorVerifyProgress = async (
    ctx: Pick<MutationCtx, "db" | "scheduler">,
    userId: string,
    claimedAt: number,
    progress: { cursor?: string; dirty: boolean },
    now: number,
): Promise<boolean> => {
    const existing = await claimRow(ctx, VERIFIED_CLAIM, userId);

    if (existing?.claimedAt !== claimedAt || !(await isMemoryVectorScopeDone(ctx, userId)) || existing.result?.startsWith(`${VERIFIED}:`) === true) {
        return false;
    }

    const state = parseVerifyState(existing.result);

    if (progress.cursor !== undefined) {
        await scheduleVerify(ctx, userId, claimedAt, { attempts: state.attempts, cursor: progress.cursor, dirty: progress.dirty, leaseUntil: 0 }, 0);

        return false;
    }

    if (!progress.dirty) {
        return await recordClaimResult(ctx, VERIFIED_CLAIM, userId, claimedAt, `${VERIFIED}:${String(now)}`);
    }

    const attempts = state.attempts + 1;

    if (attempts >= VERIFY_MAX_ATTEMPTS) {
        await recordClaimResult(ctx, VERIFIED_CLAIM, userId, claimedAt, JSON.stringify({ attempts, dirty: false, leaseUntil: 0 }));
    } else {
        await scheduleVerify(ctx, userId, claimedAt, { attempts, dirty: false, leaseUntil: 0 }, 0);
    }

    return false;
};

/**
 * When this shard's backfill finished, or `null` while it is running, never started, the claim is missing, or the walk finished
 * before the time was kept (a plain `done`): when that walk ended is unknown, so no settle can be counted from it, and the
 * next sweep walks the shard again ({@link sweepMemoryVectorScope}). One indexed read.
 */
export const memoryVectorScopeDoneAt = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<number | null> => {
    const claim = await claimRow(ctx, SCOPE_CLAIM, userId);
    const result = claim?.result;

    if (result === undefined || result === DONE || !isDoneResult(result)) {
        return null;
    }

    const finishedAt = Number(result.slice(DONE.length + 1));

    return Number.isFinite(finishedAt) ? finishedAt : null;
};

/**
 * Whether every memory vector of this shard's user carries its scope key: the backfill finished (either marker), and every
 * writer since stamps it. One indexed read; false while the walk is running, never started or the claim is missing.
 */
export const isMemoryVectorScopeDone = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<boolean> => {
    const claim = await claimRow(ctx, SCOPE_CLAIM, userId);

    return isDoneResult(claim?.result);
};

/**
 * Starts this shard's backfill, or takes over one whose chain died (its lease lapsed) from the place it saved. A finished or
 * running backfill is left alone. Run by the shard housekeeping sweep, and by a memory search. One indexed read when there
 * is nothing to do.
 */
export const sweepMemoryVectorScope = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const userId = currentUserShard();

        // A claim row written behind the deletion workflow's claim step would survive the erasure.
        if (userId === undefined || (await isAccountDeletionUnderway(ctx, userId))) {
            return null;
        }

        const now = Date.now();
        let existing = await claimRow(ctx, SCOPE_CLAIM, userId);

        // A walk that finished before its time was kept: walked again once, so its end is known.
        if (existing?.result === DONE) {
            await ctx.db.delete("idempotencyClaims", existing._id);
            existing = null;
        } else if (isDoneResult(existing?.result)) {
            // Walked, not yet read back from the index: starts the verification, or its next run once the last lapsed.
            await armMemoryVectorScopeVerify(ctx, userId, 0);

            return null;
        }

        const place = parseScopePlace(existing?.result);

        if (place.leaseUntil !== undefined && place.leaseUntil > now) {
            return null;
        }

        const claimedAt = existing?.claimedAt ?? (await claimFence(ctx, SCOPE_CLAIM, userId, { ttlMs: SCOPE_CLAIM_TTL_MS, userId }));

        if (claimedAt !== null) {
            // A new chain: a step of the dead one, delivered late, no longer matches and stops.
            await continueScope(ctx, userId, claimedAt, now, place.cursor);
        }

        return null;
    });

/**
 * One step on the current shard: up to {@link SCOPE_PAGE} of the user's memories, the vector of each keyed with its
 * memory's scope, then the next step, or the walk is done. Only the step the saved place names runs.
 */
export const stepMemoryVectorScope = internalMutation
    .input({ chain: v.number(), cursor: v.optional(v.string().max(MAX_LENGTH.cursor)) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const userId = currentUserShard();

        if (userId === undefined) {
            return null;
        }

        const claim = await claimRow(ctx, SCOPE_CLAIM, userId);

        if (claim === null || isDoneResult(claim.result)) {
            return null;
        }

        const place = parseScopePlace(claim.result);

        if (place.chain !== args.chain || place.cursor !== args.cursor || (await isAccountDeletionUnderway(ctx, userId))) {
            return null;
        }

        const page = await ctx.db
            .query("memories")
            .withIndex("by_userId_type", (q) => q.eq("userId", userId))
            .paginate({ cursor: args.cursor ?? null, numItems: SCOPE_PAGE });
        let patched = 0;

        for (const memory of page.page) {
            if (memory.embeddingId && (await alignVectorScope(ctx.db, memory, memory.embeddingId))) {
                patched += 1;
            }
        }

        // A page with no cursor to go on ends the walk: starting over would loop.
        const next = page.isDone ? null : page.continueCursor;

        ctx.log.event("memory.vector_scope_swept", { done: next === null, patched, read: page.page.length });

        // The place is saved with the step's own writes, so a chain that dies resumes here, not at the start.
        await (next === null
            ? recordClaimResult(ctx, SCOPE_CLAIM, userId, claim.claimedAt, `${DONE}:${String(ctx.now)}`)
            : continueScope(ctx, userId, claim.claimedAt, args.chain, next));

        if (next === null) {
            await armMemoryVectorScopeVerify(ctx, userId, VERIFY_FIRST_DELAY_MS);
        }

        return null;
    });

/** When each shard last asked for its backfill from this isolate (`startMemoryVectorScope`), oldest first. */
const askedAt = new Map<string, number>();

export const SCOPE_ASK_INTERVAL_MS = 10 * 60 * 1000;
/** Shards {@link askedAt} remembers at most; past it, the oldest ask is forgotten (it may ask again sooner). */
const SCOPE_ASKED_MAX = 1000;

/** How many shards the throttle remembers (for tests). */
export const scopeAsksRemembered = (): number => askedAt.size;

/** Clears the throttle (for tests). */
export const resetScopeAsks = (): void => {
    askedAt.clear();
};

/**
 * Starts the shard's backfill if it never ran or its chain died. Housekeeping skips a shard idle past its horizon, and a
 * search records no activity, so a returning user's memory search is what reaches it. At most once per shard per isolate
 * per interval; best effort, a search never fails on it.
 */
export const startMemoryVectorScope = async (ctx: ActionCtx, userId: string): Promise<void> => {
    const now = Date.now();

    if (now - (askedAt.get(userId) ?? 0) < SCOPE_ASK_INTERVAL_MS) {
        return;
    }

    // Delete first, so the re-inserted key moves to the end and the map stays in ask order.
    askedAt.delete(userId);

    for (const [key, at] of askedAt) {
        if (now - at < SCOPE_ASK_INTERVAL_MS && askedAt.size < SCOPE_ASKED_MAX) {
            break;
        }

        askedAt.delete(key);
    }

    askedAt.set(userId, now);

    try {
        // The sweep keys its walk on the shard it runs on, so it must run on `userId`'s.
        await (currentUserShard() === userId
            ? ctx.runMutation(internal.memory.vector_scope.sweepMemoryVectorScope, {})
            : callOnShard(internal.memory.vector_scope.sweepMemoryVectorScope, {}, { shardKey: userId }));
    } catch (error) {
        console.warn("[memory/vector-scope] Could not start the scope backfill:", error);
    }
};
