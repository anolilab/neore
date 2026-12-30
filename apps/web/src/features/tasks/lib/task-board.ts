/**
 * Pure helpers for the Tasks page: the board's column order, the task form's
 * shape and validation, the schedule presets, and the status transitions the
 * page announces as toasts. The backend (`backend/lunora/tasks/logic.ts`)
 * re-validates everything here; this only keeps the form honest.
 */
import type { ReturnOf } from "@lunora/react";
import { cutText } from "@neore/ai/utils/cut-text";
import type { ApiTypes } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";

import type { ComputerChoice } from "@/features/devices/lib/computer-places";
import type { PrecheckFormState } from "@/features/settings/components/chat/precheck-form";
import { precheckFormFromRow, precheckFromForm, precheckIsIncomplete } from "@/features/settings/components/chat/precheck-form";
import type { TimeZoneMode } from "@/features/time-zone/lib/zones";
import { isKnownTimeZone } from "@/features/time-zone/lib/zones";

import { parseSchedule } from "./schedule-text";
import { isValidWait } from "./wait-after-run";

export type TaskBoard = ReturnOf<ApiTypes["tasks"]["functions"]["getTaskBoard"]>;

export type BoardTask = TaskBoard["tasks"][number];

export type BoardGoal = TaskBoard["goals"][number];

export type TaskStatus = BoardTask["status"];

/** What a task's runs may use; a list that is absent limits nothing, an empty one leaves nothing (`backend/lunora/tasks/scope.ts`). */
export type TaskScope = NonNullable<BoardTask["scope"]>;

export type TaskRun = ReturnOf<ApiTypes["tasks"]["functions"]["getTaskRuns"]>[number];

/** Board column order: what needs a human first, then work in flight, then the rest. */
export const STATUS_ORDER: ReadonlyArray<TaskStatus> = ["needs_review", "running", "queued", "blocked", "todo", "failed", "done"];

export const TITLE_MAX = 200;

export const INSTRUCTIONS_MAX = 20_000;

/** Whether instructions are longer than a task can hold, measured as the form's validation does (trimmed): the composer's draft can be (its limit is higher), and is never cut to fit. */
export const exceedsInstructionsLimit = (instructions: string | undefined): boolean => (instructions?.trim().length ?? 0) > INSTRUCTIONS_MAX;

export const CRITERIA_MAX = 5000;

export const NOTE_MAX = 5000;

export const MAX_REPAIR_ROUNDS = 5;

export const DEFAULT_REPAIR_ROUNDS = 2;

/**
 * Why a `needs_review` task is waiting, read off its newest run (`runs` is
 * newest first, as `getTaskRuns` returns it). The backend records a round whose
 * verifier could not run as an `error` run that still carries the answer, and a
 * run error that is not that fails the task instead of asking for review — so
 * an `error` run behind a review means nobody checked the answer.
 */
export const reviewReason = (runs: ReadonlyArray<Pick<TaskRun, "status">> | undefined): "not_passed" | "unverified" =>
    runs?.[0]?.status === "error" ? "unverified" : "not_passed";

/** Whether a task is in flight — editing is refused server-side until it is cancelled. */
export const isInFlight = (status: TaskStatus): boolean => status === "queued" || status === "running";

export const groupByStatus = (tasks: ReadonlyArray<BoardTask>): Map<TaskStatus, BoardTask[]> => {
    const groups = new Map<TaskStatus, BoardTask[]>(STATUS_ORDER.map((status) => [status, []]));

    for (const task of tasks) {
        groups.get(task.status)?.push(task);
    }

    for (const group of groups.values()) {
        group.sort((a, b) => b.updatedAt - a.updatedAt);
    }

    return groups;
};

// ─── Form ────────────────────────────────────────────────────────────────────

/** Who works the task: the chat agent (optionally a skill), a coding agent on a repository in the cloud, or one on the person's own computer. */
export type TaskAssignee = "chat" | "claude_code" | "codex" | "computer";

/** Which of the three workers a task has, as the backend divides them (`backend/lunora/tasks/worker.ts`). */
export type TaskWorker = NonNullable<BoardTask["lastEnd"]>["by"];

interface Worker {
    /** A verifier reads its result, and sends it back or to the person when it does not pass. */
    isChecked: boolean;
    /** It is a run of our own: a skill, a model, a project, limits, a check first and where the run goes mean something to it. The backend refuses them beside the others. */
    takesRunSettings: boolean;
}

export const WORKERS: Readonly<Record<TaskWorker, Worker>> = {
    chat: { isChecked: true, takesRunSettings: true },
    cloud: { isChecked: true, takesRunSettings: false },
    computer: { isChecked: false, takesRunSettings: false },
};

export const workerOf = ({ codingAgent, computerAgent }: Pick<BoardTask, "codingAgent" | "computerAgent">): TaskWorker => {
    if (computerAgent !== null) {
        return "computer";
    }

    return codingAgent === null ? "chat" : "cloud";
};

const WORKER_OF: Readonly<Record<TaskAssignee, TaskWorker>> = { chat: "chat", claude_code: "cloud", codex: "cloud", computer: "computer" };

export const workerOfAssignee = (assignee: TaskAssignee): TaskWorker => WORKER_OF[assignee];

/** What a task shows as its state: `finished`, a result nobody checked; `stopped`, free again after a run that was ended before it was done. By who worked it last, not by who has it now. */
export type ShownStatus = TaskStatus | "finished" | "stopped";

export const shownStatusOf = ({ lastEnd, status }: Pick<BoardTask, "lastEnd" | "status">): ShownStatus => {
    if (status === "done" && lastEnd !== null && !WORKERS[lastEnd.by].isChecked) {
        return "finished";
    }

    return status === "todo" && lastEnd?.how === "stopped" ? "stopped" : status;
};

/** The same for a run of the history that ended so, else `undefined`: the others have words of their own there. */
export const shownStatusOfRun = ({ computer, status }: Pick<TaskRun, "computer" | "status">): "finished" | "stopped" | undefined => {
    if (status === "finished") {
        return "finished";
    }

    return status === "cancelled" && computer !== null ? "stopped" : undefined;
};

/** Where a recurring task's run goes (`backend/lunora/tasks/AGENTS.md`). */
export type TaskRunDestination = NonNullable<BoardTask["runDestination"]>;

export const RUN_DESTINATIONS: ReadonlyArray<TaskRunDestination> = ["new_thread", "continue_thread", "fresh_context"];

export interface TaskFormValues {
    assignee: TaskAssignee;
    /** Coding-agent assignee only: the branch to check out; empty for the default branch. */
    branch: string;
    /** For an agent on the person's computer only: which one, and where. */
    computer: ComputerChoice | undefined;
    cronExpression: string;
    dependsOn: Id<"tasks">[];
    goalId: Id<"goals"> | "";
    instructions: string;
    maxRepairRounds: number;
    model: string | undefined;
    /** Coding-agent assignee only. */
    openPr: boolean;
    parentTaskId: Id<"tasks"> | "";
    /** "Check first": read only while the task repeats, and by the chat agent alone. */
    precheck: PrecheckFormState;
    projectId: Id<"projects"> | "";
    /** Chat agent only, on the chat's 0-100 scale; unset leaves it to the skill or the model. */
    reasoningEffort: number | undefined;
    /** Coding-agent assignee only: https:// URL or GitHub owner/repo. */
    repoUrl: string;
    /** Read only while the task repeats. */
    runDestination: TaskRunDestination;
    /** Chat agent only. */
    scope: TaskScope;
    skillId: Id<"skills"> | "";
    successCriteria: string;
    /** The fixed zone the schedule is read in, as typed. */
    timezone: string;
    timezoneMode: TimeZoneMode;
    title: string;
    /** Repeats this long after each run, in place of `cronExpression`; `NaN` while what is typed is no number. */
    waitAfterRunMinutes: number | undefined;
}

export interface GoalFormValues {
    description: string;
    status: BoardGoal["status"];
    successCriteria: string;
    title: string;
}

export const getGoalFormDefaults = (goal: BoardGoal | null | undefined): GoalFormValues => {
    return {
        description: goal?.description ?? "",
        status: goal?.status ?? "active",
        successCriteria: goal?.successCriteria ?? "",
        title: goal?.title ?? "",
    };
};

/** Whether a saved task runs again by itself: on a schedule, or a set time after each run. */
export const isRepeating = (task: Pick<BoardTask, "cronExpression" | "waitAfterRunMinutes">): boolean =>
    Boolean(task.cronExpression) || Boolean(task.waitAfterRunMinutes);

/** The first line of a text, as the title of the task it describes. */
export const titleFromText = (text: string): string => cutText(text.trim().split("\n", 1)[0] ?? "", TITLE_MAX);

const choiceOf = ({ agentKey, deviceId, folderId }: ComputerChoice): ComputerChoice => {
    return { agentKey, deviceId, folderId };
};

/** A coding agent in the cloud, on a repository. */
export const isCloudAgent = (assignee: TaskAssignee): assignee is "claude_code" | "codex" => workerOfAssignee(assignee) === "cloud";

/** `personZone`: what a schedule starts in, on a task that has none yet. A schedule stored without a zone runs in UTC, and the form says so. */
export const getTaskFormDefaults = (
    task: BoardTask | null | undefined,
    personZone: string,
    goalId?: Id<"goals"> | null,
    prefill?: Partial<TaskFormValues>,
): TaskFormValues => {
    const unsetZone = task?.cronExpression ? "UTC" : personZone;

    return {
        assignee: task?.computerAgent ? "computer" : (task?.codingAgent?.agent ?? "chat"),
        branch: task?.codingAgent?.branch ?? "",
        computer: task?.computerAgent ? choiceOf(task.computerAgent) : undefined,
        cronExpression: task?.cronExpression ?? "",
        dependsOn: task?.dependsOn ?? [],
        goalId: task?.goalId ?? goalId ?? "",
        instructions: task?.instructions ?? "",
        maxRepairRounds: task?.maxRepairRounds ?? DEFAULT_REPAIR_ROUNDS,
        model: task?.model ?? undefined,
        openPr: task?.codingAgent?.openPr ?? false,
        parentTaskId: task?.parentTaskId ?? "",
        precheck: precheckFormFromRow(task?.precheck ?? null),
        projectId: task?.projectId ?? "",
        reasoningEffort: task?.reasoningEffort ?? undefined,
        repoUrl: task?.codingAgent?.repoUrl ?? "",
        runDestination: task?.runDestination ?? "new_thread",
        scope: task?.scope ?? {},
        skillId: task?.skillId ?? "",
        successCriteria: task?.successCriteria ?? "",
        timezone: task?.timezone ?? unsetZone,
        timezoneMode: task?.timezoneMode ?? "fixed",
        title: task?.title ?? "",
        waitAfterRunMinutes: task?.waitAfterRunMinutes ?? undefined,
        ...prefill,
    };
};

export type TaskFormErrorKey =
    | "computerRequired"
    | "cronInvalid"
    | "instructionsRequired"
    | "instructionsTooLong"
    | "precheckIncomplete"
    | "titleRequired"
    | "titleTooLong"
    | "criteriaTooLong"
    | "repoInvalid"
    | "repoRequired"
    | "timezoneUnknown"
    | "waitInvalid";

// https:// URL or GitHub `owner/repo`; the backend validates the rest.
const REPO_RE = /^(?:https:\/\/\S+|[\w.-]+\/[\w.-]+)$/u;

// Mirrors the backend's accepted parts: `*`, `n`, `*/s`, `n/s` or `a-b`.
const CRON_PART_RE = /^(?:(?:\*|\d{1,2})(?:\/\d{1,2})?|\d{1,2}-\d{1,2})$/u;

const WHITESPACE_RE = /\s+/u;

/** A light shape check; the backend checks field ranges and has the final word. */
export const looksLikeCron = (expression: string): boolean => {
    const fields = expression.trim().split(WHITESPACE_RE);

    return fields.length === 5 && fields.every((field) => field.split(",").every((part) => CRON_PART_RE.test(part)));
};

/** Whether the form's check is one the task can have: a coding agent has a shell, which no text of a page or a chat may reach, and only a task that repeats has a time to look at. */
export const takesCheck = (values: Pick<TaskFormValues, "assignee" | "cronExpression" | "waitAfterRunMinutes">): boolean =>
    WORKERS[workerOfAssignee(values.assignee)].takesRunSettings && (values.cronExpression.trim() !== "" || values.waitAfterRunMinutes !== undefined);

export const validateTaskForm = (values: TaskFormValues): Partial<Record<keyof TaskFormValues, TaskFormErrorKey>> => {
    const errors: Partial<Record<keyof TaskFormValues, TaskFormErrorKey>> = {};
    const title = values.title.trim();
    const instructions = values.instructions.trim();

    if (!title) {
        errors.title = "titleRequired";
    } else if (title.length > TITLE_MAX) {
        errors.title = "titleTooLong";
    }

    if (!instructions) {
        errors.instructions = "instructionsRequired";
    } else if (instructions.length > INSTRUCTIONS_MAX) {
        errors.instructions = "instructionsTooLong";
    }

    if (values.successCriteria.trim().length > CRITERIA_MAX) {
        errors.successCriteria = "criteriaTooLong";
    }

    if (values.cronExpression.trim() && !looksLikeCron(values.cronExpression)) {
        errors.cronExpression = "cronInvalid";
    }

    if (values.cronExpression.trim() && values.timezoneMode === "fixed" && !isKnownTimeZone(values.timezone.trim())) {
        errors.timezone = "timezoneUnknown";
    }

    if (values.waitAfterRunMinutes !== undefined && !isValidWait(values.waitAfterRunMinutes)) {
        errors.waitAfterRunMinutes = "waitInvalid";
    }

    if (takesCheck(values) && precheckIsIncomplete(values.precheck)) {
        errors.precheck = "precheckIncomplete";
    }

    if (values.assignee === "computer" && values.computer === undefined) {
        errors.computer = "computerRequired";
    }

    if (isCloudAgent(values.assignee)) {
        const repoUrl = values.repoUrl.trim();

        if (!repoUrl) {
            errors.repoUrl = "repoRequired";
        } else if (!REPO_RE.test(repoUrl)) {
            errors.repoUrl = "repoInvalid";
        }
    }

    return errors;
};

/**
 * Whether the form's effort is sent for `model`: only with a chosen model, and not for one the catalog says
 * does not reason. A model the catalog does not list (not loaded yet, or hidden by the user's model rules) keeps
 * the effort as saved, so saving an unrelated change never erases it.
 */
export const effortAppliesTo = (model: string | undefined, catalogEntry: { filterCapabilities?: ReadonlyArray<string> } | undefined): boolean => {
    if (!model) {
        return false;
    }

    return catalogEntry === undefined || (catalogEntry.filterCapabilities?.includes("reasoning") ?? false);
};

export const limitsAnything = (scope: TaskScope | null): scope is TaskScope =>
    scope !== null && (scope.files !== undefined || scope.skillIds !== undefined || scope.tools !== undefined);

/**
 * The zone fields to send: only what the person chose, so saving another change never moves a schedule that runs in the zone it had.
 * `saved` is the task being edited.
 */
const zonePayload = (values: TaskFormValues, saved?: BoardTask | null): { timezone?: string; timezoneMode?: TimeZoneMode } => {
    if (!values.cronExpression.trim()) {
        return {};
    }

    const timezone = values.timezone.trim();
    const isUnchanged =
        !!saved?.cronExpression &&
        values.timezoneMode === (saved.timezoneMode ?? "fixed") &&
        (values.timezoneMode === "follow" || timezone === (saved.timezone ?? "UTC"));

    if (isUnchanged) {
        return {};
    }

    return values.timezoneMode === "follow" ? { timezoneMode: "follow" } : { timezone };
};

/**
 * The mutation payload: empty optionals become absent, which the backend reads as "unset".
 * A coding agent, here or in the cloud, is sent no skill or model: the backend refuses the combination.
 */
export const toTaskPayload = (values: TaskFormValues, { effortApplies = true, saved }: { effortApplies?: boolean; saved?: BoardTask | null } = {}) => {
    const { takesRunSettings } = WORKERS[workerOfAssignee(values.assignee)];
    // `null` takes a saved task from its computer; a payload without it would leave it there.
    const notOnComputer = saved ? null : undefined;

    return {
        codingAgent: isCloudAgent(values.assignee)
            ? { agent: values.assignee, branch: values.branch.trim() || undefined, openPr: values.openPr, repoUrl: values.repoUrl.trim() }
            : undefined,
        computerAgent: values.assignee === "computer" ? values.computer : notOnComputer,
        cronExpression: values.cronExpression.trim() || undefined,
        dependsOn: values.dependsOn,
        goalId: values.goalId || undefined,
        instructions: values.instructions.trim(),
        maxRepairRounds: values.maxRepairRounds,
        model: takesRunSettings ? values.model || undefined : undefined,
        parentTaskId: values.parentTaskId || undefined,
        // `null` removes the check; a payload without it would leave the saved one in force.
        precheck: takesCheck(values) ? (precheckFromForm(values.precheck) ?? null) : null,
        // A coding agent works a repository, not a thread: it takes no project, effort or destination.
        projectId: takesRunSettings ? values.projectId || undefined : undefined,
        // Only for a model that reasons (`effortApplies`): an effort the form no longer shows is never sent.
        reasoningEffort: !takesRunSettings || !effortApplies ? undefined : values.reasoningEffort,
        // The default is stored as unset, which the backend reads as a new thread each run.
        runDestination: !takesRunSettings || values.runDestination === "new_thread" ? undefined : values.runDestination,
        // `null` removes the limits; a payload without them would leave the saved ones in force.
        scope: !takesRunSettings || !limitsAnything(values.scope) ? null : values.scope,
        skillId: takesRunSettings ? values.skillId || undefined : undefined,
        successCriteria: values.successCriteria.trim() || undefined,
        ...zonePayload(values, saved),
        title: values.title.trim(),
        // `null` removes the wait; a payload without it would leave the saved one in force.
        waitAfterRunMinutes: values.waitAfterRunMinutes ?? null,
    };
};

/**
 * Tasks a task may depend on or nest under: every other task except its own
 * descendants (nesting under one would loop). Dependency cycles are left to the
 * backend, which names the cycle in its error.
 */
export const selectableRelatives = (tasks: ReadonlyArray<BoardTask>, taskId: Id<"tasks"> | undefined): BoardTask[] => {
    if (!taskId) {
        return [...tasks];
    }

    const descendants = new Set<string>([taskId]);
    let grew = true;

    while (grew) {
        grew = false;

        for (const task of tasks) {
            if (!task.parentTaskId || !descendants.has(task.parentTaskId) || descendants.has(task._id)) {
                continue;
            }

            descendants.add(task._id);
            grew = true;
        }
    }

    return tasks.filter((task) => !descendants.has(task._id));
};

// ─── Schedule presets ────────────────────────────────────────────────────────

export type SchedulePresetKey = "afterRun" | "custom" | "daily" | "hourly" | "monthly" | "none" | "weekdays" | "weekly" | "window";

/** Presets in the trigger schedule format (5-field), in the zone the form shows beside them. */
export const SCHEDULE_PRESETS: ReadonlyArray<{ cron: string; key: Exclude<SchedulePresetKey, "afterRun" | "custom" | "none"> }> = [
    { cron: "0 * * * *", key: "hourly" },
    { cron: "0 9 * * *", key: "daily" },
    { cron: "0 9 * * 1-5", key: "weekdays" },
    { cron: "0 9 * * 1", key: "weekly" },
    // The two with fields of their own (`schedule-fields.tsx`): the expression is where they start.
    { cron: "0 9 1 * *", key: "monthly" },
    { cron: "0 9-17 * * 1-5", key: "window" },
];

/** The form's Repeat choices, in order: the one with no clock last, before the expression. */
export const REPEAT_CHOICES: ReadonlyArray<SchedulePresetKey> = ["none", ...SCHEDULE_PRESETS.map((entry) => entry.key), "afterRun", "custom"];

export const presetForCron = (cron: string): SchedulePresetKey => {
    const trimmed = cron.trim();

    if (!trimmed) {
        return "none";
    }

    const kind = parseSchedule(trimmed)?.kind;

    if (kind === "monthly" || kind === "window") {
        return kind;
    }

    return SCHEDULE_PRESETS.find((preset) => preset.cron === trimmed)?.key ?? "custom";
};

// ─── Notifications ───────────────────────────────────────────────────────────

export interface TaskTransition {
    status: "done" | "finished" | "needs_review";
    taskId: Id<"tasks">;
    title: string;
}

/**
 * Tasks that moved INTO `done` or `needs_review` between two snapshots of the
 * board. The first snapshot (`previous` undefined) announces nothing — a page
 * load is not news — and neither does a task that was already there.
 */
export const findAnnounceableTransitions = (
    previous: ReadonlyMap<string, TaskStatus> | undefined,
    tasks: ReadonlyArray<Pick<BoardTask, "_id" | "lastEnd" | "status" | "title">>,
): TaskTransition[] => {
    if (!previous) {
        return [];
    }

    return tasks.flatMap((task) => {
        const before = previous.get(task._id);

        if (before === undefined || before === task.status || (task.status !== "done" && task.status !== "needs_review")) {
            return [];
        }

        return [{ status: task.status === "done" && shownStatusOf(task) === "finished" ? "finished" : task.status, taskId: task._id, title: task.title }];
    });
};
