/**
 * "Check first" for a recurring task: at its slot a look at up to three pages or chats, and a run only when something in them is new.
 * What it looks at, the model gate and the cursors' rules are shared with scheduled routines (`lib/check-first.ts`); the reasoning is in
 * `docs/agents/tasks-check-first.md`.
 *
 * 1. **The sweep** (`checkDueTasks`) is a mutation and stays short: for a due task that could start it only marks a look
 *    (`precheckLook`) and queues {@link lookTaskSlot}. The task's status does not move, so a look that dies leaves nothing stuck.
 * 2. **The look** is an action: it fetches the pages, scans the chats and may ask the model gate. Nothing is charged for it.
 * 3. **{@link finishTaskLook}** takes the look's token once and decides in one transaction: the slot is skipped (recorded on the task,
 *    `updatedAt` untouched), or the cycle is queued with what the look saw on the row (`precheckGiven`).
 * 4. **The rounds** of that cycle are told what was seen, as data ({@link givenInput}). The cursors commit in the write that marks the
 *    task done (`check-state.ts`).
 *
 * Only a slot looks. "Run now", a retry, a repair round and a start by a finished dependency never do.
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx, MutationCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import type { JudgePorts } from "../lib/check-first";
import {
    judgeChanges,
    judgedSignatures,
    makeModelJudge,
    mayJudge,
    mergedCursors,
    PRECHECK_MODEL_LIMIT,
    precheckParts,
    readabilityState,
    reviewPrecheckInput,
    settleWithRetry,
    surveySources,
} from "../lib/check-first";
import { patchRow } from "../lib/patch";
import { MAX_LENGTH } from "../lib/validators";
import { notifyQuietly } from "../notifications/notify";
import { loadTeamNotes, NO_TEAM_NOTES } from "../project-notes/load";
import type { EventCheckContext } from "../triggers/event-sources/types";
import { eventCheckContextFor } from "../triggers/events";
import type { PrecheckCursor } from "../triggers/validators";
import { vPrecheck, vPrecheckCursor } from "../triggers/validators";
import { loadTaskAccount, taskAccessProblem } from "./account";
import { checkKeys, skipPatch } from "./check-state";
import { BY_SCHEDULE, isTaskPaused, loadUserTasks, startTask, statusMap } from "./cycle";
import { taskLink } from "./link";
import { initialRunStatus, recurrenceSkipReason } from "./logic";
import type { TaskGiven } from "./validators";
import { vTaskGivenPart } from "./validators";

/** The owner's notice for a source that stays unreadable: a plain reason, never a chat's title or a page's text. */
export const TASK_SOURCE_UNREADABLE =
    "A page or chat this task checks first can no longer be read (a page may be gone or no longer match its selector; a chat may have been locked, unshared or deleted). The task still runs without it. Fix or remove that source in the task.";

// ─── The look ────────────────────────────────────────────────────────────────

const vLookSubject = v.object({
    cursors: v.array(vPrecheckCursor),
    goal: v.optional(v.object({ description: v.optional(v.string()), successCriteria: v.optional(v.string()), title: v.string() })),
    instructions: v.string(),
    /** What the run would be refused for anyway: no look is made, and the round is started so its claim says why. */
    isRefused: v.boolean(),
    organizationId: v.optional(v.string()),
    precheck: v.from(vPrecheck),
    rev: v.number(),
    reviewNote: v.optional(v.string()),
    skillId: v.optional(v.id("skills")),
    successCriteria: v.optional(v.string()),
    title: v.string(),
    userId: v.string(),
});

type LookSubject = Infer<typeof vLookSubject>;

/** What a look needs of its task, or `null` when the look is no longer the task's (replaced, or the task was edited, deleted or erased). */
export const loadTaskLook = internalQuery
    .input({ taskId: v.id("tasks"), token: v.sensitive(v.string().max(MAX_LENGTH.id)) })
    .output(v.union(v.null(), vLookSubject))
    .query(async ({ args: { taskId, token }, ctx }) => {
        const task = await ctx.db.get("tasks", taskId);

        if (task?.precheckLook?.token !== token || !task.precheck || (await isAccountDeletionUnderway(ctx, task.userId))) {
            return null;
        }

        const goal = task.goalId ? await ctx.db.get("goals", task.goalId) : null;
        const hasLeft = task.organizationId !== undefined && !(await getMemberByOrganizationAndUser(ctx, task.organizationId, task.userId, "primary"));

        return {
            cursors: task.precheckState?.cursors ?? [],
            goal: goal?.userId === task.userId ? { description: goal.description, successCriteria: goal.successCriteria, title: goal.title } : undefined,
            instructions: task.instructions,
            isRefused: hasLeft || taskAccessProblem(await loadTaskAccount(ctx, task.userId)) !== undefined,
            organizationId: task.organizationId,
            precheck: task.precheck,
            rev: task.precheckState?.rev ?? 0,
            reviewNote: task.reviewNote,
            skillId: task.skillId,
            successCriteria: task.successCriteria,
            title: task.title,
            userId: task.userId,
        };
    });

/**
 * Everything the run's agent would be told to do, whole, for the model gate: the task, its goal, the reviewer's note, the skill, and the
 * project's rule files and team notes. Empty, so that the gate is not asked, when a part cannot be read: the agent then runs.
 */
const lookPurpose = async (ctx: ActionCtx, taskId: Id<"tasks">, subject: LookSubject): Promise<string> => {
    try {
        const { goal, userId } = subject;
        const skill = subject.skillId
            ? await ctx.runQuery(internal.tasks.internal.resolveTaskSkill, { organizationId: subject.organizationId, skillId: subject.skillId, userId })
            : undefined;

        if (skill && "error" in skill) {
            return "";
        }

        const project = await ctx.runQuery(internal.tasks.internal.runProjectFor, { taskId });
        const teamNotes =
            project && !project.withoutTeamNotes
                ? await loadTeamNotes(ctx, { besideMemory: false, projectId: project.projectId, searchText: subject.instructions, userId })
                : NO_TEAM_NOTES;

        return [
            subject.title,
            subject.instructions,
            subject.successCriteria && `Success criteria: ${subject.successCriteria}`,
            goal && [`Part of the goal: ${goal.title}`, goal.description, goal.successCriteria].filter(Boolean).join("\n"),
            subject.reviewNote && `Reviewer's note: ${subject.reviewNote}`,
            skill?.instructions,
            project?.context,
            ...(project?.instructions ?? []).map((file) => file.content),
            teamNotes.block,
        ]
            .filter(Boolean)
            .join("\n\n");
    } catch (error) {
        console.warn(`[Tasks] What a task asks for could not be read for its check (${error instanceof Error ? error.name : "unknown"}).`);

        return "";
    }
};

/** What a look decided. `readability` is what it saw of each source (`readabilityState`). */
type LookOutcome = (
    | {
          advance?: PrecheckCursor[];
          judged?: { key: string; signature: string }[];
          kind: "skip";
          note?: string;
          reason: "check_failed" | "nothing_new" | "nothing_to_do";
      }
    | { given?: Omit<TaskGiven, "rev">; kind: "run" }
) & { readability?: { readable: string[]; unreadable: string[] } };

/** The look itself. A source that cannot be read runs the task, told so; it is never "nothing new". */
const decideLook = async (
    ports: JudgePorts & { check: EventCheckContext },
    { cursors, precheck }: Pick<LookSubject, "cursors" | "precheck">,
    purpose: string,
): Promise<LookOutcome> => {
    const survey = await surveySources(ports.check, precheck.sources, cursors, purpose);
    const { advances, live, readability, unreadable } = survey;

    if (live.length === 0 && !unreadable) {
        return { advance: advances, kind: "skip", readability, reason: "nothing_new" };
    }

    const verdict = mayJudge(precheck, survey, purpose) ? await judgeChanges(ports, live, purpose) : undefined;

    if (verdict) {
        return {
            advance: advances,
            judged: judgedSignatures(live),
            kind: "skip",
            ...(verdict.reason && { note: verdict.reason }),
            readability,
            reason: "nothing_to_do",
        };
    }

    return { given: { cursors: [...live.map((look) => look.next), ...advances], parts: precheckParts(live), unreadable }, kind: "run", readability };
};

const pause = async (ms: number): Promise<void> => {
    await new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });
};

/** Looks for one due slot. `jobId` comes from the once-only wrapper it is queued through. */
export const lookTaskSlot = internalAction
    .input({ jobId: v.optional(v.string()), taskId: v.id("tasks"), token: v.sensitive(v.string().max(MAX_LENGTH.id)) })
    .output(v.null())
    .action(async ({ args: { taskId, token }, ctx }) => {
        const at = Date.now();
        let expectedRev: number | undefined;
        let outcome: LookOutcome;

        try {
            const subject = await ctx.runQuery(internal.tasks.precheck.loadTaskLook, { taskId, token });

            if (!subject) {
                return null;
            }

            expectedRev = subject.rev;

            const { organizationId, precheck, userId } = subject;
            const ports = {
                chargeModel: async () => {
                    const { ok } = await ctx.runMutation(internal.lib.rate_limiter_mutations.applyRateLimit, { identifier: userId, key: PRECHECK_MODEL_LIMIT });

                    return ok;
                },
                check: eventCheckContextFor(ctx, userId, at),
                judge: makeModelJudge(ctx, userId, organizationId ?? null),
            };

            if (subject.isRefused) {
                outcome = { kind: "run" };
            } else {
                // Only the model gate reads the purpose.
                const purpose = precheck.model === true ? await lookPurpose(ctx, taskId, subject) : "";

                outcome = await decideLook(ports, subject, purpose);
            }
        } catch (error) {
            console.error(`[Tasks] The check of task ${taskId} failed, skipping this slot:`, error);
            outcome = { kind: "skip", reason: "check_failed" };
        }

        // Taken by the look's token, so a try after one that committed changes nothing. Out of tries, the mark lapses and a later slot looks again.
        await settleWithRetry(
            async () =>
                await ctx.runMutation(internal.tasks.precheck.finishTaskLook, {
                    at,
                    ...(expectedRev !== undefined && { expectedRev }),
                    outcome,
                    taskId,
                    token,
                }),
            pause,
        );

        return null;
    });

// ─── What a look leaves behind ───────────────────────────────────────────────

const vReadability = v.object({ readable: v.array(v.string()), unreadable: v.array(v.string()) });

/** The source columns after a look, and whether the owner is told now: once per episode, at the limit. */
const readabilityAfter = (task: Doc<"tasks">, readability: LookOutcome["readability"], at: number) => {
    const next =
        readability && readabilityState({ entries: task.precheckUnreadable, seen: task.precheckSeen }, { at, keys: checkKeys(task.precheck), ...readability });

    return {
        columns: next ? { precheckSeen: next.seen, precheckUnreadable: next.entries.length > 0 ? next.entries : undefined } : {},
        since: next?.crossed ? next.since : undefined,
    };
};

/**
 * Ends a look, once: the slot is skipped with its reason, or the task's cycle is queued with what the look saw. A look that is no longer
 * the task's changes nothing. The task is judged again here, because it could be edited, paused, started by hand or blocked meanwhile.
 */
const settleLook = async (
    ctx: MutationCtx,
    args: { at: number; expectedRev?: number; outcome: LookOutcome; taskId: Id<"tasks">; token: string },
): Promise<void> => {
    const task = await ctx.db.get("tasks", args.taskId);

    if (task?.precheckLook?.token !== args.token) {
        return;
    }

    const { outcome } = args;
    const { slotAt } = task.precheckLook;
    const rev = task.precheckState?.rev ?? 0;
    const { columns, since } = readabilityAfter(task, outcome.readability, args.at);
    const ended = { precheckLook: undefined, precheckLookedAt: args.at, ...columns };

    if (since !== undefined) {
        await notifyQuietly(ctx, {
            body: TASK_SOURCE_UNREADABLE,
            dedupeKey: `task-source-unreadable:${task._id}:${String(since)}`,
            link: taskLink(task._id),
            outcome: "failure",
            title: task.title,
            type: "task",
            userId: task.userId,
        });
    }

    // Edited since the look read the task: what it found or judged is about the task as it was. The next slot looks under the edited one.
    if (args.expectedRev !== undefined && args.expectedRev !== rev) {
        await patchRow(ctx.db, "tasks", task, { ...ended, ...skipPatch(slotAt, "check_edited") });

        return;
    }

    if (outcome.kind === "skip") {
        const advance = outcome.advance ?? [];
        const judged = outcome.judged ?? [];

        await patchRow(ctx.db, "tasks", task, {
            ...ended,
            ...skipPatch(slotAt, outcome.reason, outcome.note),
            // Nothing was delivered, so the revision stays: threads only move past rows that held no reply, and the verdict is remembered.
            ...(advance.length + judged.length > 0 && {
                precheckState: {
                    ...task.precheckState,
                    cursors: mergedCursors(task.precheckState?.cursors ?? [], { advance, judged, keys: checkKeys(task.precheck), now: ctx.now }),
                },
            }),
        });

        return;
    }

    // Something is new. The slot is judged as the sweep judged it: it may have been started by hand, paused or blocked since.
    const held = recurrenceSkipReason(task.status) ?? ((await isTaskPaused(ctx, task)) ? "paused" : undefined);

    if (held) {
        await patchRow(ctx.db, "tasks", task, { ...ended, ...skipPatch(slotAt, held) });

        return;
    }

    const statusById = statusMap(await loadUserTasks(ctx, task.userId));
    const isBlocked = initialRunStatus(task.dependsOn, statusById) === "blocked";

    // A run that waits for its dependencies starts at another time, so it is given nothing and the cursors stay.
    await patchRow(ctx.db, "tasks", task, {
        ...ended,
        ...(isBlocked && skipPatch(slotAt, "blocked")),
        precheckGiven: !isBlocked && outcome.given ? { ...outcome.given, rev } : undefined,
    });
    await startTask(ctx, task, BY_SCHEDULE, statusById, ctx.now);
};

export const finishTaskLook = internalMutation
    .input({
        at: v.number(),
        expectedRev: v.optional(v.number()),
        // It can quote a watched chat, which the request log must not keep.
        outcome: v.sensitive(
            v.union(
                v.object({
                    advance: v.optional(v.array(vPrecheckCursor)),
                    judged: v.optional(v.array(v.object({ key: v.string(), signature: v.string() }))),
                    kind: v.literal("skip"),
                    note: v.optional(v.string()),
                    readability: v.optional(vReadability),
                    reason: v.union(v.literal("nothing_new"), v.literal("nothing_to_do"), v.literal("check_failed")),
                }),
                v.object({
                    given: v.optional(v.object({ cursors: v.array(vPrecheckCursor), parts: v.array(vTaskGivenPart), unreadable: v.boolean() })),
                    kind: v.literal("run"),
                    readability: v.optional(vReadability),
                }),
            ),
        ),
        taskId: v.id("tasks"),
        token: v.sensitive(v.string().max(MAX_LENGTH.id)),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await settleLook(ctx, args);

        return null;
    });

/** The look's job died, or the queue gave it up: the slot ends as `check_failed`. The cursors stay, so the next slot sees the same change. */
export const lapseTaskLook = internalMutation
    .input({ claimKey: v.optional(v.string()), taskId: v.id("tasks"), token: v.sensitive(v.string().max(MAX_LENGTH.id)) })
    .output(v.null())
    .mutation(async ({ args: { taskId, token }, ctx }) => {
        await settleLook(ctx, { at: ctx.now, outcome: { kind: "skip", reason: "check_failed" }, taskId, token });

        return null;
    });

// ─── What a round is told ────────────────────────────────────────────────────

/** Takes sources out of what the task's current work was given: their text goes at once and their cursors do not commit, so they are reported again. */
export const dropGivenSources = internalMutation
    .input({ cycle: v.string(), keys: v.array(v.string()), taskId: v.id("tasks") })
    .output(v.null())
    .mutation(async ({ args: { cycle, keys, taskId }, ctx }) => {
        const task = await ctx.db.get("tasks", taskId);

        if (task?.activeCycle === cycle && task.precheckGiven) {
            const { cursors, parts, rev } = task.precheckGiven;

            await ctx.db.patch("tasks", taskId, {
                precheckGiven: {
                    cursors: cursors.filter((cursor) => !keys.includes(cursor.key)),
                    parts: parts.filter((part) => !keys.includes(part.key)),
                    rev,
                    unreadable: true,
                },
            });
        }

        return null;
    });

/**
 * What a round is told of the change it was given, as data ahead of the task. The owner's access to each chat is read again here, right
 * before the prompt is built: a chat locked, deleted or unshared since the look is left out and its cursor dropped. A drop that cannot be
 * saved throws, which fails the round: it must not commit what it never read.
 */
export const givenInput = async (
    ctx: ActionCtx,
    given: Pick<TaskGiven, "parts" | "unreadable">,
    round: { cycle: string; taskId: Id<"tasks">; userId: string },
): Promise<string | undefined> => {
    const { droppedKeys, input } = await reviewPrecheckInput(eventCheckContextFor(ctx, round.userId, Date.now()), given.parts, given.unreadable);

    if (droppedKeys.length > 0) {
        await ctx.runMutation(internal.tasks.precheck.dropGivenSources, { cycle: round.cycle, keys: droppedKeys, taskId: round.taskId });
    }

    return input;
};
