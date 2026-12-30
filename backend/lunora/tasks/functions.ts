/**
 * Goals and tasks — the public surface.
 *
 * A task is instructions an agent works autonomously, checked by a verifier
 * against success criteria (`tasks/execute.ts`); the state machine behind "run",
 * "cancel" and the review decisions lives in `tasks/internal.ts`. Every row here
 * is the caller's own: each procedure loads by id and compares `userId`, and a
 * row that belongs to someone else answers NOT_FOUND, never FORBIDDEN, so ids
 * cannot be probed.
 */
import { MODEL_LOOKUP } from "@neore/ai/models";
import { stripHiddenText } from "@neore/ai/utils";
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { callerPlace } from "../auth/session-organization";
import { CONTEXT_TOOL_NAMES } from "../bots/tool-selectors";
import { assertNotPaused } from "../chat/lib/pause-scope";
import { listBuiltInTools } from "../chat/lib/tool-builder";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { patchById, patchRow } from "../lib/patch";
import type { TimeZoneMode } from "../lib/schedule-zone";
import { resolveScheduleZone, vTimeZoneMode } from "../lib/schedule-zone";
import { noteShardDue } from "../lib/shard-housekeeping";
import type { SkillAccessSubject } from "../skills/access";
import { canReadSkill } from "../skills/access";
import { MAX_ENABLED_SKILLS } from "../skills/constants";
import { readSkillsByIds } from "../skills/read-by-ids";
import { deleteRowsOfTask } from "./gdpr";
import { isAnnouncedTask } from "./delivery";
import { goalRevision, requireCurrentRevision, taskRevision } from "./revision";
import type { TaskRunDestination, TaskStatus } from "./logic";
import {
    areDependenciesDone,
    canTransition,
    computeGoalProgress,
    DEFAULT_MAX_REPAIR_ROUNDS,
    findDependencyCycle,
    isTaskModelAllowed,
    isValidTaskEffort,
    isValidWaitAfterRun,
    isWaitNotStarted,
    MAX_WAIT_AFTER_RUN_MINUTES,
    MIN_WAIT_AFTER_RUN_MINUTES,
    MAX_DEPENDENCIES,
    MAX_GOALS_PER_USER,
    MAX_RECURRING_TASKS_PER_USER,
    MAX_REPAIR_ROUNDS_LIMIT,
    MAX_TASKS_PER_USER,
    firstStuckCheckAt,
    nextRecurrenceAt,
    TASK_CRITERIA_MAX,
    TASK_EFFORT_MAX,
    TASK_INSTRUCTIONS_MAX,
    TASK_NOTE_MAX,
    TASK_SCHEDULE_MAX,
    TASK_TITLE_MAX,
    validateParent,
    waitEndsAt,
} from "./logic";
import { hasStandingUnreadable, normalizeCheckSources } from "../lib/check-first";
import { assertNewThreadsWatchable, assertWatcherCapacity } from "../triggers/events";
import { isValidCronExpression } from "../triggers/schedule";
import type { PrecheckConfig } from "../triggers/validators";
import { vPrecheck, vPrecheckInput } from "../triggers/validators";
import { committedCheck, editedCheck, RELEASED_CHECK } from "./check-state";
import { stopComputerRound } from "./computer";
import { OWN_SIGN_IN_ONLY, refuseCommandNames, requireOwnSignIn, resolveComputerAgent } from "./computer-place";
import { liveComputerTurn } from "./computer-rounds";
import type { TaskScope } from "./scope";
import { normalizeTaskScope } from "./scope";
import { requireTaskAccount } from "./account";
import { loadUserTasks, promoteDependents, queueCycle, startTask, statusMap } from "./internal";
import { nextWait } from "./round-end";
import type { TaskComputerAgent } from "./validators";
import {
    vGoalStatus,
    vTaskComputerAgent,
    vTaskComputerAgentInput,
    vTaskRunDestination,
    vTaskRunNoticeReason,
    vTaskRunOrigin,
    vTaskRunStatus,
    vTaskScope,
    vTaskSkippedRow,
    vTaskSkipReason,
    vTaskStatus,
    vUnavailableTools,
    vVerdict,
} from "./validators";
import { isValidBranchName, parseRepoUrl } from "../coding-agents/commands";
import { vRunCounts } from "../acp/validators";
import { vCodingAgentAssignment } from "../coding-agents/validators";
import { MAX_LENGTH } from "../lib/validators";
import { readableProject, writableProject } from "../projects/functions";
import { assertAgentFollowUpPlace } from "../chat/follow-up-cap";
import { throwForbidden } from "../lib/error-helpers";
import { isThreadLocked } from "../lib/thread-lock";
import { resolveTimeZone } from "../lib/zoned-time";

/** Every built-in tool a task may be limited to, whether this deployment offers it or not, and the ones a run gets only with something to read. */
const BUILT_IN_TOOL_NAMES = (): ReadonlySet<string> => new Set([...listBuiltInTools().map((tool) => tool.name as string), ...CONTEXT_TOOL_NAMES]);

/** Runs shown per task in the history panel. */
const MAX_RUNS_LISTED = 50;

/** "Run" on a task in one of these is a no-op that reports where it already is. */
const ALREADY_STARTED: ReadonlySet<TaskStatus> = new Set(["blocked", "queued", "running"]);

// ─── Output shapes ───────────────────────────────────────────────────────────

const vComputerRun = v.union(
    v.object({ reason: v.union(v.literal("computer_busy"), v.literal("computer_offline")), state: v.literal("waiting_for_computer"), until: v.number() }),
    v.object({ state: v.literal("running"), threadId: v.union(v.string(), v.null()) }),
    // The agent asked something. It can be allowed at that computer alone, and the run is stopped at `until`.
    v.object({ state: v.literal("waiting_for_person"), threadId: v.union(v.string(), v.null()), until: v.number() }),
);

const vTaskBoard = v.object({
    goals: v.array(
        v.object({
            _id: v.id("goals"),
            createdAt: v.number(),
            description: v.union(v.string(), v.null()),
            progress: v.object({
                blocked: v.number(),
                done: v.number(),
                failed: v.number(),
                inProgress: v.number(),
                needsReview: v.number(),
                percent: v.number(),
                total: v.number(),
            }),
            // What an edit sends back, so one made on an older version is refused (`tasks/revision.ts`).
            revision: v.string(),
            status: vGoalStatus,
            successCriteria: v.union(v.string(), v.null()),
            title: v.string(),
            updatedAt: v.number(),
        }),
    ),
    tasks: v.array(
        v.object({
            _id: v.id("tasks"),
            attemptCount: v.number(),
            codingAgent: v.union(vCodingAgentAssignment, v.null()),
            // The agent on one of the person's own computers that works the task, by the names of when it was chosen.
            computerAgent: v.union(vTaskComputerAgent, v.null()),
            // Where the round under way stands there; `null` while none is.
            computerRun: v.union(vComputerRun, v.null()),
            createdAt: v.number(),
            createdBy: v.union(v.literal("agent"), v.null()),
            cronExpression: v.union(v.string(), v.null()),
            deliverTo: v.union(v.id("messengerConnections"), v.null()),
            dependsOn: v.array(v.id("tasks")),
            goalId: v.union(v.id("goals"), v.null()),
            instructions: v.string(),
            lastError: v.union(v.string(), v.null()),
            lastRunNotice: v.union(v.object({ at: v.number(), reason: vTaskRunNoticeReason }), v.null()),
            lastRunThreadId: v.union(v.string(), v.null()),
            lastSkipNote: v.union(v.string(), v.null()),
            lastSkippedAt: v.union(v.number(), v.null()),
            lastSkipReason: v.union(vTaskSkipReason, v.null()),
            maxRepairRounds: v.number(),
            model: v.union(v.string(), v.null()),
            // `null` for a task that waits after each run (`waitAfterRunMinutes`) while its run is not over: the wait has not begun.
            nextRunAt: v.union(v.number(), v.null()),
            parentTaskId: v.union(v.id("tasks"), v.null()),
            // "Check first" (`tasks/precheck.ts`): the sources and the model gate. What the looks left behind is never returned, except
            // when the last one finished and whether a source has been unreadable for several slots.
            precheck: v.union(vPrecheck, v.null()),
            precheckLookedAt: v.union(v.number(), v.null()),
            precheckUnreadable: v.boolean(),
            projectId: v.union(v.id("projects"), v.null()),
            reasoningEffort: v.union(v.number(), v.null()),
            resultSummary: v.union(v.string(), v.null()),
            reviewNote: v.union(v.string(), v.null()),
            // What an edit sends back, so one made on an older version is refused (`tasks/revision.ts`).
            revision: v.string(),
            runDestination: v.union(vTaskRunDestination, v.null()),
            // Why the schedule is off until the person turns it back on (`resumeTaskSchedule`).
            schedulePausedReason: v.union(v.string(), v.null()),
            scope: v.union(vTaskScope, v.null()),
            skillId: v.union(v.id("skills"), v.null()),
            sourceThreadId: v.union(v.string(), v.null()),
            status: vTaskStatus,
            successCriteria: v.union(v.string(), v.null()),
            timezone: v.union(v.string(), v.null()),
            timezoneMode: v.union(vTimeZoneMode, v.null()),
            title: v.string(),
            updatedAt: v.number(),
            waitAfterRunMinutes: v.union(v.number(), v.null()),
        }),
    ),
});

const vTaskRuns = v.array(
    v.object({
        _id: v.id("taskRuns"),
        completedAt: v.union(v.number(), v.null()),
        // A run on the person's computer: where, and what it left there in numbers.
        computer: v.union(
            v.object({ agentLabel: v.string(), counts: v.union(vRunCounts, v.null()), deviceName: v.string(), folderLabel: v.string() }),
            v.null(),
        ),
        error: v.union(v.string(), v.null()),
        finalAnswer: v.union(v.string(), v.null()),
        origin: vTaskRunOrigin,
        round: v.number(),
        scope: v.union(vTaskScope, v.null()),
        // Of a `skipped` row: how many slots in a row it stands for, the last of them, and why.
        skipped: v.union(vTaskSkippedRow, v.null()),
        startedAt: v.number(),
        status: vTaskRunStatus,
        threadId: v.union(v.string(), v.null()),
        unavailableTools: v.union(vUnavailableTools, v.null()),
        verdict: v.union(vVerdict, v.null()),
    }),
);

const vSkillOptions = v.array(v.object({ _id: v.id("skills"), name: v.string(), slug: v.string() }));

const vRunResult = v.object({ status: vTaskStatus });

// ─── Helpers ─────────────────────────────────────────────────────────────────

const requireOwnedTask = async (ctx: QueryCtx, taskId: Id<"tasks">, userId: string): Promise<Doc<"tasks">> => {
    const task = await ctx.db.get("tasks", taskId);

    if (!task || task.userId !== userId) {
        throw new LunoraError("NOT_FOUND", "Task not found");
    }

    return task;
};

const requireOwnedGoal = async (ctx: QueryCtx, goalId: Id<"goals">, userId: string): Promise<Doc<"goals">> => {
    const goal = await ctx.db.get("goals", goalId);

    if (!goal || goal.userId !== userId) {
        throw new LunoraError("NOT_FOUND", "Goal not found");
    }

    return goal;
};

/**
 * The one way task text is cleaned before it is checked or stored: hidden characters (tag block, bidi controls, zero
 * width) can carry instructions nobody reads, or split a secret so a filter misses it, so they are removed first.
 * Task writes and the suggestion filter both use it, so a suggestion is checked in the form it will be accepted in.
 */
export const normalizeTaskText = (value: string): string => stripHiddenText(value).text.trim();

/** Normalises, and turns an empty optional into `undefined` so it clears the column. */
const optionalText = (value: string | undefined, max: number, label: string): string | undefined => {
    const trimmed = value === undefined ? undefined : normalizeTaskText(value);

    if (!trimmed) {
        return undefined;
    }

    if (trimmed.length > max) {
        throw new LunoraError("BAD_REQUEST", `${label} must be ${String(max)} characters or less`);
    }

    return trimmed;
};

const requiredText = (value: string, max: number, label: string): string => {
    const text = optionalText(value, max, label);

    if (!text) {
        throw new LunoraError("BAD_REQUEST", `${label} is required`);
    }

    return text;
};

/** Only a skill the user can read AND has enabled can be assigned — the same bar a slash command meets. */
const requireUsableSkill = async (ctx: QueryCtx, skillId: Id<"skills">, subject: SkillAccessSubject): Promise<void> => {
    const { userId } = subject;
    const skill = await ctx.db.skills.findFirst({ where: { _id: skillId } });

    if (!skill || !canReadSkill(skill, subject)) {
        throw new LunoraError("NOT_FOUND", "Skill not found");
    }

    const userSkill = await ctx.db
        .query("userSkills")
        .withIndex("by_user_and_skill", (q) => q.eq("userId", userId).eq("skillId", skillId))
        .first();

    if (!userSkill?.enabled) {
        throw new LunoraError("BAD_REQUEST", `Enable the skill '/${skill.slug}' before assigning it to a task`);
    }
};

export interface TaskDefinitionInput {
    codingAgent?: { agent: "claude_code" | "codex"; branch?: string; openPr?: boolean; repoUrl: string };
    /** An agent on one of the person's own computers. `null` removes it; absent keeps the task's own. Only ever passed for the person's own sign-in. */
    computerAgent?: { agentKey: string; deviceId: string; folderId: string } | null;
    cronExpression?: string;
    dependsOn: Id<"tasks">[];
    goalId?: Id<"goals">;
    instructions: string;
    maxRepairRounds?: number;
    model?: string;
    parentTaskId?: Id<"tasks">;
    /** `null` removes the check; absent keeps the one the task has, while it repeats. */
    precheck?: PrecheckConfig | null;
    projectId?: Id<"projects">;
    reasoningEffort?: number;
    runDestination?: TaskRunDestination;
    /** `null` removes the limits; absent keeps the ones the task has. */
    scope?: TaskScope | null;
    skillId?: Id<"skills">;
    successCriteria?: string;
    timezone?: string;
    timezoneMode?: TimeZoneMode;
    title: string;
    /** Repeats this many minutes after each run ends, in place of `cronExpression`. `null` removes it; absent keeps the task's own, unless a cron is given. */
    waitAfterRunMinutes?: number | null;
}

/** The wait after each run a save ends up with. A client that does not know the field must not end the task's schedule, so absent keeps it. */
const resolveWaitAfterRun = (input: TaskDefinitionInput, cronExpression: string | undefined, current: Doc<"tasks"> | undefined): number | undefined => {
    const wait = input.waitAfterRunMinutes ?? undefined;

    if (wait === undefined) {
        return input.waitAfterRunMinutes === null || cronExpression ? undefined : current?.waitAfterRunMinutes;
    }

    if (cronExpression) {
        throw new LunoraError("BAD_REQUEST", "A task repeats on a schedule or a set time after each run, not both");
    }

    if (!isValidWaitAfterRun(wait)) {
        throw new LunoraError(
            "BAD_REQUEST",
            `The wait after a run must be a whole number of minutes from ${String(MIN_WAIT_AFTER_RUN_MINUTES)} to ${String(MAX_WAIT_AFTER_RUN_MINUTES)}`,
        );
    }

    return wait;
};

/**
 * A coding-agent assignee, validated and with its repository normalised — or
 * `undefined` for the chat agent. It works the repository, so it takes neither a
 * skill nor a model; refusing the combination beats silently ignoring half of it.
 */
const resolveCodingAgent = (input: TaskDefinitionInput): TaskDefinitionInput["codingAgent"] => {
    if (!input.codingAgent) {
        return undefined;
    }

    if (input.skillId || input.model) {
        throw new LunoraError("BAD_REQUEST", "A task assigned to a coding agent cannot also have a skill or a model");
    }

    let repoUrl: string;

    try {
        repoUrl = parseRepoUrl(input.codingAgent.repoUrl).cloneUrl;
    } catch (error) {
        throw new LunoraError("BAD_REQUEST", error instanceof Error ? error.message : "Invalid repository");
    }

    const branch = input.codingAgent.branch?.trim() || undefined;

    if (branch !== undefined && !isValidBranchName(branch)) {
        throw new LunoraError("BAD_REQUEST", "Invalid branch name");
    }

    return { agent: input.codingAgent.agent, ...(branch && { branch }), openPr: input.codingAgent.openPr === true, repoUrl };
};

/**
 * The agent on the person's computer that works the task after this save, or `undefined`. It works a folder there in a chat of its own each time, by the settings and on the
 * account of that computer, so nothing that only our own runs know can be set beside it: refusing the combination beats ignoring half of it.
 */
const resolveComputer = async (
    ctx: MutationCtx,
    userId: string,
    input: TaskDefinitionInput,
    current: Doc<"tasks"> | undefined,
): Promise<TaskComputerAgent | undefined> => {
    // A client that does not know the field must not take the task from the computer, nor hand it to the chat agent.
    if (input.computerAgent === undefined && current?.computerAgent === undefined) {
        return undefined;
    }

    if (input.computerAgent === null) {
        return undefined;
    }

    if (
        input.codingAgent ||
        input.model ||
        input.precheck ||
        input.projectId ||
        input.reasoningEffort !== undefined ||
        (input.runDestination && input.runDestination !== "new_thread") ||
        input.scope ||
        input.skillId
    ) {
        throw new LunoraError(
            "BAD_REQUEST",
            "A task for an agent on your computer cannot also have a coding agent, a skill, a model, a reasoning effort, a project, a run destination, limits or a check first",
        );
    }

    const chosen = input.computerAgent;
    const kept = current?.computerAgent;
    // The same pair is kept as it is: an edit of the words must not fail because the computer's switch is off today. Each run judges that again.
    const isSame = chosen === undefined || (kept?.agentKey === chosen.agentKey && kept.deviceId === chosen.deviceId && kept.folderId === chosen.folderId);
    const agent = isSame && kept !== undefined ? kept : await resolveComputerAgent(ctx, userId, chosen as NonNullable<typeof chosen>);

    refuseCommandNames(agent, {
        instructions: normalizeTaskText(input.instructions),
        successCriteria: input.successCriteria === undefined ? undefined : normalizeTaskText(input.successCriteria),
        title: normalizeTaskText(input.title),
    });

    return agent;
};

/**
 * What the task checks first after this save, or `undefined`. Only a task that repeats has slots to look at, so a task that stops repeating
 * loses its check. A coding agent has a shell and nobody there to approve what it runs, so text of a page or of somebody's chat must not
 * reach it: the two are refused together. `lib/check-first.ts` holds the rules of the sources, `triggers/events.ts` the cap.
 */
const resolvePrecheck = async (
    ctx: MutationCtx,
    userId: string,
    input: TaskDefinitionInput,
    current: Doc<"tasks"> | undefined,
    isRecurring: boolean,
): Promise<PrecheckConfig | undefined> => {
    if (input.precheck && !isRecurring) {
        throw new LunoraError("BAD_REQUEST", "Only a task that repeats can check first");
    }

    const precheck = input.precheck ? normalizeCheckSources(input.precheck) : undefined;
    const kept = input.precheck === undefined && isRecurring ? current?.precheck : undefined;
    const next = precheck ?? kept;

    if (!next) {
        return undefined;
    }

    if (input.codingAgent) {
        throw new LunoraError(
            "BAD_REQUEST",
            "A task assigned to a coding agent cannot check first: text from a page or a chat must never drive a shell. Remove the check, or let the chat agent work it.",
        );
    }

    if (precheck) {
        await assertNewThreadsWatchable(ctx, precheck.sources, current?.precheck?.sources, userId);
    }

    // Its own replies would be the change at every slot.
    const keptThreadId = input.runDestination === undefined || input.runDestination === "new_thread" ? undefined : current?.lastRunThreadId;

    if (keptThreadId !== undefined && next.sources.some((source) => source.kind === "thread" && source.threadId === keptThreadId)) {
        throw new LunoraError("BAD_REQUEST", "A task cannot check the chat its own runs are added to");
    }

    if (!current?.precheck) {
        await assertWatcherCapacity(ctx, userId);
    }

    return next;
};

/** Why a task is not created when the request's sign-in names no space the server can confirm. */
export const TASK_SPACE_UNKNOWN_MESSAGE = "Your sign-in could not be placed in a workspace, so the task was not created. Sign in again and retry.";

/**
 * The organization a task made by this request belongs to, from the request's own sign-in (`callerPlace`), never `ctx.user.activeOrganization`, which
 * a grant reads as personal. A sign-in that cannot be placed is refused, as a session action's model call is (`sessionPolicySpace`): a task
 * stored with no organization would run as personal, outside the organization's model list.
 */
export const taskOrganizationOf = async (ctx: MutationCtx, userId: string): Promise<string | undefined> => {
    const place = await callerPlace(ctx, userId);

    if (place.kind === "unknown") {
        throw new LunoraError("BAD_REQUEST", TASK_SPACE_UNKNOWN_MESSAGE);
    }

    return place.kind === "organization" ? place.organizationId : undefined;
};

/**
 * Validates a task definition against the caller's other tasks and returns the
 * columns to write. `taskId` is the task being edited (undefined on create).
 *
 * `organizationId` is the caller's active organization, read from the request's
 * own sign-in and membership-checked there (`taskOrganizationOf`), never taken
 * from args. It is stored on the task
 * so a headless run can resolve a skill shared with that organization.
 */
const resolveDefinition = async (
    ctx: MutationCtx,
    { organizationId, userId }: { organizationId?: string; userId: string },
    input: TaskDefinitionInput,
    tasks: ReadonlyArray<Doc<"tasks">>,
    taskId?: Id<"tasks">,
) => {
    const cronExpression = optionalText(input.cronExpression, TASK_SCHEDULE_MAX, "Schedule");

    if (cronExpression && !isValidCronExpression(cronExpression)) {
        throw new LunoraError("BAD_REQUEST", 'Schedule must be a 5-field cron expression, e.g. "0 9 * * 1"');
    }

    if (!cronExpression && (input.timezone !== undefined || input.timezoneMode !== undefined)) {
        throw new LunoraError("BAD_REQUEST", "Only a task that repeats on a schedule has a time zone");
    }

    const current = tasks.find((task) => task._id === taskId);
    const waitAfterRunMinutes = resolveWaitAfterRun(input, cronExpression, current);
    const recurring = cronExpression !== undefined || waitAfterRunMinutes !== undefined;
    const zone = cronExpression ? await resolveScheduleZone(ctx, userId, input, current, cronExpression !== current?.cronExpression) : {};
    const title = requiredText(input.title, TASK_TITLE_MAX, "Title");
    const instructions = requiredText(input.instructions, TASK_INSTRUCTIONS_MAX, "Instructions");
    const successCriteria = optionalText(input.successCriteria, TASK_CRITERIA_MAX, "Success criteria");
    const model = optionalText(input.model, 200, "Model");

    if (model && !isTaskModelAllowed(model, (id) => MODEL_LOOKUP.get(id))) {
        throw new LunoraError("BAD_REQUEST", `The model '${model}' is not available for tasks`);
    }

    const maxRepairRounds = input.maxRepairRounds ?? DEFAULT_MAX_REPAIR_ROUNDS;

    if (!Number.isSafeInteger(maxRepairRounds) || maxRepairRounds < 0 || maxRepairRounds > MAX_REPAIR_ROUNDS_LIMIT) {
        throw new LunoraError("BAD_REQUEST", `Repair rounds must be a whole number from 0 to ${String(MAX_REPAIR_ROUNDS_LIMIT)}`);
    }

    const byId = new Map(tasks.map((task) => [task._id as string, task]));

    if (recurring && tasks.filter((task) => task.recurring && task._id !== taskId).length >= MAX_RECURRING_TASKS_PER_USER) {
        throw new LunoraError("BAD_REQUEST", `You can have at most ${String(MAX_RECURRING_TASKS_PER_USER)} recurring tasks`);
    }

    const dependsOn = [...new Set(input.dependsOn)];

    if (dependsOn.length > MAX_DEPENDENCIES) {
        throw new LunoraError("BAD_REQUEST", `A task can depend on at most ${String(MAX_DEPENDENCIES)} others`);
    }

    // `byId` holds only the caller's tasks, so an id that is not in it is
    // someone else's or gone — the same answer either way.
    if (dependsOn.some((id) => !byId.has(id))) {
        throw new LunoraError("NOT_FOUND", "A dependency was not found");
    }

    const selfKey = (taskId as string | undefined) ?? "__new__";
    const graph = new Map(tasks.map((task) => [task._id as string, task.dependsOn as string[]]));
    const cycle = findDependencyCycle(selfKey, dependsOn, graph);

    if (cycle) {
        const names = cycle.map((id) => (id === selfKey ? title : (byId.get(id)?.title ?? id)));

        throw new LunoraError("BAD_REQUEST", `These dependencies form a cycle: ${names.join(" → ")}`);
    }

    if (input.parentTaskId) {
        if (!byId.has(input.parentTaskId)) {
            throw new LunoraError("NOT_FOUND", "Parent task not found");
        }

        const parents = new Map(tasks.map((task) => [task._id as string, (task.parentTaskId ?? undefined) as string | undefined]));
        const problem = validateParent(taskId, input.parentTaskId, parents);

        if (problem === "cycle") {
            throw new LunoraError("BAD_REQUEST", "A task cannot be a subtask of itself or of its own subtasks");
        }

        if (problem === "too_deep") {
            throw new LunoraError("BAD_REQUEST", "Subtasks are nested too deeply");
        }
    }

    if (input.goalId) {
        await requireOwnedGoal(ctx, input.goalId, userId);
    }

    if (input.skillId) {
        await requireUsableSkill(ctx, input.skillId, { organizationId, userId });
    }

    const codingAgent = resolveCodingAgent(input);
    const computerAgent = await resolveComputer(ctx, userId, input, current);

    // A task that goes to a computer leaves its check behind, with its limits (below): nothing there reads either.
    const precheck = computerAgent ? undefined : await resolvePrecheck(ctx, userId, input, current, recurring);

    // A coding agent works a repository and opens no thread: a project or a run destination would do nothing.
    if (codingAgent && (input.projectId || (input.runDestination && input.runDestination !== "new_thread"))) {
        throw new LunoraError("BAD_REQUEST", "A task assigned to a coding agent cannot have a project or a run destination");
    }

    if (input.reasoningEffort !== undefined && (codingAgent || !isValidTaskEffort(input.reasoningEffort))) {
        throw new LunoraError(
            "BAD_REQUEST",
            codingAgent ? "A task assigned to a coding agent cannot have a reasoning effort" : `Reasoning effort must be from 0 to ${String(TASK_EFFORT_MAX)}`,
        );
    }

    let { projectId } = input;

    // Runs file their threads in the project, so it takes write access (`writableProject`: the owner's own, or an
    // organization project nobody owns), checked again at every run. Choosing one without it is refused; the
    // task's own project, once it lost it (deleted, or the owner left the organization), is dropped rather than
    // refusing every later edit.
    if (projectId && !(await writableProject(ctx, projectId, userId))) {
        if (projectId !== current?.projectId) {
            if (await readableProject(ctx, projectId, userId)) {
                throwForbidden("Task runs can only be filed in your own projects");
            }

            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        projectId = undefined;
    }

    const scopeToKeep = computerAgent ? undefined : current?.scope;
    // Absent keeps the limits: a client that does not know them must not widen what the task's runs may use.
    const scope =
        input.scope === undefined
            ? scopeToKeep
            : await normalizeTaskScope(ctx, { organizationId, userId }, input.scope ?? undefined, current?.scope, BUILT_IN_TOOL_NAMES());

    // A coding agent works a repository in its own sandbox with its own tools, which none of these can hold it to.
    if (codingAgent && scope) {
        throw new LunoraError(
            "BAD_REQUEST",
            "A task assigned to a coding agent cannot be limited to tools, files or skills. Remove the limits, or let the chat agent work it.",
        );
    }

    // Choosing to keep one thread whose chat is locked is refused: a scheduled run cannot write into a locked chat
    // (no unlock proof). A lock that arrives later is caught at the run, which starts a new thread and says so.
    const keepsThread = input.runDestination !== undefined && input.runDestination !== "new_thread";

    if (keepsThread && current?.lastRunThreadId && input.runDestination !== current.runDestination) {
        const thread = await ctx.db.get("threads", current.lastRunThreadId as Id<"threads">);

        if (thread && isThreadLocked(thread)) {
            throw new LunoraError("BAD_REQUEST", "The chat this task would continue is locked. Unlock it, or choose a new thread each run.");
        }
    }

    return {
        codingAgent,
        computerAgent,
        cronExpression,
        dependsOn,
        goalId: input.goalId,
        instructions,
        maxRepairRounds,
        model,
        organizationId,
        parentTaskId: input.parentTaskId,
        precheck,
        projectId,
        reasoningEffort: input.reasoningEffort,
        recurring,
        // Kept for a one-off task too, so clearing and re-adding a schedule keeps the choice; only a recurring run reads it.
        runDestination: input.runDestination,
        scope,
        skillId: input.skillId,
        successCriteria,
        timezone: zone.timezone,
        timezoneMode: zone.timezoneMode,
        title,
        waitAfterRunMinutes,
    };
};

/** The first start of a schedule set at `now`: the cron's next slot, or the end of one wait. `undefined` when the task does not repeat. */
const firstStart = (schedule: Pick<Doc<"tasks">, "cronExpression" | "timezone" | "waitAfterRunMinutes">, now: number): number | undefined => {
    if (schedule.cronExpression) {
        return nextRecurrenceAt(schedule.cronExpression, now, schedule.timezone);
    }

    return schedule.waitAfterRunMinutes === undefined ? undefined : waitEndsAt(schedule.waitAfterRunMinutes, now);
};

/**
 * The one way a task is created: `createTask` and accepting a suggestion (`tasks/suggestions.ts`) both come here, so
 * the account, count, definition and schedule rules cannot differ between them.
 */
export const insertTask = async (
    ctx: MutationCtx,
    {
        agentOrigin,
        now,
        organizationId,
        ownSignIn,
        userId,
    }: {
        agentOrigin?: { sourceThreadId: string; sourceToolCallId: string };
        now: number;
        organizationId?: string;
        /** The caller has checked that the person's own sign-in asks (`requireOwnSignIn`): without it no task for an agent on their computer is made, whoever asks. */
        ownSignIn?: true;
        userId: string;
    },
    input: TaskDefinitionInput,
): Promise<{ recurring: boolean; taskId: Id<"tasks"> }> => {
    if (input.computerAgent && ownSignIn !== true) {
        throw new LunoraError("FORBIDDEN", OWN_SIGN_IN_ONLY);
    }

    await requireTaskAccount(ctx, userId);

    const tasks = await loadUserTasks(ctx, userId);

    if (tasks.length >= MAX_TASKS_PER_USER) {
        throw new LunoraError("BAD_REQUEST", `You can have at most ${String(MAX_TASKS_PER_USER)} tasks`);
    }

    const definition = await resolveDefinition(ctx, { organizationId, userId }, input, tasks);
    const nextRunAt = firstStart(definition, now);
    const taskId = await ctx.db.insert("tasks", {
        ...definition,
        attemptCount: 0,
        checksFirst: definition.precheck === undefined ? undefined : true,
        // The chat agent proposed it and the person approved it (`chat/follow-ups.ts`); the label and the source chat are all this marks.
        ...(agentOrigin && { createdBy: "agent" as const, sourceThreadId: agentOrigin.sourceThreadId, sourceToolCallId: agentOrigin.sourceToolCallId }),
        createdAt: now,
        nextRunAt,
        status: "todo",
        updatedAt: now,
        userId,
    });

    if (nextRunAt !== undefined) {
        // The root tick only visits shards with timed work due (`lib/shard-housekeeping.ts`).
        await noteShardDue(ctx, nextRunAt, userId);
    }

    return { recurring: definition.recurring, taskId };
};

// ─── Queries ─────────────────────────────────────────────────────────────────

/** Where the round under way stands on its computer, for the person who waits for it. */
const computerRunOf = async (ctx: QueryCtx, task: Doc<"tasks">): Promise<Infer<typeof vComputerRun> | null> => {
    if (task.status === "queued" && task.computerWait !== undefined && task.computerWait.cycle === task.activeCycle) {
        return { reason: task.computerWait.reason, state: "waiting_for_computer", until: task.computerWait.until };
    }

    if (task.status !== "running") {
        return null;
    }

    const turn = await liveComputerTurn(ctx, task);
    const threadId = turn?.threadId ?? null;

    return turn?.hostWaitsUntil === undefined ? { state: "running", threadId } : { state: "waiting_for_person", threadId, until: turn.hostWaitsUntil };
};

/** Everything the Tasks page renders: the caller's goals, with progress derived from their tasks, and the tasks. */
export const getTaskBoard = authQuery
    .input({})
    .output(v.from(vTaskBoard))
    .query(async ({ ctx }): Promise<Infer<typeof vTaskBoard>> => {
        const { userId } = ctx.user;
        const [goals, tasks] = await Promise.all([
            ctx.db
                .query("goals")
                .withIndex("by_user_and_status", (q) => q.eq("userId", userId))
                .take(MAX_GOALS_PER_USER),
            loadUserTasks(ctx, userId),
        ]);
        const [goalRevisions, revisions, computerRuns] = await Promise.all([
            Promise.all(goals.map(async (goal) => await goalRevision(goal))),
            Promise.all(tasks.map(async (task) => await taskRevision(task))),
            Promise.all(tasks.map(async (task) => (task.computerAgent ? await computerRunOf(ctx, task) : null))),
        ]);

        return {
            goals: goals.map((goal, index) => {
                return {
                    _id: goal._id,
                    createdAt: goal.createdAt,
                    description: goal.description ?? null,
                    progress: computeGoalProgress(tasks.filter((task) => task.goalId === goal._id).map((task) => task.status)),
                    revision: goalRevisions[index] ?? "",
                    status: goal.status,
                    successCriteria: goal.successCriteria ?? null,
                    title: goal.title,
                    updatedAt: goal.updatedAt,
                };
            }),
            tasks: tasks.map((task, index) => {
                return {
                    _id: task._id,
                    attemptCount: task.attemptCount,
                    codingAgent: task.codingAgent ?? null,
                    computerAgent: task.computerAgent ?? null,
                    computerRun: computerRuns[index] ?? null,
                    createdAt: task.createdAt,
                    createdBy: task.createdBy ?? null,
                    cronExpression: task.cronExpression ?? null,
                    deliverTo: task.deliverTo ?? null,
                    dependsOn: task.dependsOn,
                    goalId: task.goalId ?? null,
                    instructions: task.instructions,
                    lastError: task.lastError ?? null,
                    lastRunNotice: task.lastRunNotice ?? null,
                    lastRunThreadId: task.lastRunThreadId ?? null,
                    lastSkipNote: task.lastSkipNote ?? null,
                    lastSkippedAt: task.lastSkippedAt ?? null,
                    lastSkipReason: task.lastSkipReason ?? null,
                    maxRepairRounds: task.maxRepairRounds,
                    model: task.model ?? null,
                    nextRunAt: isWaitNotStarted(task) ? null : (task.nextRunAt ?? null),
                    parentTaskId: task.parentTaskId ?? null,
                    precheck: task.precheck ?? null,
                    precheckLookedAt: task.precheckLookedAt ?? null,
                    precheckUnreadable: hasStandingUnreadable(task),
                    projectId: task.projectId ?? null,
                    reasoningEffort: task.reasoningEffort ?? null,
                    resultSummary: task.resultSummary ?? null,
                    reviewNote: task.reviewNote ?? null,
                    revision: revisions[index] ?? "",
                    runDestination: task.runDestination ?? null,
                    schedulePausedReason: task.schedulePaused?.reason ?? null,
                    scope: task.scope ?? null,
                    skillId: task.skillId ?? null,
                    sourceThreadId: task.sourceThreadId ?? null,
                    status: task.status,
                    successCriteria: task.successCriteria ?? null,
                    timezone: task.timezone ?? null,
                    timezoneMode: task.timezoneMode ?? null,
                    title: task.title,
                    updatedAt: task.updatedAt,
                    waitAfterRunMinutes: task.waitAfterRunMinutes ?? null,
                };
            }),
        };
    });

/** A task's run history, newest first, with the verifier's verdict on each round. */
export const getTaskRuns = authQuery
    .input({ limit: v.optional(v.number()), taskId: v.id("tasks") })
    .output(v.from(vTaskRuns))
    .query(async ({ args, ctx }): Promise<Infer<typeof vTaskRuns>> => {
        await requireOwnedTask(ctx, args.taskId, ctx.user.userId);

        const limit = Math.min(Math.max(1, Math.floor(args.limit ?? 20)), MAX_RUNS_LISTED);
        const runs = await ctx.db
            .query("taskRuns")
            .withIndex("by_task_and_startedAt", (q) => q.eq("taskId", args.taskId))
            .order("desc")
            .take(limit);

        return runs.map((run) => {
            return {
                _id: run._id,
                completedAt: run.completedAt ?? null,
                computer: run.computer
                    ? {
                          agentLabel: run.computer.agentLabel,
                          counts: run.computer.counts ?? null,
                          deviceName: run.computer.deviceName,
                          folderLabel: run.computer.folderLabel,
                      }
                    : null,
                error: run.error ?? null,
                finalAnswer: run.finalAnswer ?? null,
                origin: run.origin,
                round: run.round,
                scope: run.scope ?? null,
                skipped: run.skipped ?? null,
                startedAt: run.startedAt,
                status: run.status,
                threadId: run.threadId ?? null,
                unavailableTools: run.unavailableTools ?? null,
                verdict: run.verdict ?? null,
            };
        });
    });

/** Skills the caller may assign to a task: enabled, and still readable by them. */
export const listTaskSkillOptions = authQuery
    .input({})
    .output(v.from(vSkillOptions))
    .query(async ({ ctx }): Promise<Infer<typeof vSkillOptions>> => {
        const { userId } = ctx.user;
        const enabled = await ctx.db
            .query("userSkills")
            .withIndex("by_user_and_enabled", (q) => q.eq("userId", userId).eq("enabled", true))
            .take(MAX_ENABLED_SKILLS);
        const skills = await readSkillsByIds(
            ctx,
            enabled.map((row) => row.skillId),
        );
        const seen = new Set<string>();

        return skills.flatMap((skill) => {
            if (!skill || seen.has(skill._id as string) || !canReadSkill(skill, { organizationId: ctx.user.activeOrganization?.id, userId })) {
                return [];
            }

            seen.add(skill._id as string);

            return [{ _id: skill._id, name: skill.name, slug: skill.slug }];
        });
    });

// ─── Goals ───────────────────────────────────────────────────────────────────

export const createGoal = authMutation
    .use(rateLimit("tasks/create"))
    .input({
        description: v.optional(v.string().max(MAX_LENGTH.long)),
        successCriteria: v.optional(v.string().max(MAX_LENGTH.text)),
        title: v.string().max(MAX_LENGTH.long),
    })
    .output(v.object({ goalId: v.id("goals") }))
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const existing = await ctx.db
            .query("goals")
            .withIndex("by_user_and_status", (q) => q.eq("userId", userId))
            .take(MAX_GOALS_PER_USER);

        if (existing.length >= MAX_GOALS_PER_USER) {
            throw new LunoraError("BAD_REQUEST", `You can have at most ${String(MAX_GOALS_PER_USER)} goals`);
        }

        const { now } = ctx;
        const goalId = await ctx.db.insert("goals", {
            createdAt: now,
            description: optionalText(args.description, TASK_INSTRUCTIONS_MAX, "Description"),
            status: "active",
            successCriteria: optionalText(args.successCriteria, TASK_CRITERIA_MAX, "Success criteria"),
            title: requiredText(args.title, TASK_TITLE_MAX, "Title"),
            updatedAt: now,
            userId,
        });

        ctx.log.event("tasks.create_goal", { goalId });

        return { goalId };
    });

/** Replaces what a goal says. Refused, for a caller that names the version it read, once the goal is another: it would undo what was changed since. */
export const updateGoal = authMutation
    .use(rateLimit("tasks/update"))
    .input({
        description: v.optional(v.string().max(MAX_LENGTH.long)),
        goalId: v.id("goals"),
        // The version the edit was made on (`getTaskBoard`). Absent: saved over whatever is there.
        revision: v.optional(v.string().max(MAX_LENGTH.short)),
        status: v.union(v.literal("active"), v.literal("completed"), v.literal("archived")),
        successCriteria: v.optional(v.string().max(MAX_LENGTH.text)),
        title: v.string().max(MAX_LENGTH.long),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const goal = await requireOwnedGoal(ctx, args.goalId, ctx.user.userId);

        requireCurrentRevision("goal", args.revision, await goalRevision(goal));

        await patchById(ctx.db, "goals", args.goalId, {
            description: optionalText(args.description, TASK_INSTRUCTIONS_MAX, "Description"),
            status: args.status,
            successCriteria: optionalText(args.successCriteria, TASK_CRITERIA_MAX, "Success criteria"),
            title: requiredText(args.title, TASK_TITLE_MAX, "Title"),
            updatedAt: ctx.now,
        });

        ctx.log.event("tasks.update_goal", { goalId: args.goalId });

        return null;
    });

/** Deletes the goal only; its tasks stay, unassigned. */
export const deleteGoal = authMutation
    .use(rateLimit("tasks/delete"))
    .input({ goalId: v.id("goals") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        await requireOwnedGoal(ctx, args.goalId, userId);

        const tasks = await ctx.db
            .query("tasks")
            .withIndex("by_user_and_goal", (q) => q.eq("userId", userId).eq("goalId", args.goalId))
            .take(MAX_TASKS_PER_USER);
        const { now } = ctx;

        await Promise.all(tasks.map((task) => patchRow(ctx.db, "tasks", task, { goalId: undefined, stuckCheckAt: firstStuckCheckAt(now), updatedAt: now })));
        await noteShardDue(ctx, firstStuckCheckAt(now), userId);
        await ctx.db.delete("goals", args.goalId);

        ctx.log.event("tasks.delete_goal", { detachedTaskCount: tasks.length, goalId: args.goalId });

        return null;
    });

// ─── Tasks ───────────────────────────────────────────────────────────────────

export const createTask = authMutation
    .use(rateLimit("tasks/create"))
    .input({
        codingAgent: v.optional(vCodingAgentAssignment),
        // An agent on one of the caller's own computers, from their own sign-in alone; `null` removes it, absent keeps the task's own.
        computerAgent: v.optional(v.union(vTaskComputerAgentInput, v.null())),
        cronExpression: v.optional(v.string().max(MAX_LENGTH.short)),
        dependsOn: v.array(v.id("tasks")),
        goalId: v.optional(v.id("goals")),
        instructions: v.string().max(MAX_LENGTH.document),
        maxRepairRounds: v.optional(v.number()),
        model: v.optional(v.string().max(MAX_LENGTH.short)),
        parentTaskId: v.optional(v.id("tasks")),
        // A task that repeats only: looks at these sources at each slot and runs only when one changed; `null` removes the check.
        precheck: v.optional(v.union(vPrecheckInput, v.null())),
        projectId: v.optional(v.id("projects")),
        reasoningEffort: v.optional(v.number()),
        runDestination: v.optional(vTaskRunDestination),
        scope: v.optional(v.union(vTaskScope, v.null())),
        skillId: v.optional(v.id("skills")),
        successCriteria: v.optional(v.string().max(MAX_LENGTH.text)),
        // The zone the cron is read in (UTC when absent), or `timezoneMode: "follow"` for the caller's own.
        timezone: v.optional(v.string().max(MAX_LENGTH.short)),
        timezoneMode: v.optional(vTimeZoneMode),
        title: v.string().max(MAX_LENGTH.long),
        // In place of `cronExpression`: repeats this many minutes after each run ends. Absent keeps the task's own; `null` removes it.
        waitAfterRunMinutes: v.optional(v.union(v.number(), v.null())),
    })
    .output(v.object({ taskId: v.id("tasks") }))
    .mutation(async ({ args, ctx }) => {
        if (args.computerAgent) {
            await requireOwnSignIn(ctx);
        }

        const organizationId = await taskOrganizationOf(ctx, ctx.user.userId);
        const { recurring, taskId } = await insertTask(
            ctx,
            { now: ctx.now, organizationId, ...(args.computerAgent && { ownSignIn: true as const }), userId: ctx.user.userId },
            args,
        );

        ctx.log.event("tasks.create_task", { recurring, taskId });

        return { taskId };
    });

/**
 * Replaces a task's definition. Refused while it is queued or running — the run would not see the change — and, for a caller that names the
 * version it read, once the task is another: it would undo what was changed since, and start a schedule that was paused since.
 */
export const updateTask = authMutation
    .use(rateLimit("tasks/update"))
    .input({
        codingAgent: v.optional(vCodingAgentAssignment),
        // An agent on one of the caller's own computers, from their own sign-in alone; `null` removes it, absent keeps the task's own.
        computerAgent: v.optional(v.union(vTaskComputerAgentInput, v.null())),
        cronExpression: v.optional(v.string().max(MAX_LENGTH.short)),
        dependsOn: v.array(v.id("tasks")),
        goalId: v.optional(v.id("goals")),
        instructions: v.string().max(MAX_LENGTH.document),
        maxRepairRounds: v.optional(v.number()),
        model: v.optional(v.string().max(MAX_LENGTH.short)),
        parentTaskId: v.optional(v.id("tasks")),
        // A task that repeats only: looks at these sources at each slot and runs only when one changed; `null` removes the check.
        precheck: v.optional(v.union(vPrecheckInput, v.null())),
        projectId: v.optional(v.id("projects")),
        reasoningEffort: v.optional(v.number()),
        // The version the edit was made on (`getTaskBoard`). Absent: saved over whatever is there.
        revision: v.optional(v.string().max(MAX_LENGTH.short)),
        runDestination: v.optional(vTaskRunDestination),
        scope: v.optional(v.union(vTaskScope, v.null())),
        skillId: v.optional(v.id("skills")),
        successCriteria: v.optional(v.string().max(MAX_LENGTH.text)),
        taskId: v.id("tasks"),
        // Both absent keep the stored zone, unlike the other fields: a client that does not send them must not move the schedule.
        timezone: v.optional(v.string().max(MAX_LENGTH.short)),
        timezoneMode: v.optional(vTimeZoneMode),
        title: v.string().max(MAX_LENGTH.long),
        // In place of `cronExpression`: repeats this many minutes after each run ends. Absent keeps the task's own; `null` removes it.
        waitAfterRunMinutes: v.optional(v.union(v.number(), v.null())),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const task = await requireOwnedTask(ctx, args.taskId, userId);

        if (task.computerAgent || args.computerAgent) {
            await requireOwnSignIn(ctx);
        }

        if (task.status === "queued" || task.status === "running") {
            throw new LunoraError("CONFLICT", "Cancel the running task before editing it");
        }

        requireCurrentRevision("task", args.revision, await taskRevision(task));

        const tasks = await loadUserTasks(ctx, userId);
        // The task keeps the organization it was created under, so an edit from another space cannot move its skill scope or
        // its cap. A skill is authorized against that organization only while the editor is still a member, as a run checks it.
        const membership = task.organizationId ? await getMemberByOrganizationAndUser(ctx, task.organizationId, userId, "primary") : null;
        const skillOrganizationId = membership ? (task.organizationId ?? undefined) : undefined;
        const definition = await resolveDefinition(ctx, { organizationId: skillOrganizationId, userId }, args, tasks, args.taskId);
        const { now } = ctx;

        // Giving a task the assistant made its schedule back puts it in force again, which takes one of the person's places for them.
        if (task.createdBy === "agent" && task.recurring !== true && definition.recurring === true) {
            await assertAgentFollowUpPlace(ctx, userId);
        }

        // The cron and the zone it is read in, together: another zone is another schedule. The wait after a run has no zone.
        const sameSchedule =
            definition.recurring &&
            definition.cronExpression === task.cronExpression &&
            definition.waitAfterRunMinutes === task.waitAfterRunMinutes &&
            resolveTimeZone(definition.timezone) === resolveTimeZone(task.timezone);
        // Keep the pending firing unless the schedule itself changed.
        const nextRunAt = sameSchedule && task.nextRunAt ? task.nextRunAt : firstStart(definition, now);

        // What the model gate judges against and what a run given a change was asked: another one is judged, and looked at, afresh.
        const isPurposeChanged = (["goalId", "instructions", "model", "projectId", "skillId", "successCriteria", "title"] as const).some(
            (key) => (definition[key] ?? undefined) !== (task[key] ?? undefined),
        );

        await patchById(ctx.db, "tasks", args.taskId, {
            ...editedCheck(task, definition.precheck, { isPurposeChanged, sameSchedule }),
            codingAgent: definition.codingAgent,
            computerAgent: definition.computerAgent,
            computerWait: undefined,
            cronExpression: definition.cronExpression,
            // A task that is no longer recurring, or is now worked by a coding agent, is not offered the setting: it goes.
            deliverTo: isAnnouncedTask(definition) ? task.deliverTo : undefined,
            dependsOn: definition.dependsOn,
            goalId: definition.goalId,
            instructions: definition.instructions,
            // A skip recorded under a schedule that is gone or changed no longer describes this task.
            lastSkipNote: sameSchedule ? task.lastSkipNote : undefined,
            lastSkippedAt: sameSchedule ? task.lastSkippedAt : undefined,
            lastSkipReason: sameSchedule ? task.lastSkipReason : undefined,
            maxRepairRounds: definition.maxRepairRounds,
            model: definition.model,
            nextRunAt,
            organizationId: task.organizationId ?? undefined,
            parentTaskId: definition.parentTaskId,
            projectId: definition.projectId,
            reasoningEffort: definition.reasoningEffort,
            recurring: definition.recurring,
            runDestination: definition.runDestination,
            runStreak: undefined,
            // Saving starts a paused schedule again (`nextRunAt` above), so what kept it from starting is counted and told afresh.
            schedulePaused: undefined,
            scope: definition.scope,
            skillId: definition.skillId,
            stuckCheckAt: firstStuckCheckAt(now),
            successCriteria: definition.successCriteria,
            timezone: definition.timezone,
            timezoneMode: definition.timezoneMode,
            title: definition.title,
            updatedAt: now,
            waitAfterRunMinutes: definition.waitAfterRunMinutes,
        });

        // An edit restarts the stuck clock, so an idle shard must wake for the new check.
        await noteShardDue(ctx, firstStuckCheckAt(now), userId);

        if (nextRunAt !== undefined) {
            await noteShardDue(ctx, nextRunAt, userId);
        }

        // Dropping the dependency it was waiting on lets a blocked task go.
        if (task.status === "blocked" && areDependenciesDone(definition.dependsOn, statusMap(tasks))) {
            await queueCycle(ctx, task, "dependency", now);
        }

        ctx.log.event("tasks.update_task", { recurring: definition.recurring, taskId: args.taskId });

        return null;
    });

/**
 * Deletes a task and its run history. Dependents lose the edge — and a blocked
 * one this was the last thing holding back is queued, since a dependency that no
 * longer exists cannot be waited on. Subtasks become top-level.
 */
export const deleteTask = authMutation
    .use(rateLimit("tasks/delete"))
    .input({ taskId: v.id("tasks") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const task = await requireOwnedTask(ctx, args.taskId, userId);
        const { now } = ctx;

        // Before its rows go: the agent on the computer must not work on for a task that is gone. Its chat stays, with what it did until then.
        await stopComputerRound(ctx, await liveComputerTurn(ctx, task));

        // The task goes now, and what it owns in pages: the first here, the rest by a job that schedules itself while rows are left.
        const done = await deleteRowsOfTask(ctx, task._id);

        await ctx.db.delete("tasks", task._id);

        if (!done) {
            await ctx.scheduler.runAfter(0, internal.tasks.gdpr.eraseDeletedTaskRows, { taskId: task._id });
        }

        const remaining = await loadUserTasks(ctx, userId);
        const tasks = remaining.filter((other) => other._id !== task._id);
        const statusById = statusMap(tasks);

        for (const other of tasks) {
            const patch: { dependsOn?: Id<"tasks">[]; parentTaskId?: undefined } = {};

            if (other.dependsOn.includes(task._id)) {
                patch.dependsOn = other.dependsOn.filter((id) => id !== task._id);
            }

            if (other.parentTaskId === task._id) {
                patch.parentTaskId = undefined;
            }

            if (Object.keys(patch).length === 0) {
                continue;
            }

            await patchRow(ctx.db, "tasks", other, { ...patch, stuckCheckAt: firstStuckCheckAt(now), updatedAt: now });
            await noteShardDue(ctx, firstStuckCheckAt(now), other.userId);

            if (patch.dependsOn && other.status === "blocked" && areDependenciesDone(patch.dependsOn, statusById)) {
                await queueCycle(ctx, other, "dependency", now);
            }
        }

        ctx.log.event("tasks.delete_task", { restDeferred: !done, taskId: task._id });

        return null;
    });

/** Starts a task: queued when its dependencies are done, blocked until they are. */
export const runTask = authMutation
    .use(rateLimit("tasks/run"))
    .input({ taskId: v.id("tasks") })
    .output(v.from(vRunResult))
    .mutation(async ({ args, ctx }): Promise<Infer<typeof vRunResult>> => {
        const { userId } = ctx.user;
        const task = await requireOwnedTask(ctx, args.taskId, userId);

        if (task.computerAgent) {
            await requireOwnSignIn(ctx);
        }

        await requireTaskAccount(ctx, userId);

        if (ALREADY_STARTED.has(task.status)) {
            return { status: task.status };
        }

        if (task.status === "needs_review") {
            throw new LunoraError("CONFLICT", "This task is waiting for your review");
        }

        const { now } = ctx;

        // A manual run starts clean; a reviewer's note belongs to "retry with note".
        await patchById(ctx.db, "tasks", task._id, { reviewNote: undefined });

        await assertNotPaused(ctx, { userId });

        const landed = await startTask(ctx, task, "manual", statusMap(await loadUserTasks(ctx, userId)), now);

        if (!landed) {
            throw new LunoraError("CONFLICT", "This task cannot be started right now");
        }

        ctx.log.event("tasks.run_task", { status: landed, taskId: task._id });

        return { status: landed };
    });

/** Turns a paused schedule back on: the person says that what kept its runs from starting is dealt with. Repeating it changes nothing. */
export const resumeTaskSchedule = authMutation
    .use(rateLimit("tasks/update"))
    .input({ taskId: v.id("tasks") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const task = await requireOwnedTask(ctx, args.taskId, userId);

        if (task.computerAgent) {
            await requireOwnSignIn(ctx);
        }

        if (!task.schedulePaused) {
            return null;
        }

        const nextRunAt = firstStart(task, ctx.now);

        if (nextRunAt === undefined) {
            throw new LunoraError("BAD_REQUEST", "This schedule has no next run. Edit the task and choose another one.");
        }

        await patchById(ctx.db, "tasks", task._id, {
            nextRunAt,
            runStreak: undefined,
            schedulePaused: undefined,
            // The pause took it from the sweep for stuck tasks; a failed task that runs again is watched again.
            ...(task.status === "failed" && { stuckCheckAt: firstStuckCheckAt(ctx.now) }),
        });
        await noteShardDue(ctx, nextRunAt, userId);

        ctx.log.event("tasks.resume_task_schedule", { taskId: task._id });

        return null;
    });

/** Stops a queued, blocked or running task. A round already in flight finishes in the background and is recorded as cancelled. */
export const cancelTask = authMutation
    .use(rateLimit("tasks/update"))
    .input({ taskId: v.id("tasks") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const task = await requireOwnedTask(ctx, args.taskId, ctx.user.userId);

        if (!canTransition(task.status, "todo")) {
            throw new LunoraError("CONFLICT", "Only a queued, blocked or running task can be cancelled");
        }

        const turn = await liveComputerTurn(ctx, task);

        await patchById(ctx.db, "tasks", task._id, {
            ...RELEASED_CHECK,
            ...(await nextWait(ctx, task, ctx.now)),
            activeCycle: undefined,
            status: "todo",
            updatedAt: ctx.now,
        });
        // After the task let go of the round, which then ends as cancelled and changes nothing more about it.
        await stopComputerRound(ctx, turn);

        ctx.log.event("tasks.cancel_task", { taskId: task._id });

        return null;
    });

/**
 * A review decision (reject or retry) on `task` ends the wait of the blocked tasks that depend on it. Their stuck clock
 * restarts here, so the time spent awaiting the owner's decision is not counted as idle time (`tasks/AGENTS.md`).
 */
const restartDependentsClock = async (ctx: MutationCtx, task: Doc<"tasks">, now: number): Promise<void> => {
    const owned = await loadUserTasks(ctx, task.userId);
    const dependents = owned.filter((other) => other.status === "blocked" && other.dependsOn.includes(task._id));

    for (const dependent of dependents) {
        await patchRow(ctx.db, "tasks", dependent, { stuckCheckAt: firstStuckCheckAt(now), updatedAt: now });
        await noteShardDue(ctx, firstStuckCheckAt(now), dependent.userId);
    }
};

/**
 * The human in the loop, for a task the verifier would not pass:
 * approve (done — and dependents unblock), reject (failed), or retry with a
 * note the next run is given.
 */
export const reviewTask = authMutation
    .use(rateLimit("tasks/run"))
    .input({
        decision: v.union(v.literal("approve"), v.literal("reject"), v.literal("retry")),
        note: v.optional(v.string().max(MAX_LENGTH.long)),
        taskId: v.id("tasks"),
    })
    .output(v.from(vRunResult))
    .mutation(async ({ args, ctx }): Promise<Infer<typeof vRunResult>> => {
        const { userId } = ctx.user;
        const task = await requireOwnedTask(ctx, args.taskId, userId);

        if (task.status !== "needs_review") {
            throw new LunoraError("CONFLICT", "This task is not waiting for review");
        }

        const { now } = ctx;

        if (args.decision === "approve") {
            await patchById(ctx.db, "tasks", task._id, {
                ...committedCheck(task, now),
                // The person's decision ends the run they were asked about, so the wait counts from it.
                ...(await nextWait(ctx, task, now)),
                lastError: undefined,
                reviewNote: undefined,
                status: "done",
                updatedAt: now,
            });
            await promoteDependents(ctx, { ...task, status: "done" }, now);

            ctx.log.event("tasks.review_task", { decision: args.decision, taskId: task._id });

            return { status: "done" };
        }

        if (args.decision === "reject") {
            await patchById(ctx.db, "tasks", task._id, {
                ...RELEASED_CHECK,
                ...(await nextWait(ctx, task, now)),
                lastError: "Rejected in review",
                status: "failed",
                stuckCheckAt: firstStuckCheckAt(now),
                updatedAt: now,
            });
            await noteShardDue(ctx, firstStuckCheckAt(now), task.userId);

            await restartDependentsClock(ctx, task, now);

            ctx.log.event("tasks.review_task", { decision: args.decision, taskId: task._id });

            return { status: "failed" };
        }

        // One that was given to a computer while it waited for a review.
        if (task.computerAgent) {
            await requireOwnSignIn(ctx);
        }

        await requireTaskAccount(ctx, userId);

        const reviewNote = optionalText(args.note, TASK_NOTE_MAX, "Note");

        await patchById(ctx.db, "tasks", task._id, { reviewNote });

        await assertNotPaused(ctx, { userId });

        const landed = await startTask(ctx, task, "retry", statusMap(await loadUserTasks(ctx, userId)), now);

        await restartDependentsClock(ctx, task, now);

        ctx.log.event("tasks.review_task", { decision: args.decision, taskId: task._id });

        return { status: (landed ?? task.status) satisfies TaskStatus };
    });
