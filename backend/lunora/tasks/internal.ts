/**
 * The task runner's state machine, server-side only.
 *
 * ## Orchestration
 *
 * On the scheduler, not `@lunora/workflow`: a cycle is at most 1 + N agent
 * rounds, each already a single action, and every hand-off is a mutation that
 * checks and advances state in one transaction. What a workflow would add —
 * resuming after a crash — the sweeper in {@link checkDueTasks} covers by
 * failing a round that stopped reporting, which a human can then retry.
 *
 * ## Idempotency
 *
 * Queuing a task mints a random `activeCycle` token. {@link claimRound} only
 * claims a round of the CURRENT cycle that has no `taskRuns` row yet, and
 * {@link completeRound} only finishes a run still `running` whose cycle is still
 * the task's. So a retried action, a duplicate schedule or a round finishing
 * after the user cancelled all resolve to a no-op rather than a second run or a
 * clobbered status. Cancelling is just clearing the token.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { enqueueJob } from "../lib/job-queue";
import { notify, notifyQuietly } from "../notifications/notify";
import { noteShardDue } from "../lib/shard-housekeeping";
import { patchById, withoutUndefined } from "../lib/patch";
import { zoneAfterSlot } from "../lib/schedule-zone";
import { threadSharedWithOthers } from "../agent/live-grant";
import type { SkillContext } from "../skills/executor";
import { prepareSkillInvocation } from "../skills/executor";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { canReadSkill } from "../skills/access";
import { MAX_LENGTH } from "../lib/validators";
import { isAccountClosed } from "../organization-security/access-rows";
import { vSkillConfig } from "../skills/validators";
import { isLookUnderWay, queueTaskLook, quotingThread, skipPatch } from "./check-state";
import { liveComputerTurn } from "./computer-rounds";
import { admitRound, claimableTask } from "./claim";
import { begunByOf, BY_SCHEDULE, isTaskPaused, loadUserTasks, releaseTask, startTask, statusMap } from "./cycle";
import type { TaskRunNoticeReason, TaskSkipReason, TaskStatus } from "./logic";
import { taskLink } from "./link";
import {
    decideAfterVerdict,
    FINAL_ANSWER_MAX,
    initialRunStatus,
    MAX_RECURRENCES_PER_USER_PER_SWEEP,
    nextRecurrenceAt,
    latestSlotAtOrBefore,
    pickFairRecurrences,
    isPassingFallback,
    isStopped,
    isWatched,
    pickRunThread,
    waitEndsAt,
    recurrenceSkipReason,
    shouldRecurNow,
    firstStuckCheckAt,
    nextStuckCheckAt,
    STUCK_CHECK_STATUSES,
    STUCK_OWNER_RECHECK_MS,
    STUCK_RETRY_MS,
    stuckNoticeDue,
} from "./logic";
import { failedTaskPatch, failTask, finishTask, nextWait, notifyTaskRound, summarise } from "./round-end";
import { afterStart } from "./schedule-pause";
import { workerOf } from "./worker";
import { MAX_UNAVAILABLE_TOOLS_LISTED, vTaskGivenPart, vTaskRunNoticeReason, vTaskRunOrigin, vVerdict } from "./validators";
import { vCodingAgentAssignment } from "../coding-agents/validators";
import { projectRunContext, writableProject } from "../projects/functions";
import { readProjectRuleFiles } from "../projects/rule-file-rows";

/** Rows per sweep, per kind. */
const SWEEP_BATCH = 25;

/** Due recurrences read per sweep, so {@link pickFairRecurrences} can reach past one user's backlog. */
const SWEEP_SCAN = 200;

const UNVERIFIED_MESSAGE = "Automatic verification could not run, so this result needs your review.";

/** A queued round whose action never started. */
const STALE_QUEUED_MS = 15 * 60_000;

/** A running round that stopped reporting — longer than any 25-step Deep Work run. */
const STALE_RUNNING_MS = 60 * 60_000;

const STALE_AFTER_MS = { queued: STALE_QUEUED_MS, running: STALE_RUNNING_MS } as const;

const STALE_MESSAGE = {
    queued: "The run never started. Try running the task again.",
    running: "The run stopped responding and was abandoned. Try running the task again.",
} as const;

/**
 * Why a task's round counts as dead (`updatedAt` is its last sign of life), or `undefined` when it does not. One whose agent is at work on the person's computer is alive
 * however long: its turn says when it ends, or is given up for silence (`acp/lib/reap.ts`).
 */
const deadRoundMessage = async (ctx: Pick<QueryCtx, "db">, task: Doc<"tasks">, now: number): Promise<string | undefined> => {
    const isSilent = (task.status === "queued" || task.status === "running") && task.updatedAt < now - STALE_AFTER_MS[task.status];

    return isSilent && (await liveComputerTurn(ctx, task)) === undefined ? STALE_MESSAGE[task.status as "queued" | "running"] : undefined;
};

/**
 * A pause ended: queued tasks whose round waited are queued again (`claimRound` ignores a repeat), and blocked tasks whose
 * dependencies finished meanwhile start. Skipped schedule slots stay skipped, but a task that waits after each run and whose wait ended
 * during the pause starts now: it has no later slot of its own.
 */
export const releaseHeldTasks = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const tasks = await loadUserTasks(ctx, userId);
    const statusById = statusMap(tasks);

    for (const task of tasks) {
        if (await isTaskPaused(ctx, task)) {
            continue;
        }

        if ((task.status === "queued" || task.status === "running") && task.activeCycle !== undefined) {
            const runs = await ctx.db
                .query("taskRuns")
                .withIndex("by_cycle_and_round", (q) => q.eq("cycle", task.activeCycle!))
                .take(20);

            if (runs.every((run) => run.status !== "running")) {
                // The wait was not silence: the stale sweep counts from now.
                await patchById(ctx.db, "tasks", task._id, { updatedAt: ctx.now });
                await enqueueJob(internal.tasks.execute.runTaskRound, {
                    cycle: task.activeCycle,
                    // As it was queued: a slot of the schedule that waited is still nobody's own click.
                    origin: runs.length > 0 ? "repair" : (task.cycleOrigin ?? "manual"),
                    round: runs.length,
                    taskId: task._id,
                });
            }
        } else if (task.status === "blocked" && task.dependsOn.length > 0 && task.dependsOn.every((id) => statusById.get(id) === "done")) {
            await releaseTask(ctx, task, begunByOf(task, tasks), ctx.now);
        } else if (
            task.waitAfterRunMinutes !== undefined &&
            task.nextRunAt !== undefined &&
            shouldRecurNow(task.status) &&
            task.lastSkipReason === "paused" &&
            // Newer than the last run's end, so it is this pause's skip and not one left from an earlier one.
            (task.lastSkippedAt ?? 0) > task.updatedAt
        ) {
            await patchById(ctx.db, "tasks", task._id, { nextRunAt: ctx.now });
            await noteShardDue(ctx, ctx.now, task.userId);
        }
    }
};

/** Most tasks read when following a blocked task's dependencies to what it waits on. */
const WAIT_SCAN_MAX = 20;

/**
 * What a blocked task waits on, followed through its dependencies and the blocked tasks between them (at most
 * `WAIT_SCAN_MAX` tasks are read). `owner` when the chain ends in a `needs_review` task or one that failed or was stopped and that nothing
 * starts again; `slot` when it ends in such a task that repeats, which the schedule runs again at that time.
 */
const waitOf = async (ctx: MutationCtx, dependsOn: ReadonlyArray<string>): Promise<{ owner: boolean; slot?: number }> => {
    const seen = new Set<string>();
    const queue = [...dependsOn];
    let owner = false;
    let slot: number | undefined;

    while (queue.length > 0 && seen.size < WAIT_SCAN_MAX) {
        const id = queue.shift() as string;

        if (seen.has(id)) {
            continue;
        }

        seen.add(id);

        const dependency = await ctx.db.get("tasks", id as Id<"tasks">);

        if (!dependency) {
            continue;
        }

        // One the owner stopped before anything waited behind it is asked about no more (`isHalted`): then this one is.
        switch (isStopped(dependency) && isWatched(dependency) ? "failed" : dependency.status) {
            case "blocked": {
                queue.push(...dependency.dependsOn);

                break;
            }
            case "failed": {
                if (dependency.recurring && dependency.nextRunAt !== undefined) {
                    slot = Math.max(slot ?? 0, dependency.nextRunAt);
                } else {
                    owner = true;
                }

                break;
            }
            case "needs_review": {
                owner = true;

                break;
            }
            default: {
                break;
            }
        }
    }

    // A queued ID already read adds nothing: the chain is unresolved only while an unread ID is left, past the limit.
    return { owner: owner || queue.some((id) => !seen.has(id)), slot };
};

/**
 * Whether the sweep has something to ask about a task it watches. One that was stopped has when nobody answered it. One the owner stopped themselves is their own decision,
 * unless something waits behind it, which nothing would tell of otherwise.
 */
const isHalted = async (ctx: MutationCtx, task: Doc<"tasks">): Promise<boolean> => {
    if (task.status !== "todo") {
        return true;
    }

    if (!isStopped(task)) {
        return false;
    }

    if (task.lastError !== undefined) {
        return true;
    }

    const owned = await loadUserTasks(ctx, task.userId);

    return owned.some(({ dependsOn, status }) => status === "blocked" && dependsOn.includes(task._id));
};

/**
 * Asks the owner, once per level and stuck episode, about a blocked, failed or stopped task that has made no progress for 2 or
 * 7 days (`STUCK_NOTICE_DAYS`). Only tasks whose `stuckCheckAt` has come due are read, so a task whose notices are
 * out costs nothing until its episode changes. A blocked task waiting, through its dependencies, on the owner's review
 * or on a failed task is looked at again daily, so the owner is asked once about the task that needs them, not about
 * every task behind it. Writes the notice state without touching `updatedAt`, so the notice is not progress.
 */
const escalateStuckTasks = async (ctx: MutationCtx, now: number): Promise<void> => {
    for (const status of STUCK_CHECK_STATUSES) {
        // `gt(0)` leaves out a row with no check armed: an unset `stuckCheckAt` sorts first, and would fill the batch.
        const due = await ctx.db
            .query("tasks")
            .withIndex("by_status_and_stuckCheckAt", (q) => q.eq("status", status).gt("stuckCheckAt", 0).lte("stuckCheckAt", now))
            .take(SWEEP_BATCH);

        for (const task of due) {
            // Its owner paused the schedule, or was told when its runs did: there is nothing newer to say. Nor is there of a task that is only not started.
            if ((task.status !== "blocked" && task.schedulePaused !== undefined) || !(await isHalted(ctx, task))) {
                await patchById(ctx.db, "tasks", task._id, { stuckCheckAt: undefined });

                continue;
            }

            // A failed or stopped recurring task runs again at its next slot, so the owner has nothing to decide yet: look after that slot.
            if (task.status !== "blocked" && task.recurring && task.nextRunAt !== undefined) {
                await recheckStuckTask(ctx, task, Math.max(task.nextRunAt, now) + STUCK_OWNER_RECHECK_MS);

                continue;
            }

            if (task.status === "blocked") {
                const wait = await waitOf(ctx, task.dependsOn);

                if (wait.owner) {
                    await recheckStuckTask(ctx, task, now + STUCK_OWNER_RECHECK_MS);

                    continue;
                }

                if (wait.slot !== undefined) {
                    await recheckStuckTask(ctx, task, Math.max(wait.slot, now) + STUCK_OWNER_RECHECK_MS);

                    continue;
                }
            }

            const days = stuckNoticeDue(task, now);

            if (days !== undefined) {
                // The notice is written before its level is recorded, so a write that fails is sent again, not lost.
                try {
                    // The subject only: the notice names the task and carries no instructions, errors or results, so the
                    // lock screen shows nothing more than the title (`notifications/AGENTS.md`).
                    await notify(ctx, {
                        dedupeKey: `task-stuck:${task._id}:${task.updatedAt}:${days}`,
                        link: taskLink(task._id),
                        title: task.title,
                        type: "task_stuck",
                        userId: task.userId,
                    });
                } catch (error) {
                    ctx.log.event("tasks.stuck_notice_failed", {
                        days,
                        error: error instanceof Error ? error.name : "unknown",
                        reason: error instanceof Error ? error.message : "unknown",
                        taskId: task._id,
                    });
                    await recheckStuckTask(ctx, task, now + STUCK_RETRY_MS);

                    continue;
                }
            }

            const next = nextStuckCheckAt(task, days, now);

            await patchById(ctx.db, "tasks", task._id, {
                stuckCheckAt: next,
                ...(days !== undefined && { stuckNotice: { days, since: task.updatedAt } }),
            });

            if (next !== undefined) {
                await noteShardDue(ctx, next, task.userId);
            }
        }
    }
};

/** Sets when the sweep next looks at a stuck task, and arms its shard for that moment. */
const recheckStuckTask = async (ctx: MutationCtx, task: Doc<"tasks">, at: number): Promise<void> => {
    await patchById(ctx.db, "tasks", task._id, { stuckCheckAt: at });
    await noteShardDue(ctx, at, task.userId);
};

// ─── Runner hand-offs ────────────────────────────────────────────────────────

const vClaim = v.union(
    v.null(),
    /** A coding agent on the person's computer works the round: `computer-start.ts#startComputerRound` claims it and sends it there. */
    v.object({ onComputer: v.literal(true) }),
    v.object({
        /** Who made the task (`tasks.byKey`): the run's prompt says so. */
        byKey: v.optional(v.boolean()),
        codingAgent: v.optional(vCodingAgentAssignment),
        /** Writes the divider that marks the run's start; the first round of a fresh-context run only. */
        contextDivider: v.optional(v.boolean()),
        /** The thread this round appends to; unset starts a new thread (`pickRunThread`). */
        continueThreadId: v.optional(v.string()),
        /** No earlier turns sent to the model. */
        freshContext: v.optional(v.boolean()),
        /** A coding agent on a computer set the task up (`tasks.fromComputer`): the run is told nothing of the person's. */
        fromComputer: v.optional(v.boolean()),
        /** What the check of this work's slot saw ("check first", `tasks/precheck.ts`); every round of it is told. */
        given: v.optional(v.object({ parts: v.array(vTaskGivenPart), unreadable: v.boolean() })),
        goal: v.optional(v.object({ description: v.optional(v.string()), successCriteria: v.optional(v.string()), title: v.string() })),
        instructions: v.string(),
        /** The kept thread was only briefly out of reach (locked, busy): the task keeps it for its next run. */
        keepLastThread: v.optional(v.boolean()),
        model: v.optional(v.string()),
        organizationId: v.optional(v.string()),
        projectId: v.optional(v.id("projects")),
        reasoningEffort: v.optional(v.number()),
        repair: v.optional(v.object({ previousAnswer: v.optional(v.string()), reasons: v.array(v.string()), repairInstructions: v.optional(v.string()) })),
        reviewNote: v.optional(v.string()),
        runId: v.id("taskRuns"),
        skillId: v.optional(v.id("skills")),
        successCriteria: v.optional(v.string()),
        title: v.string(),
        /**
         * The project the task is configured for, whether or not the owner may still file into it (`projectId` is that, and is unset when
         * they may not): the owner's own choice of servers for it narrows the run's tools either way (`chat/lib/project-tool-choice.ts`).
         */
        toolProjectId: v.optional(v.id("projects")),
        userId: v.string(),
    }),
);

/**
 * Claims one round: inserts its `taskRuns` row and marks the task running.
 * `null` means "not yours to run" — stale cycle, wrong status, or already claimed
 * — or that the round was refused before it cost anything:
 *
 * - the account is being deleted: the cycle is dropped silently, since the
 *   deletion workflow is about to remove the task, and a run now would write a
 *   thread behind the step that erased the user's threads;
 * - the account is suspended: the task goes back to rest with the reason, which
 *   is no failure of its own; one that does not repeat leaves a notice for the owner's return;
 * - the account is anonymous, the task's model is no longer allowed, or a daily
 *   limit is spent: the task fails with the reason;
 * - the task belongs to an organization its owner has left: it fails and its schedule
 *   pauses; or it is a coding-agent task under a cap below `auto`: it fails.
 *
 * How a failure here is recorded, told and counted: `claim.ts`.
 *
 * The daily limits are charged here, in the claim's transaction, so a retried
 * or duplicate action cannot charge twice and a refused round charges nothing.
 */
export const claimRound = internalMutation
    .input({ cycle: v.string(), origin: vTaskRunOrigin, round: v.number(), taskId: v.id("tasks") })
    .output(vClaim)
    .mutation(async ({ args: { cycle, origin, round, taskId }, ctx }) => {
        const task = await claimableTask(ctx, { cycle, round, taskId });

        if (task === null) {
            return null;
        }

        // Judged, charged and sent in one transaction of its own, or room that is there now would be gone by the time it is used.
        if (workerOf(task) === "computer") {
            return { onComputer: true as const };
        }

        if (!(await admitRound(ctx, task, { cycle, origin, round }))) {
            return null;
        }

        let repair: { previousAnswer?: string; reasons: string[]; repairInstructions?: string } | undefined;
        const previous =
            round > 0
                ? await ctx.db
                      .query("taskRuns")
                      .withIndex("by_cycle_and_round", (q) => q.eq("cycle", cycle).eq("round", round - 1))
                      .first()
                : null;

        if (previous?.verdict && !previous.verdict.pass) {
            repair = { reasons: previous.verdict.reasons, repairInstructions: previous.verdict.repairInstructions };
        }

        const { now } = ctx;
        const runId = await ctx.db.insert("taskRuns", {
            cycle,
            origin: round > 0 ? "repair" : origin,
            round,
            ...(task.scope && { scope: task.scope }),
            startedAt: now,
            status: "running",
            taskId,
            userId: task.userId,
        });

        await patchById(ctx.db, "tasks", task._id, {
            attemptCount: task.attemptCount + 1,
            runStreak: afterStart(task.runStreak),
            status: "running",
            updatedAt: now,
        });

        const goal = task.goalId ? await ctx.db.get("goals", task.goalId) : null;
        const { destination, notice, project } = await resolveRunPlace(ctx, task, round);

        // The attempt being repaired travels with the claim; the runner drops it only when the round really continues
        // a thread whose history holds it (it may still fall back to a new thread right before it writes).
        if (repair && previous?.finalAnswer) {
            repair.previousAnswer = previous.finalAnswer;
        }

        const projectId = project?._id;
        // Said before the round writes there: one that is cancelled or dies leaves its text in the chat as well.
        const quotingChat = quotingThread(task, { lastRunThreadId: task.lastRunThreadId, ranIn: destination.threadId });

        if (quotingChat !== task.precheckThreadId) {
            await patchById(ctx.db, "tasks", task._id, { precheckThreadId: quotingChat });
        }

        // Only the first round of a cycle says where the run went: a repair round continues the thread round 0
        // ended in (`lastRunThreadId`), so clearing here would erase why round 0 fell back.
        if (round === 0 && (notice || task.lastRunNotice)) {
            await patchById(ctx.db, "tasks", task._id, { lastRunNotice: notice && { at: now, reason: notice } });
        }

        return {
            ...(task.codingAgent && { codingAgent: task.codingAgent }),
            ...(destination.threadId && { continueThreadId: destination.threadId }),
            ...(destination.divider && { contextDivider: true }),
            ...(destination.freshContext && { freshContext: true }),
            ...(task.precheckGiven && { given: { parts: task.precheckGiven.parts, unreadable: task.precheckGiven.unreadable } }),
            // A passing fallback this round, or a repair round continuing its cycle's fallback thread (not the task's
            // kept one): either way the task keeps its thread when the round completes.
            ...((isPassingFallback(destination.fallback) || (destination.threadId !== undefined && destination.threadId !== task.lastRunThreadId)) && {
                keepLastThread: true,
            }),
            goal:
                goal && goal.userId === task.userId
                    ? { description: goal.description ?? undefined, successCriteria: goal.successCriteria ?? undefined, title: goal.title }
                    : undefined,
            ...(task.byKey !== undefined && { byKey: task.byKey }),
            ...(task.fromComputer && { fromComputer: true }),
            instructions: task.instructions,
            model: task.model ?? undefined,
            organizationId: task.organizationId ?? undefined,
            projectId,
            reasoningEffort: task.reasoningEffort ?? undefined,
            repair,
            reviewNote: task.reviewNote ?? undefined,
            runId: runId as Id<"taskRuns">,
            skillId: task.skillId ?? undefined,
            successCriteria: task.successCriteria ?? undefined,
            title: task.title,
            toolProjectId: task.projectId ?? undefined,
            userId: task.userId,
        };
    });

/**
 * Where a round of `task` runs: the project it may file into and the thread it continues, re-read now. Run at
 * the claim, and again by the runner right before it writes (`runThreadProblem`), since a thread can be
 * moved, locked or start a chat reply in between. Write access, not read access, decides the project
 * (`writableProject`): a run never files into a project the owner could not move a thread into.
 */
export const resolveRunPlace = async (ctx: QueryCtx, task: Doc<"tasks">, round: number) => {
    const project = task.projectId ? await writableProject(ctx, task.projectId, task.userId) : null;
    const cycle = task.activeCycle;
    // A repair round continues the thread its cycle's previous round ran in, where the attempt it repairs is: after a
    // passing fallback that is not the task's kept thread (`lastRunThreadId`).
    const previous =
        round > 0 && cycle
            ? await ctx.db
                  .query("taskRuns")
                  .withIndex("by_cycle_and_round", (q) => q.eq("cycle", cycle).eq("round", round - 1))
                  .first()
            : null;
    const keptThreadId = previous?.threadId ?? task.lastRunThreadId;
    const lastThread =
        task.recurring && task.runDestination && task.runDestination !== "new_thread" && keptThreadId
            ? await ctx.db.get("threads", keptThreadId as Id<"threads">)
            : null;
    const liveReply = lastThread
        ? await ctx.db.persistentStreams.findFirst({ where: { status: { in: ["pending", "streaming"] }, threadId: lastThread._id as string } })
        : null;
    // A run that quotes a watched chat's reply keeps it to its owner: a kept thread other people can open counts as shared, as a public one does.
    const quotesChat = task.precheckGiven?.parts.some((part) => part.threadId !== undefined) === true;
    const isShared =
        lastThread?.isPublic === true || (quotesChat && lastThread !== null && (await threadSharedWithOthers(ctx, lastThread, task.userId, ctx.now)));
    const destination = pickRunThread({
        destination: task.runDestination,
        lastRunThreadId: keptThreadId,
        projectId: project?._id,
        recurring: task.recurring,
        round,
        thread: lastThread && { ...lastThread, busy: liveReply !== null, isPublic: isShared },
        userId: task.userId,
    });
    // A project the owner can no longer file into is the first reason: the thread in it is then unusable too.
    const notice: TaskRunNoticeReason | undefined = task.projectId && !project ? "project_unwritable" : destination.fallback;

    return { destination, notice, project };
};

/**
 * The project a run may still file into, and its own instructions, re-read right before the run uses them: the
 * owner may have lost write access since the claim (left the organization). `null` when there is none.
 */
export const runProjectFor = internalQuery
    .input({ taskId: v.id("tasks") })
    .output(
        v.union(
            v.null(),
            v.object({
                context: v.optional(v.string()),
                // The text a run that lists no `auto` file takes instead, when the list's cost cut it (`projectRunContext`).
                contextWithoutInstructions: v.optional(v.string()),
                // The project's `auto` rule files, from the same read: listed, and read with `instruction_read`.
                instructions: v.optional(v.array(v.object({ content: v.string(), description: v.string(), id: v.string(), title: v.string() }))),
                projectId: v.id("projects"),
                // The task is limited to files it names. The project's team notes are none of them, so the run gets no notes.
                withoutTeamNotes: v.optional(v.literal(true)),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const task = await ctx.db.get("tasks", args.taskId);
        const project = task?.projectId ? await writableProject(ctx, task.projectId, task.userId, { primary: true }) : null;

        if (!project) {
            return null;
        }

        // A task's run attaches no files: its project's `always` rule files, a legacy `context` first, as a chat gets them;
        // read on the primary, as a chat's are (`getProjectContextForRun`).
        const files = await readProjectRuleFiles(ctx, project, { primary: true });
        // A task limited to some files takes only the project files it names (`tasks/scope.ts`).
        const allowed = task?.scope?.files?.ruleFileIds;
        const { instructions, text, textWithoutInstructions } = projectRunContext(
            ctx,
            project._id,
            allowed ? files.filter((file) => allowed.includes(file.id)) : files,
            [],
        );

        return {
            projectId: project._id,
            ...(text && { context: text }),
            ...(instructions.length > 0 && { instructions }),
            ...(textWithoutInstructions !== undefined && { contextWithoutInstructions: textWithoutInstructions }),
            ...(allowed && { withoutTeamNotes: true as const }),
        };
    });

/**
 * The project a task is configured for, whether or not its owner may still file into it: the project whose choice of servers narrows
 * the task's runs, and those of the sub-agents it starts (`chat/lib/project-tool-choice.ts`). `null` = the task names none. Throws for
 * a task that is gone or is not `userId`'s, so the caller gives the run no external server.
 */
export const getTaskToolProject = internalQuery
    .input({ taskId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args, ctx }) => {
        const id = ctx.db.normalizeId("tasks", args.taskId);
        const task = id ? await ctx.db.get("tasks", id as Id<"tasks">) : null;

        if (!task || task.userId !== args.userId) {
            throw new Error("The task of a run could not be read.");
        }

        return task.projectId ? String(task.projectId) : null;
    });

/**
 * Why the runner may no longer write into `threadId` for this round (moved, locked, a reply started since the
 * claim), or `null` when it still may. The reason is the one the task view shows.
 */
export const runThreadProblem = internalQuery
    .input({ cycle: v.string(), round: v.number(), taskId: v.id("tasks"), threadId: v.string() })
    .output(v.union(vTaskRunNoticeReason, v.null()))
    .query(async ({ args, ctx }) => {
        const task = await ctx.db.get("tasks", args.taskId);

        // A cancelled (or replaced) round writes into no kept thread: the thread may already be the newer cycle's.
        if (task?.activeCycle !== args.cycle) {
            return "thread_unavailable";
        }

        const { destination, notice } = await resolveRunPlace(ctx, task, args.round);

        return destination.threadId === args.threadId ? null : (notice ?? "thread_unavailable");
    });

/**
 * Records that a round started a new thread after all, because its thread changed between the claim and the run.
 * Only for the task's current cycle: a cancelled round's late action never overwrites a newer run's notice.
 */
export const recordRunNotice = internalMutation
    .input({ cycle: v.string(), reason: vTaskRunNoticeReason, taskId: v.id("tasks") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const task = await ctx.db.get("tasks", args.taskId);

        if (task?.activeCycle === args.cycle) {
            await ctx.db.patch("tasks", args.taskId, { lastRunNotice: { at: ctx.now, reason: args.reason } });
        }

        return null;
    });

/** Keeps the chat a running round writes into on its row, as soon as it has one, so the chat can name its task while the run is under way. */
export const recordRunThread = internalMutation
    .input({ runId: v.id("taskRuns"), threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("taskRuns", args.runId);

        if (run?.status === "running") {
            await ctx.db.patch("taskRuns", run._id, { threadId: args.threadId });
        }

        return null;
    });

/** Notes on the run which tools it went without. Only a running round: a late action never edits a finished one. */
export const recordUnavailableTools = internalMutation
    .input({ runId: v.id("taskRuns"), tools: v.array(v.string()) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("taskRuns", args.runId);

        if (run?.status === "running") {
            const names = args.tools.slice(0, MAX_UNAVAILABLE_TOOLS_LISTED);

            await ctx.db.patch("taskRuns", run._id, { unavailableTools: { more: args.tools.length - names.length, names } });
        }

        return null;
    });

/** Whether a round is still waiting for its outcome — a redelivered finisher checks this before paying for a verifier call. */
export const isRoundRunning = internalQuery
    .input({ runId: v.id("taskRuns") })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const run = await ctx.db.get("taskRuns", args.runId);

        return run?.status === "running";
    });

/** What the verifier needs of a task, for a round completed after its claim (`finishCodingAgentRound`). */
export const getTaskForVerification = internalQuery
    .input({ taskId: v.id("tasks") })
    .output(
        v.union(
            v.object({
                instructions: v.string(),
                organizationId: v.optional(v.string()),
                successCriteria: v.optional(v.string()),
                title: v.string(),
                userId: v.string(),
            }),
            v.null(),
        ),
    )
    .query(async ({ args, ctx }) => {
        const task = await ctx.db.get("tasks", args.taskId);

        if (!task) {
            return null;
        }

        return {
            instructions: task.instructions,
            ...(task.organizationId && { organizationId: task.organizationId }),
            ...(task.successCriteria !== undefined && { successCriteria: task.successCriteria }),
            title: task.title,
            userId: task.userId,
        };
    });

/**
 * How a claimed round ended:
 *
 * - `error`: the agent run failed, so there is no answer;
 * - `verified`: the verifier judged the answer;
 * - `unverified`: there is an answer but the verifier could not run. No verdict
 *   is invented — the run records why, and a human decides rather than repair
 *   rounds being spent on a verifier that is down.
 */
const vRoundOutcome = v.union(
    // `counts`: how it counts toward the pause of the schedule (`run-error.ts#failureOutcome`); absent when it says nothing about the task.
    v.object({ counts: v.optional(v.union(v.literal("permanent"), v.literal("user-fixable"))), error: v.string(), kind: v.literal("error") }),
    v.object({ finalAnswer: v.string(), kind: v.literal("verified"), verdict: vVerdict }),
    v.object({ finalAnswer: v.string(), kind: v.literal("unverified") }),
);

/**
 * Finishes a claimed round and decides what happens next: done (and unblock
 * dependents), another repair round, a human review, or failed on an error.
 */
export const completeRound = internalMutation
    .input({
        /** The round ran in a fallback thread for a passing reason (`isPassingFallback`): the task keeps its thread. */
        keepLastThread: v.optional(v.boolean()),
        outcome: vRoundOutcome,
        runId: v.id("taskRuns"),
        threadId: v.optional(v.string()),
    })
    .output(v.union(v.null(), v.union(v.literal("done"), v.literal("repair"), v.literal("needs_review"), v.literal("failed"), v.literal("cancelled"))))
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("taskRuns", args.runId);

        // One on the person's computer ends as its turn does (`computer.ts`).
        if (!run || run.status !== "running" || run.computer !== undefined) {
            return null;
        }

        const { outcome } = args;
        const { now } = ctx;
        const finalAnswer = outcome.kind === "error" ? undefined : outcome.finalAnswer.slice(0, FINAL_ANSWER_MAX);
        // What every outcome records on the run row; absent values stay absent.
        const runResult = withoutUndefined({ completedAt: now, finalAnswer, threadId: args.threadId });
        const task = await ctx.db.get("tasks", run.taskId);

        if (!task || task.activeCycle !== run.cycle) {
            await ctx.db.patch("taskRuns", run._id, { ...runResult, status: "cancelled" });

            return "cancelled";
        }

        const lastRunThreadId = args.keepLastThread ? task.lastRunThreadId : (args.threadId ?? task.lastRunThreadId);
        const threadId = args.threadId ?? run.threadId;
        const keptThread = { lastRunThreadId, precheckThreadId: quotingThread(task, { lastRunThreadId, ranIn: args.threadId }) };

        const ended = { run, task, taskPatch: keptThread, threadId };

        if (outcome.kind === "error") {
            const error = outcome.error.slice(0, 2000);

            await ctx.db.patch("taskRuns", run._id, { ...runResult, error, status: "error" });
            await failTask(ctx, ended, { error, leaves: "failed", outcome: outcome.counts ?? "transient" });

            return "failed";
        }

        let next: "done" | "needs_review" | "repair";

        if (outcome.kind === "unverified") {
            // The answer is kept; the run says it is the check that failed.
            await ctx.db.patch("taskRuns", run._id, { ...runResult, error: UNVERIFIED_MESSAGE, status: "error" });
            next = "needs_review";
        } else {
            const verdict = {
                pass: outcome.verdict.pass,
                reasons: outcome.verdict.reasons,
                ...(outcome.verdict.repairInstructions && { repairInstructions: outcome.verdict.repairInstructions }),
            };

            await ctx.db.patch("taskRuns", run._id, { ...runResult, status: verdict.pass ? "passed" : "failed", verdict });
            next = decideAfterVerdict(verdict, run.round, task.maxRepairRounds);
        }

        if (next === "repair") {
            await ctx.db.patch("tasks", task._id, withoutUndefined({ ...keptThread, updatedAt: now }));
            await enqueueJob(internal.tasks.execute.runTaskRound, {
                cycle: run.cycle,
                origin: "repair",
                round: run.round + 1,
                taskId: task._id,
            });

            return "repair";
        }

        if (next === "needs_review") {
            await patchById(ctx.db, "tasks", task._id, {
                ...keptThread,
                ...(await nextWait(ctx, task, now)),
                activeCycle: undefined,
                resultSummary: summarise(finalAnswer),
                runStreak: undefined,
                status: "needs_review",
                updatedAt: now,
            });
            await notifyTaskRound(ctx, task, run, "failure", summarise(finalAnswer), threadId, { waitsForPerson: true });

            return "needs_review";
        }

        await finishTask(ctx, ended, { answer: finalAnswer });

        return "done";
    });

/**
 * Whether a round may still create a thread for `userId`. The runner asks right
 * before `createThread`: an account deletion can start while a round claimed
 * earlier is still building its tools.
 */
export const canRunForUser = internalQuery
    .input({ userId: v.string() })
    .output(v.boolean())
    .query(async ({ args, ctx }) => !(await isAccountDeletionUnderway(ctx, args.userId)));

export interface ResolvedTaskSkill {
    config?: SkillContext["config"];
    instructions: string;
    /** The usage page files the run under `/<slug>`, as a slash command. */
    slug: string;
}

/**
 * A task's assigned skill, resolved for a headless run under the same rules a
 * slash command uses: readable by the owner and enabled, with each variable's
 * default filled in (`prepareSkillInvocation`). Resolved by id, never by slug —
 * a slug can name a different skill (the user's own beats an installed one).
 *
 * `organizationId` is what the task stored from the creator's session. There is
 * no session here, so membership is re-checked against `member` directly: a
 * user who left the organization loses its shared skills on the next run, the
 * same as they would in chat.
 */
export const resolveTaskSkillForRun = async (
    ctx: QueryCtx,
    { organizationId, skillId, userId }: { organizationId?: string; skillId: Id<"skills">; userId: string },
): Promise<ResolvedTaskSkill | { error: string }> => {
    const membership = organizationId ? await getMemberByOrganizationAndUser(ctx, organizationId, userId) : null;
    const subject = { organizationId: membership ? organizationId : undefined, userId };
    const skill = await ctx.db.skills.findFirst({ where: { _id: skillId } });

    if (!skill || !canReadSkill(skill, subject)) {
        return { error: "The assigned skill no longer exists or is not available to you." };
    }

    try {
        const prepared = await prepareSkillInvocation(ctx, skill, userId);

        return { config: prepared.config, instructions: prepared.instructions, slug: skill.slug };
    } catch (error) {
        return { error: error instanceof Error ? error.message : "The assigned skill cannot run." };
    }
};

export const resolveTaskSkill = internalQuery
    .input({ organizationId: v.optional(v.string()), skillId: v.id("skills"), userId: v.string() })
    .output(
        v.union(
            v.object({ error: v.string() }),
            v.object({
                // `v.from(...)`: codegen cannot read a bare const reference and
                // types it `{}`, which erased every config field in `execute.ts`.
                config: v.optional(v.from(vSkillConfig)),
                instructions: v.string(),
                slug: v.string(),
            }),
        ),
    )
    .query(async ({ args, ctx }) => await resolveTaskSkillForRun(ctx, args));

// ─── Periodic work ───────────────────────────────────────────────────────────

/**
 * Stale rounds, then due recurrences. Rides on the trigger schedule's
 * every-minute tick (`triggers/schedule.ts:checkDueTriggers`) rather than a cron
 * of its own.
 *
 * Stale rounds go first: after an outage a round that stopped reporting is
 * failed before its slot is looked at, so the slot starts the catch-up run
 * instead of being skipped as "still running".
 */
export const checkDueTasks = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const { now } = ctx;

        const failStaleTask = async (task: Doc<"tasks">, message: string): Promise<void> => {
            const cycle = task.activeCycle;

            if (cycle) {
                const runs = await ctx.db
                    .query("taskRuns")
                    .withIndex("by_cycle_and_round", (q) => q.eq("cycle", cycle))
                    .take(20);

                for (const run of runs) {
                    if (run.status === "running") {
                        await ctx.db.patch("taskRuns", run._id, { completedAt: now, error: message, status: "error" });
                    }
                }
            }

            await patchById(ctx.db, "tasks", task._id, { ...failedTaskPatch(message, now), ...(await nextWait(ctx, task, now)) });
            await noteShardDue(ctx, firstStuckCheckAt(now), task.userId);
            // The inbox keeps the trace: a recurring task's catch-up may start in this same sweep, which clears
            // `lastError`, and a round that never started has no run row to show it.
            await notifyQuietly(ctx, {
                body: message,
                dedupeKey: `task-stale:${task._id}:${cycle ?? String(task.updatedAt)}`,
                emailOutcome: true,
                link: taskLink(task._id),
                outcome: "failure",
                title: task.title,
                type: "task",
                userId: task.userId,
            });
        };

        for (const status of ["queued", "running"] as const) {
            const stale = await ctx.db
                .query("tasks")
                .withIndex("by_status_and_updatedAt", (q) => q.eq("status", status).lt("updatedAt", now - STALE_AFTER_MS[status]))
                .take(SWEEP_BATCH);

            for (const task of stale) {
                // A round that waits out a pause is not dead.
                if (await isTaskPaused(ctx, task)) {
                    continue;
                }

                const dead = await deadRoundMessage(ctx, task, now);

                // An agent at work on a computer is looked at again after the same time.
                await (dead === undefined ? ctx.db.patch("tasks", task._id, { updatedAt: now }) : failStaleTask(task, dead));
            }
        }

        await escalateStuckTasks(ctx, now);

        const due = pickFairRecurrences(
            await ctx.db
                .query("tasks")
                // `gt(0)` leaves out a task whose schedule was stopped: an unset `nextRunAt` sorts first and would use up its owner's share.
                .withIndex("by_recurring_and_nextRunAt", (q) => q.eq("recurring", true).gt("nextRunAt", 0).lte("nextRunAt", now))
                .take(SWEEP_SCAN),
            MAX_RECURRENCES_PER_USER_PER_SWEEP,
            SWEEP_BATCH,
        );

        const statusesByUser = new Map<string, Map<string, TaskStatus>>();
        const closedByUser = new Map<string, boolean>();

        for (const dueTask of due) {
            if (dueTask.nextRunAt === undefined || (!dueTask.cronExpression && dueTask.waitAfterRunMinutes === undefined)) {
                continue;
            }

            let task = dueTask;
            const paused = await isTaskPaused(ctx, task);
            const stale = paused ? undefined : await deadRoundMessage(ctx, task, now);

            if (dueTask.waitAfterRunMinutes !== undefined && (stale !== undefined || task.status === "queued" || task.status === "running")) {
                // No slot passed: the wait starts when the run ends, and a dead round ends here. Until then this only moves the next look,
                // so a run whose end was never written still leaves the task with a time to come back to.
                await (stale === undefined
                    ? patchById(ctx.db, "tasks", task._id, { nextRunAt: waitEndsAt(dueTask.waitAfterRunMinutes, now) })
                    : failStaleTask(task, stale));

                continue;
            }

            // A dead round the bounded batch above did not reach: failed here, so its slot is the catch-up
            // rather than a slot skipped as "still running".
            if (stale) {
                await failStaleTask(task, stale);
                task = { ...task, activeCycle: undefined, status: "failed" };
            }

            // Advance first, from `now`, whatever happens next: a task that cannot start is not
            // re-examined every minute, and slots missed while the sweep was down collapse into
            // this one run. `updatedAt` is left alone, including on a skip: only a task that
            // really starts changes, and the stale-round check above reads `updatedAt` as the
            // run's last sign of life.
            const { cronExpression, nextRunAt: dueSlot, waitAfterRunMinutes } = dueTask;
            const { next: nextRunAt, timezone } = cronExpression
                ? await zoneAfterSlot(ctx, dueTask, nextRecurrenceAt(cronExpression, now, dueTask.timezone), now)
                : { next: waitEndsAt(waitAfterRunMinutes ?? 0, now) };
            const advance = withoutUndefined({ nextRunAt, timezone });
            // The skip a slot this sweep cannot run leaves on the task: the latest real slot, or nothing when the
            // schedule had no real slot to skip. Bounded work, so a skipped task never holds up the rest of the batch.
            // The end of a wait is a real slot by itself.
            const slotAt = () => (cronExpression ? latestSlotAtOrBefore(cronExpression, dueSlot, now, dueTask.createdAt, dueTask.timezone) : dueSlot);
            const skipRecord = (reason: TaskSkipReason) => skipPatch(slotAt(), reason);
            const isClosed = closedByUser.get(task.userId) ?? (await isAccountClosed(ctx, task.userId));

            closedByUser.set(task.userId, isClosed);

            // A suspended owner's slots pass, as a routine's do: the row stays on, and the task has not failed.
            const unpaused = isClosed ? "account_closed" : recurrenceSkipReason(task.status);
            // A slot that falls in a pause is recorded like any other skip and never run later; a wait that ends in one starts with
            // the pause's end (`releaseHeldTasks`).
            const skipped = paused ? "paused" : unpaused;

            if (skipped) {
                await patchById(ctx.db, "tasks", task._id, { ...advance, ...skipRecord(skipped) });

                continue;
            }

            await ctx.db.patch("tasks", task._id, advance);

            let statusById = statusesByUser.get(task.userId);

            if (!statusById) {
                statusById = statusMap(await loadUserTasks(ctx, task.userId));
                statusesByUser.set(task.userId, statusById);
            }

            statusById.set(task._id as string, task.status);

            // A task that checks first looks at its sources before it starts, in a job of its own (`tasks/precheck.ts`): nothing is queued,
            // charged or notified for a slot with nothing new. One that waits for its dependencies has no slot to look for.
            if (task.precheck && initialRunStatus(task.dependsOn, statusById) === "queued") {
                if (isLookUnderWay(task, now)) {
                    await patchById(ctx.db, "tasks", task._id, skipRecord("still_running"));
                } else {
                    await queueTaskLook(ctx, task, slotAt());
                }

                continue;
            }

            const landed = await startTask(ctx, task, BY_SCHEDULE, statusById, now);

            if (landed) {
                statusById.set(task._id as string, landed);
            }

            // Its dependencies are not done: this slot does not run now, so it is recorded like any other skip.
            if (landed === "blocked") {
                await patchById(ctx.db, "tasks", task._id, skipRecord("blocked"));
            }
        }

        return null;
    });
