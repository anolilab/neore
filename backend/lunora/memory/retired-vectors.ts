/**
 * The vectors of memory rows retired before a retirement dropped its row's vector (`supersedeMemory`). Each still takes a
 * slot in the top hits of a meaning search, where the row is then passed over for being superseded. A per-shard backfill,
 * started by the shard housekeeping sweep, walks the user's rows {@link RETIRED_VECTORS_PAGE} at a time and drops the
 * vector of each retired row that still has one (`dropMemoryVector`: the row stays, a failed delete is recorded in
 * `memoryCleanups`). Its place is kept in a claim row (`lib/claim-once.ts`), so a finished shard costs one read on later
 * sweeps.
 *
 * A step runs only when it is the one the saved place names (its cursor), so a redelivered or duplicated step writes
 * nothing and the chain never forks; a chain that died is resumed from its place once its lease lapses. Each step reads
 * the rows again, so a rerun drops only vectors still there. It stands down for an account being erased: the claim row is
 * tagged with the user, and one written behind the erasure would survive it.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { claimFence, claimRow, recordClaimResult } from "../lib/claim-once";
import { currentUserShard } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";
import { dropMemoryVector } from "./functions";

/** Memory rows one step reads: each retired one with a vector costs a patch and a vector delete. */
export const RETIRED_VECTORS_PAGE = 100;

/** How long a step chain is trusted to be alive; past it, the next housekeeping sweep resumes it from its saved place. */
const RETIRED_VECTORS_LEASE_MS = 60 * 60 * 1000;

/** The claim holds the walk's place, so the claim purge must not take it: it never lapses in practice. */
const RETIRED_VECTORS_CLAIM_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/** Claim scope of the backfill; the key is the shard's user id. */
const RETIRED_VECTORS_SCOPE = "memory-retired-vectors";

const DONE = "done";

/** Where the walk stands: the cursor of the next page (absent for the first) and until when its chain is trusted. */
interface Place {
    cursor?: string;
    leaseUntil?: number;
}

/** The saved place, or the start for a missing or unreadable one (every step is idempotent). */
const parsePlace = (result: string | undefined): Place => {
    try {
        const parsed = JSON.parse(result ?? "{}") as Place;

        return {
            ...(typeof parsed.cursor === "string" && { cursor: parsed.cursor }),
            ...(typeof parsed.leaseUntil === "number" && { leaseUntil: parsed.leaseUntil }),
        };
    } catch {
        return {};
    }
};

/** Saves `cursor` as the place with a fresh lease, and schedules the step that reads from it. */
const continueWalk = async (ctx: Pick<MutationCtx, "db" | "scheduler">, userId: string, claimedAt: number, cursor: string | undefined): Promise<void> => {
    const place: Place = { leaseUntil: Date.now() + RETIRED_VECTORS_LEASE_MS, ...(cursor !== undefined && { cursor }) };

    await recordClaimResult(ctx, RETIRED_VECTORS_SCOPE, userId, claimedAt, JSON.stringify(place));
    await runAfterOnShard(ctx.scheduler, 0, internal.memory.retired_vectors.stepRetiredMemoryVectors, cursor === undefined ? {} : { cursor }, userId);
};

/** Starts this shard's backfill, or takes over one whose chain died, from its saved place. One read when done or running. */
export const sweepRetiredMemoryVectors = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const userId = currentUserShard();

        if (userId === undefined || (await isAccountDeletionUnderway(ctx, userId))) {
            return null;
        }

        const existing = await claimRow(ctx, RETIRED_VECTORS_SCOPE, userId);

        if (existing?.result === DONE) {
            return null;
        }

        const place = parsePlace(existing?.result);

        // repo-rule-disable-next-line date-now-in-transaction -- the lease is written with the wall clock by the walk's steps, so it is read against it
        if (place.leaseUntil !== undefined && place.leaseUntil > Date.now()) {
            return null;
        }

        const claimedAt = existing?.claimedAt ?? (await claimFence(ctx, RETIRED_VECTORS_SCOPE, userId, { ttlMs: RETIRED_VECTORS_CLAIM_TTL_MS, userId }));

        if (claimedAt !== null) {
            await continueWalk(ctx, userId, claimedAt, place.cursor);
        }

        return null;
    });

/** One page of the walk: the vector of every retired row on it goes, then the next step is scheduled, or the walk is done. */
export const stepRetiredMemoryVectors = internalMutation
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const userId = currentUserShard();

        if (userId === undefined) {
            return null;
        }

        const claim = await claimRow(ctx, RETIRED_VECTORS_SCOPE, userId);

        // Only the step the saved place names: a late or repeated delivery of an earlier one stops here.
        if (claim === null || claim.result === DONE || parsePlace(claim.result).cursor !== args.cursor) {
            return null;
        }

        if (await isAccountDeletionUnderway(ctx, userId)) {
            return null;
        }

        const page = await ctx.db
            .query("memories")
            .withIndex("by_userId_type", (q) => q.eq("userId", userId))
            .paginate({ cursor: args.cursor ?? null, numItems: RETIRED_VECTORS_PAGE });
        let swept = 0;

        for (const row of page.page) {
            if (!row.supersededBy || !row.embeddingId) {
                continue;
            }

            await dropMemoryVector(ctx, row, userId);
            swept += 1;
        }

        // A page with no cursor to go on ends the walk: starting over would loop.
        const next = page.isDone ? null : page.continueCursor;

        ctx.log.event("memory.retired_vectors_swept", { done: next === null, read: page.page.length, swept });

        await (next === null ? recordClaimResult(ctx, RETIRED_VECTORS_SCOPE, userId, claim.claimedAt, DONE) : continueWalk(ctx, userId, claim.claimedAt, next));

        return null;
    });
