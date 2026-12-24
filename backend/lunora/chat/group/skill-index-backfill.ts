/**
 * Builds `groupChatSkills` for the group chats an owner had before the index existed, then marks the owner's index complete
 * (`groupChatSkillIndex.completedAt`), which is what lets readers use it instead of their bounded scan.
 *
 * Run by the shard housekeeping sweep ({@link sweepGroupSkillIndex}), so it reaches every shard active in the last 30 days;
 * an update or uninstall of a shard idle longer walks a few pages itself ({@link advanceIndex}). It is not a `defineMigration`:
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
import { withoutUndefined } from "../../lib/patch";
import { currentUserShard } from "../../lib/shard-context";
import { mutationStore, reconcileThreadIndex } from "./skill-index";

/** Threads one step indexes. Whole thread documents are read (the query has no field selection) and a custom system prompt can be 2 MB, so a page of 10 stays inside the shard's 32 MiB read limit. */
export const THREADS_PER_STEP = 10;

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
        await ctx.db.patch("groupChatSkillIndex", state._id, withoutUndefined(next));
    } else {
        await ctx.db.insert("groupChatSkillIndex", { userId, ...next });
    }

    return isDone ? undefined : (continueCursor ?? undefined);
};

/** The job carries the owner: with shard routing off it lands on the root shard, whose name says nobody. */
const scheduleStep = async (ctx: MutationCtx, userId: string, cursor: string): Promise<void> => {
    await ctx.scheduler.runAfter(0, internal.chat.group.skill_index_backfill.runGroupSkillIndexStep, { cursor, userId });
};

const step = async (ctx: MutationCtx, userId: string, cursor: string | null): Promise<void> => {
    const next = await walk(ctx, userId, cursor);

    if (next !== undefined) {
        await scheduleStep(ctx, userId, next);
    }
};

/** Calls the plugin update and uninstall actions make to {@link advanceIndex}, one step each. */
export const INDEX_STEPS_PER_ACTION = 4;

/**
 * Walks one page for an owner whose index is not complete, on the owner's shard, so a returning owner does not wait for the
 * housekeeping sweep. Returns `true` when there is nothing left to walk (a complete index, an account being erased, a stale
 * step). With `scheduleRest`, a walk that is not done schedules its next step. One step per mutation keeps the read of a page of
 * large threads inside the shard's per-transaction limit.
 */
export const advanceOwnerIndex = async (ctx: MutationCtx, userId: string, scheduleRest = false): Promise<boolean> => {
    if (await isAccountDeletionUnderway(ctx, userId)) {
        return true;
    }

    const state = await ctx.db.groupChatSkillIndex.findFirst({ where: { userId } });

    if (state?.completedAt !== undefined) {
        return true;
    }

    const next = await walk(ctx, userId, state?.cursor ?? null);

    if (next === undefined) {
        return true;
    }

    if (scheduleRest) {
        await scheduleStep(ctx, userId, next);
    }

    return false;
};

/**
 * {@link advanceOwnerIndex} in a mutation of its own, returning whether the walk is over. The plugin update and uninstall actions
 * call it up to {@link INDEX_STEPS_PER_ACTION} times before the mutation that takes the install's lease (the last call schedules
 * the rest): a failed scheduler hand-off then fails here, with no lease held.
 */
export const advanceIndex = internalMutation
    .input({ scheduleRest: v.optional(v.boolean()), userId: v.string().max(128) })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        // The rows belong on the owner's shard, where account erasure cleans them; a request that reached another shard writes none.
        requireOwnerShard(args.userId, "index walk");

        return await advanceOwnerIndex(ctx, args.userId, args.scheduleRest);
    });

/** Runs `advance` (one {@link advanceIndex} call; its argument says whether this is the last) until the walk is over or the step budget is spent. */
export const walkIndexSteps = async (advance: (scheduleRest: boolean) => Promise<boolean>): Promise<void> => {
    for (let i = 1; i <= INDEX_STEPS_PER_ACTION; i += 1) {
        if (await advance(i === INDEX_STEPS_PER_ACTION)) {
            return;
        }
    }
};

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

/**
 * The owner a scheduled step walks for: the one it names, when this is that owner's shard (with shard routing off, every owner runs
 * on `__root__`), or else the shard's own user. A step that names an owner this shard does not serve stands down.
 */
const stepOwner = (userId: string | undefined): string | undefined => {
    if (userId === undefined) {
        return currentUserShard();
    }

    try {
        requireOwnerShard(userId, "index walk");
    } catch {
        return undefined;
    }

    return userId;
};

/** One step of the walk, scheduled by the one before it. `userId` is unset on a step an older build scheduled. */
export const runGroupSkillIndexStep = internalMutation
    .input({ cursor: v.union(v.string(), v.null()), userId: v.optional(v.string().max(128)) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const userId = stepOwner(args.userId);

        if (userId !== undefined && !(await isAccountDeletionUnderway(ctx, userId))) {
            await step(ctx, userId, args.cursor);
        }

        return null;
    });
