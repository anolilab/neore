/**
 * Builds `groupChatSkills` for the group chats an owner had before the index existed, then marks the owner's index complete
 * (`groupChatSkillIndex.completedAt`), which is what lets readers use it instead of their bounded scan.
 *
 * Run by the shard housekeeping sweep ({@link sweepGroupSkillIndex}), so it reaches every shard active in the last 30 days;
 * an update or uninstall of a shard idle longer walks a few pages itself ({@link advanceOwnerIndex}). It is not a `defineMigration`:
 * a migration rewrites rows of its own table and cannot fill another one.
 *
 * One page of threads per step, read through `by_userId`, whose key no thread edit changes (a thread archived or moved
 * mid-walk keeps its place, so none is skipped). A step names the cursor it was scheduled for and does nothing if the row has
 * moved on, so two chains (a sweep while one is running) cannot both advance. Each thread is reconciled, not appended, so a
 * thread the triggers already indexed, or edited mid-walk, comes out right.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import { internalMutation } from "../../_generated/server";
import { isAccountDeletionUnderway } from "../../gdpr/deletion-guard";
import { requireOwnerShard } from "../../plugins/owner-shard";
import { currentUserShard } from "../../lib/shard-context";
import { mutationStore, reconcileThreadIndex } from "./skill-index";

/** Threads one step indexes. Whole thread documents are read (the query has no field selection), and one mutation runs up to {@link INLINE_STEPS} steps, so the page is small. */
export const THREADS_PER_STEP = 25;

/** Indexes one page. Returns the cursor for the next step, or `undefined` when the walk is over or this step was stale. */
const walk = async (ctx: MutationCtx, userId: string, cursor: string | null): Promise<string | undefined> => {
    const state = await ctx.db.groupChatSkillIndex.findFirst({ where: { userId } });

    if (state?.completedAt !== undefined || (state?.cursor ?? null) !== cursor) {
        return undefined;
    }

    const pageAt = (at: string | null) =>
        ctx.db
            .query("threads")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .paginate({ cursor: at, numItems: THREADS_PER_STEP });
    // A cursor the server no longer reads (`INVALID_CURSOR`, minted by an older build) restarts the walk; the patch below replaces it.
    const { continueCursor, isDone, page } = await pageAt(cursor).catch((error: unknown) => {
        if (cursor === null || !(error instanceof LunoraError) || error.code !== "INVALID_CURSOR") {
            throw error;
        }

        return pageAt(null);
    });
    const store = mutationStore(ctx);

    for (const thread of page) {
        await reconcileThreadIndex(store, thread._id as string, thread);
    }

    const next = isDone ? { completedAt: ctx.now, cursor: "" } : { cursor: continueCursor };

    if (state) {
        await ctx.db.patch("groupChatSkillIndex", state._id, next);
    } else {
        await ctx.db.insert("groupChatSkillIndex", { userId, ...next });
    }

    return isDone ? undefined : (continueCursor ?? undefined);
};

const scheduleStep = async (ctx: MutationCtx, cursor: string): Promise<void> => {
    await ctx.scheduler.runAfter(0, internal.chat.group.skill_index_backfill.runGroupSkillIndexStep, { cursor });
};

const step = async (ctx: MutationCtx, userId: string, cursor: string | null): Promise<void> => {
    const next = await walk(ctx, userId, cursor);

    if (next !== undefined) {
        await scheduleStep(ctx, next);
    }
};

/** Steps {@link advanceOwnerIndex} runs inline. */
const INLINE_STEPS = 4;

/**
 * Walks up to {@link INLINE_STEPS} pages for an owner whose index is not complete, on the owner's shard, so a returning owner does
 * not wait for the housekeeping sweep. The inline steps schedule nothing; one step is scheduled after the last, if the walk is not
 * done. A no-op for a complete index and while the account is being erased.
 */
export const advanceOwnerIndex = async (ctx: MutationCtx, userId: string): Promise<void> => {
    if (await isAccountDeletionUnderway(ctx, userId)) {
        return;
    }

    const state = await ctx.db.groupChatSkillIndex.findFirst({ where: { userId } });

    if (state?.completedAt !== undefined) {
        return;
    }

    let cursor: string | null = state?.cursor ?? null;

    for (let i = 0; i < INLINE_STEPS; i += 1) {
        const next = await walk(ctx, userId, cursor);

        if (next === undefined) {
            return;
        }

        cursor = next;
    }

    await scheduleStep(ctx, cursor as string);
};

/**
 * {@link advanceOwnerIndex} in a mutation of its own. The plugin update and uninstall actions call it before the mutation that takes
 * the install's lease: a failed scheduler hand-off after the walk then fails here, with no lease held.
 */
export const advanceIndex = internalMutation
    .input({ userId: v.string().max(128) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        // The rows belong on the owner's shard, where account erasure cleans them; a request that reached another shard writes none.
        requireOwnerShard(args.userId, "index walk");
        await advanceOwnerIndex(ctx, args.userId);

        return null;
    });

/**
 * Housekeeping sweep (`shardSweeps()`): starts the walk for an owner whose index is not complete, or restarts one whose chain died
 * (a step scheduled and lost). Stands down while the account is being deleted: a row written behind the erasure would stay.
 */
export const sweepGroupSkillIndex = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const userId = currentUserShard();

        if (userId === undefined || (await isAccountDeletionUnderway(ctx, userId))) {
            return null;
        }

        const state = await ctx.db.groupChatSkillIndex.findFirst({ where: { userId } });

        if (state?.completedAt === undefined) {
            await step(ctx, userId, state?.cursor ?? null);
        }

        return null;
    });

/** One step of the walk, scheduled by the one before it. */
export const runGroupSkillIndexStep = internalMutation
    .input({ cursor: v.union(v.string(), v.null()) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const userId = currentUserShard();

        if (userId !== undefined && !(await isAccountDeletionUnderway(ctx, userId))) {
            await step(ctx, userId, args.cursor);
        }

        return null;
    });
