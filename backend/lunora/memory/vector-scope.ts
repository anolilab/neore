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
 * A vector the walk patched is upserted to the index after the commit. Lunora retries a failed upsert, but
 * up to 4 hours apart, and gives up after 8 tries, so a finished walk does not say the index holds the keys: until `vector-scope-verify.ts` has read every memory vector back from the
 * index (`getByIds`), re-upserted what it lacked and found nothing wrong, retrieval does not filter on `memory_scope`. The
 * verification's claim holds `verified:<ms>` once it has; before that, its attempts and the lease of the one running.
 */
export const VERIFY_LEASE_MS = 15 * 60 * 1000;

/** Verification passes (or takeovers of a dead run) one shard gets in a row that found work left, before it is left alone. */
export const VERIFY_MAX_ATTEMPTS = 12;

/** The wait between a walk's end and its first verification, for the upserts the walk's patches queued to reach the index. */
const VERIFY_FIRST_DELAY_MS = 60 * 1000;

/** The wait before a pass that follows a repair: the index shows an upsert a moment later, so an immediate pass would read the old state. */
const VERIFY_REPAIR_DELAY_MS = 5 * 60 * 1000;

/**
 * Claim scope of the shard's check that the index serves a filter on the probe bucket (`memory_bucket`): `ready:<ms>` once a canary
 * vector written now was found by that filter. Vectorize builds a metadata index asynchronously and indexes a property only for
 * vectors written after it, and a deploy cannot wait for either, so the read-back asks the index itself before it probes or writes a
 * bucket. The index is shared, so the answer holds for every shard, but each shard records its own.
 */
export const BUCKET_READY_CLAIM = "memory-vector-bucket-ready";

/** How long a run that found the bucket index not ready leaves the shard alone: it is tried again after this, and no attempt is spent. */
export const BUCKET_INDEX_RETRY_MS = 30 * 60 * 1000;

/** Claim scope of the index verification (`vector-scope-verify.ts`); the key is the shard's user id. */
export const VERIFIED_CLAIM = "memory-vector-scope-verified";

/**
 * Claim scope of the periodic re-check of a verified shard: a vector linked after the verification can lose its upsert too, with
 * nothing to retry it. The same passes run again once the shard's last clean one is {@link RECHECK_INTERVAL_MS} old, from the
 * housekeeping sweep; the verified marker (the filter's gate) stays while they run.
 */
export const RECHECK_CLAIM = "memory-vector-scope-rechecked";

/** How often a verified shard is read back again: a shard costs a few runs of {@link RUN_CALL_BUDGET}-bounded calls once a week. */
export const RECHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

const VERIFIED = "verified";

/** Which claim a verification pass keeps its place in: the first one gates the filter, the re-check keeps it right. */
export type VerifyScope = typeof VERIFIED_CLAIM | typeof RECHECK_CLAIM;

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

    const rechecked = await claimRow(ctx, RECHECK_CLAIM, userId);

    if (rechecked !== null) {
        await ctx.db.delete("idempotencyClaims", rechecked._id);
    }
};

/** Whether the shard has seen the index serve a filter on the probe bucket (`ready:<ms>`). One indexed read. */
export const isBucketIndexReady = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<boolean> => {
    const claim = await claimRow(ctx, BUCKET_READY_CLAIM, userId);

    return claim?.result?.startsWith("ready:") === true;
};

/** Records that the index served a filter on the probe bucket, once. */
export const markBucketIndexReady = async (ctx: Pick<MutationCtx, "db">, userId: string, now: number): Promise<void> => {
    const existing = await claimRow(ctx, BUCKET_READY_CLAIM, userId);

    if (existing?.result?.startsWith("ready:") === true) {
        return;
    }

    const claimedAt = existing?.claimedAt ?? (await claimFence(ctx, BUCKET_READY_CLAIM, userId, { ttlMs: SCOPE_CLAIM_TTL_MS, userId }));

    if (claimedAt !== null) {
        await recordClaimResult(ctx, BUCKET_READY_CLAIM, userId, claimedAt, `ready:${String(now)}`);
    }
};

/** Whether this shard's vectors have been read back from the index with their keys (`verified:<ms>`). One indexed read. */
export const isMemoryVectorScopeVerified = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<boolean> => {
    const claim = await claimRow(ctx, VERIFIED_CLAIM, userId);

    return claim?.result?.startsWith(`${VERIFIED}:`) === true;
};

/** What a verification claim that has not verified holds: runs started, until when the last is trusted, and the pass's place. */
interface VerifyState {
    /** The last vector of the page at `cursor` a run handled before it spent its budget inside the page: `<creation time>:<id>`, so a row deleted since cannot move the place. */
    after?: string;
    attempts: number;
    /** The first verification's one-time pass that upserts the vectors written before the metadata index; the next pass reads back. */
    backfill?: boolean;
    cursor?: string;
    /** A page of this pass needed a repair or held a row without its key: the pass cannot mark the shard verified. */
    dirty: boolean;
    leaseUntil: number;
    /** The run the claim names: only a job holding it may advance the pass or record the marker. */
    token?: string;
}

const parseVerifyState = (result: string | undefined): VerifyState => {
    try {
        const parsed = JSON.parse(result ?? "{}") as {
            after?: unknown;
            attempts?: unknown;
            backfill?: unknown;
            cursor?: unknown;
            dirty?: unknown;
            leaseUntil?: unknown;
            token?: unknown;
        };

        return {
            attempts: typeof parsed.attempts === "number" ? parsed.attempts : 0,
            ...(parsed.backfill === true && { backfill: true }),
            ...(typeof parsed.cursor === "string" && { cursor: parsed.cursor }),
            ...(typeof parsed.after === "string" && { after: parsed.after }),
            dirty: parsed.dirty === true,
            leaseUntil: typeof parsed.leaseUntil === "number" ? parsed.leaseUntil : 0,
            ...(typeof parsed.token === "string" && { token: parsed.token }),
        };
    } catch {
        return { attempts: 0, dirty: false, leaseUntil: 0 };
    }
};

/** Whether the run holding `token` on the claim `claimedAt` is still the claim's current one: a superseded job (late, redelivered, or of a walk since restarted) is not. */
export const isCurrentVerifyRun = async (
    ctx: Pick<QueryCtx, "db">,
    userId: string,
    claimedAt: number,
    token: string | undefined,
    scope: VerifyScope,
): Promise<boolean> => {
    const claim = await claimRow(ctx, scope, userId);

    return claim?.claimedAt === claimedAt && parseVerifyState(claim.result).token === token;
};

/**
 * Puts a run off because the index does not serve a filter on the probe bucket yet: the attempt its arming counted is given back
 * (so an index still being built cannot use up a shard's attempts) and the lease is set to {@link BUCKET_INDEX_RETRY_MS}, after
 * which the sweep arms the run again from the same place. Only for the run holding the claim's current token. Whether it did.
 */
export const deferMemoryVectorVerify = async (
    ctx: Pick<MutationCtx, "db">,
    userId: string,
    claimedAt: number,
    token: string | undefined,
    scope: VerifyScope,
    now: number,
): Promise<boolean> => {
    if (!(await isCurrentVerifyRun(ctx, userId, claimedAt, token, scope))) {
        return false;
    }

    const existing = await claimRow(ctx, scope, userId);
    const state = parseVerifyState(existing?.result);

    return await recordClaimResult(
        ctx,
        scope,
        userId,
        claimedAt,
        JSON.stringify({ ...state, attempts: Math.max(state.attempts - 1, 0), leaseUntil: now + BUCKET_INDEX_RETRY_MS }),
    );
};

/** Saves the pass's place under a fresh lease and schedules the action run that reads from it. */
const scheduleVerify = async (
    ctx: Pick<MutationCtx, "db" | "scheduler">,
    userId: string,
    claimedAt: number,
    state: VerifyState,
    delayMs: number,
    scope: VerifyScope,
): Promise<void> => {
    // A new token per scheduled run: a job of an earlier run (late, or redelivered) no longer matches the claim and writes nothing.
    const token = crypto.randomUUID();

    await recordClaimResult(ctx, scope, userId, claimedAt, JSON.stringify({ ...state, leaseUntil: Date.now() + delayMs + VERIFY_LEASE_MS, token }));
    await runAfterOnShard(
        ctx.scheduler,
        delayMs,
        internal.memory.vector_scope_verify.verifyMemoryVectorScope,
        {
            claimedAt,
            ...(state.cursor !== undefined && { cursor: state.cursor }),
            dirty: state.dirty,
            ...(state.after !== undefined && { after: state.after }),
            recheck: scope === RECHECK_CLAIM,
            token,
            ...(state.backfill === true && { backfill: true }),
            // Known from the claim, so the run does not check the index again (a call each run).
            ...((await isBucketIndexReady(ctx, userId)) && { bucketReady: true }),
            userId,
        },
        userId,
        // A transient index or shard failure retries this run (the token still matches) instead of waiting out the lease.
        SYNC_RETRY,
    );
};

/**
 * Starts a verification of the finished walk's vectors against the index, or takes over one whose run died (its lease lapsed)
 * from its saved place, unless the shard is verified, one is running or {@link VERIFY_MAX_ATTEMPTS} passes or takeovers in a row
 * found work left. The run is an action (`verifyMemoryVectorScope`): the index is read and written there.
 */
export const armMemoryVectorScopeVerify = async (
    ctx: Pick<MutationCtx, "db" | "scheduler">,
    userId: string,
    delayMs: number,
    scope: VerifyScope = VERIFIED_CLAIM,
): Promise<void> => {
    const existing = await claimRow(ctx, scope, userId);
    const finishedAt = existing?.result?.startsWith(`${VERIFIED}:`) === true ? Number(existing.result.slice(VERIFIED.length + 1)) : null;

    // The first verification ends once; a re-check ends until its interval has passed, then a new pass starts.
    if (finishedAt !== null && (scope === VERIFIED_CLAIM || !Number.isFinite(finishedAt) || Date.now() - finishedAt < RECHECK_INTERVAL_MS)) {
        return;
    }

    const stale = parseVerifyState(finishedAt === null ? existing?.result : undefined);
    // A re-check whose runs all died (the index was down) is tried afresh after its interval, so an outage never stops it for good.
    const state =
        scope === RECHECK_CLAIM && stale.attempts >= VERIFY_MAX_ATTEMPTS && Date.now() - stale.leaseUntil >= RECHECK_INTERVAL_MS
            ? { ...stale, attempts: 0 }
            : stale;

    if (state.leaseUntil > Date.now() || state.attempts >= VERIFY_MAX_ATTEMPTS) {
        return;
    }

    const claimedAt = existing?.claimedAt ?? (await claimFence(ctx, scope, userId, { ttlMs: SCOPE_CLAIM_TTL_MS, userId }));

    if (claimedAt === null) {
        return;
    }

    // A first verification of a shard (no pass yet) starts with the one-time backfill pass.
    const backfill = scope === VERIFIED_CLAIM && existing === null ? { backfill: true } : {};

    await scheduleVerify(ctx, userId, claimedAt, { ...state, ...backfill, attempts: state.attempts + 1 }, delayMs, scope);
};

/**
 * Starts the periodic re-check of a verified shard (see {@link RECHECK_CLAIM}): nothing unless the shard is verified, its last
 * clean pass is old enough and none is running. The housekeeping sweep calls it, one shard per sweep.
 */
export const armMemoryVectorScopeRecheck = async (ctx: Pick<MutationCtx, "db" | "scheduler">, userId: string): Promise<void> => {
    const marker = await claimRow(ctx, VERIFIED_CLAIM, userId);
    const last = await claimRow(ctx, RECHECK_CLAIM, userId);
    const timeOf = (result: string | undefined): number => (result?.startsWith(`${VERIFIED}:`) === true ? Number(result.slice(VERIFIED.length + 1)) : NaN);
    const verifiedAt = timeOf(marker?.result);

    if (!Number.isFinite(verifiedAt)) {
        return;
    }

    // The first check counts from the verification, later ones from the last clean pass; a pass in progress has no time.
    const reference = Math.max(verifiedAt, Number.isFinite(timeOf(last?.result)) ? timeOf(last?.result) : 0);

    if (last !== null && !Number.isFinite(timeOf(last.result))) {
        await armMemoryVectorScopeVerify(ctx, userId, 0, RECHECK_CLAIM);

        return;
    }

    if (Date.now() - reference >= RECHECK_INTERVAL_MS) {
        await armMemoryVectorScopeVerify(ctx, userId, 0, RECHECK_CLAIM);
    }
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
    progress: { after?: string; cursor?: string; dirty: boolean; token?: string },
    now: number,
    scope: VerifyScope = VERIFIED_CLAIM,
): Promise<boolean> => {
    const existing = await claimRow(ctx, scope, userId);

    if (existing?.claimedAt !== claimedAt || !(await isMemoryVectorScopeDone(ctx, userId)) || existing.result?.startsWith(`${VERIFIED}:`) === true) {
        return false;
    }

    const state = parseVerifyState(existing.result);

    // A stale job (an earlier run's, delivered late or again) holds an old token: it exits without writing.
    if (state.token !== progress.token) {
        return false;
    }

    if (progress.cursor !== undefined || progress.after !== undefined) {
        await scheduleVerify(
            ctx,
            userId,
            claimedAt,
            {
                attempts: state.attempts,
                ...(state.backfill === true && { backfill: true }),
                ...(progress.cursor !== undefined && { cursor: progress.cursor }),
                dirty: progress.dirty,
                leaseUntil: 0,
                ...(progress.after !== undefined && { after: progress.after }),
            },
            0,
            scope,
        );

        return false;
    }

    // The backfill pass only upserted: the pass that reads the index back follows it, whatever it found.
    if (!progress.dirty && state.backfill !== true) {
        return await recordClaimResult(ctx, scope, userId, claimedAt, `${VERIFIED}:${String(now)}`);
    }

    const attempts = state.attempts + 1;

    if (attempts < VERIFY_MAX_ATTEMPTS) {
        await scheduleVerify(ctx, userId, claimedAt, { attempts, dirty: false, leaseUntil: 0 }, VERIFY_REPAIR_DELAY_MS, scope);
    } else if (scope === RECHECK_CLAIM) {
        // A re-check that keeps finding work is left until its next interval; the shard stays verified.
        await recordClaimResult(ctx, scope, userId, claimedAt, `${VERIFIED}:${String(now)}`);
    } else {
        await recordClaimResult(ctx, scope, userId, claimedAt, JSON.stringify({ attempts, dirty: false, leaseUntil: 0 }));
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

        // repo-rule-disable-next-line date-now-in-transaction -- the lease is written with the wall clock by the walk's steps, so it is read against it
        const now = Date.now();
        let existing = await claimRow(ctx, SCOPE_CLAIM, userId);

        // A walk that finished before its time was kept: walked again once, so its end is known.
        if (existing?.result === DONE) {
            await ctx.db.delete("idempotencyClaims", existing._id);
            existing = null;
        } else if (isDoneResult(existing?.result)) {
            // Walked, not yet read back from the index: starts the verification, or its next run once the last lapsed.
            await armMemoryVectorScopeVerify(ctx, userId, 0);
            // A verified shard is read back again once a week, for the vectors linked since.
            await armMemoryVectorScopeRecheck(ctx, userId);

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
