/**
 * What waited for a pause of a bot or of everything, started again when it ends (`pause-scope.ts`, `bots/functions.ts#deleteBot`).
 * Released in pages: the first ones in the transaction that lifts the pause, the rest by a queued job, so nothing past a page
 * is lost and a resume never fails on the transaction's budget. Every step asks again whether something still holds the item,
 * so a repeat, or a pause made meanwhile, changes nothing.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { releaseHeldEvalRuns } from "../evals/internal";
import { enqueueJob } from "../lib/job-queue";
import { patchRow } from "../lib/patch";
import { noteShardDue } from "../lib/shard-housekeeping";
import { releaseQueuedRun } from "../sub-agents/functions";
import { releaseHeldTasks } from "../tasks/internal";
import { releaseHeldTriggerRun } from "../triggers/held-runs";
import { releaseHeldSteps } from "../workflow/engine";
import { pauseScopeOfThread } from "./lib/pause-scope";
import { resumePausedRuns } from "./streaming/persistent/library";

/** Rows one step reads. */
const RELEASE_PAGE = 25;

/** Held trigger runs one step reads: each carries a delivery. */
const HELD_PAGE = 4;

/** A release still unfinished this long after it was queued lost its job: the shard's sweep starts it again. */
export const RELEASE_STALLED_MS = 10 * 60 * 1000;

/** Pages released in the unpause's own transaction, or in one job. */
const PAGES_PER_TRANSACTION = 8;

const STAGES = ["replies", "runs", "triggers", "goals", "tasks", "evals", "workflows"] as const;

type Stage = (typeof STAGES)[number];

interface Position {
    cursor: string | null;
    stage: Stage;
    /** Trigger runs started so far: they are spread out, so a resume does not start them all at once. */
    started: number;
}

const nextStage = (stage: Stage): Stage | undefined => STAGES[STAGES.indexOf(stage) + 1];

/** One page of one stage; the cursor to go on from, or `null` when the stage is done. */
const releasePage = async (ctx: MutationCtx, userId: string, at: Position): Promise<{ cursor: string | null; started: number }> => {
    const { cursor, stage } = at;
    let { started } = at;

    if (stage === "replies") {
        const page = await ctx.db.persistentStreams.findMany({
            ...(cursor !== null && { cursor }),
            limit: RELEASE_PAGE,
            where: { status: { in: ["pending", "streaming"] } },
        });

        for (const stream of page.page) {
            if (stream.pauseScoped !== true || (await pauseScopeOfThread(ctx, stream.threadId, stream.userId)) !== undefined) {
                continue;
            }

            await patchRow(ctx.db, "persistentStreams", stream, { pauseRequestedAt: undefined, pauseScoped: undefined });

            if (stream.pauseHeld === true) {
                await resumePausedRuns(ctx, { resumedBy: stream.userId, streamId: stream._id, threadId: stream.threadId });
            }
        }

        return { cursor: page.isDone ? null : (page.continueCursor ?? null), started };
    }

    if (stage === "runs") {
        const page = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_user_and_status", (q) => q.eq("userId", userId).eq("status", "queued"))
            .paginate({ cursor, numItems: RELEASE_PAGE });

        for (const run of page.page) {
            await releaseQueuedRun(ctx, run);
        }

        return { cursor: page.isDone ? null : page.continueCursor, started };
    }

    if (stage === "triggers") {
        const page = await ctx.db
            .query("heldTriggerRuns")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .paginate({ cursor, numItems: HELD_PAGE });

        for (const held of page.page) {
            if (await releaseHeldTriggerRun(ctx, held, started)) {
                started += 1;
            }
        }

        return { cursor: page.isDone ? null : page.continueCursor, started };
    }

    if (stage === "goals") {
        const page = await ctx.db
            .query("threadGoals")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .paginate({ cursor, numItems: RELEASE_PAGE });

        for (const goal of page.page) {
            if (goal.status !== "active" || goal.reviewHeld === undefined || (await pauseScopeOfThread(ctx, goal.threadId)) !== undefined) {
                continue;
            }

            await enqueueJob(internal.chat.goals.execute.reviewGoalRound, { goalId: goal._id, round: goal.reviewHeld });
            await patchRow(ctx.db, "threadGoals", goal, { reviewHeld: undefined });
        }

        return { cursor: page.isDone ? null : page.continueCursor, started };
    }

    // Each is bounded by its own per-person cap.
    const release = { evals: releaseHeldEvalRuns, tasks: releaseHeldTasks, workflows: releaseHeldSteps }[stage];

    await release(ctx, userId);

    return { cursor: null, started };
};

const releaseFrom = async (ctx: MutationCtx, userId: string, from: Position): Promise<void> => {
    let at: Position | undefined = from;

    for (let pages = 0; at !== undefined && pages < PAGES_PER_TRANSACTION; pages += 1) {
        const done: { cursor: string | null; started: number } = await releasePage(ctx, userId, at);
        const stage: Stage | undefined = done.cursor === null ? nextStage(at.stage) : at.stage;

        at = stage === undefined ? undefined : { ...done, stage };
    }

    // Marked while a job owes the rest, so a job that exhausted its retries is found again (`sweepPausedReleases`).
    await markReleasePending(ctx, userId, at === undefined ? undefined : ctx.now);

    if (at !== undefined) {
        await enqueueJob(internal.chat.pause_release.continueRelease, { ...at, userId });
        await noteShardDue(ctx, ctx.now + RELEASE_STALLED_MS, userId);
    }
};

const markReleasePending = async (ctx: MutationCtx, userId: string, at: number | undefined): Promise<void> => {
    const preferences = await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first();

    if (preferences === null) {
        if (at !== undefined) {
            await ctx.db.insert("aiUserPreferences", { releasePendingAt: at, userId });
        }
    } else if (at !== undefined || preferences.releasePendingAt !== undefined) {
        await patchRow(ctx.db, "aiUserPreferences", preferences, { releasePendingAt: at });
    }
};

/** Stalled releases one sweep pass starts again. */
const SWEPT_RELEASES = 5;

/**
 * Housekeeping sweep (`shardSweeps()`): a release whose queued job never finished starts again from the first stage. Every
 * step is safe to repeat.
 */
export const sweepPausedReleases = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const stalled = await ctx.db.aiUserPreferences.findMany({
            limit: SWEPT_RELEASES,
            where: { releasePendingAt: { lte: ctx.now - RELEASE_STALLED_MS } },
        });

        for (const preferences of stalled.page) {
            await releasePausedWork(ctx, preferences.userId);
        }

        return null;
    });

/** Starts what no remaining pause holds, in the caller's transaction as far as one holds it. */
export const releasePausedWork = async (ctx: MutationCtx, userId: string): Promise<void> => {
    await releaseFrom(ctx, userId, { cursor: null, stage: "replies", started: 0 });
};

export const continueRelease = internalMutation
    .input({
        cursor: v.union(v.string(), v.null()),
        stage: v.union(
            v.literal("replies"),
            v.literal("runs"),
            v.literal("triggers"),
            v.literal("goals"),
            v.literal("tasks"),
            v.literal("evals"),
            v.literal("workflows"),
        ),
        started: v.number(),
        userId: v.string(),
    })
    .output(v.null())
    .mutation(async ({ args: { cursor, stage, started, userId }, ctx }) => {
        await releaseFrom(ctx, userId, { cursor, stage, started });

        return null;
    });

/**
 * Remembers when a pause last ended: a queued sub-agent run not yet released keeps its window from then
 * (`sub-agents/functions.ts#reapSubAgentRun`).
 */
export const notePauseEnded = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const preferences = await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first();

    await (preferences === null
        ? ctx.db.insert("aiUserPreferences", { pauseEndedAt: ctx.now, userId })
        : patchRow(ctx.db, "aiUserPreferences", preferences, { pauseEndedAt: ctx.now }));
};
