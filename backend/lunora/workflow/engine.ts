/**
 * A workflow run as rows, not as a loop: it survives a restart between any two steps, and no request holds it open.
 *
 * - `startRun` writes the run and one `pending` row per step; {@link advanceRun} then settles everything that needs no job, in
 *   graph order: it skips the side a branch did not take, runs the steps that only rearrange data, and makes a step whose inputs
 *   are there `ready` with a job on the jobs queue.
 * - The job (`run-step.ts`) claims its step: `ready` to `running`, once, under a fresh `claimId`. Only that claim may finish the
 *   step, so a redelivered job does nothing and a step's paid call is made at most once per row.
 * - Finishing a step advances the run in the same transaction.
 * - A step that waits for a person or a time is `waiting` and holds no worker; an answer or the sweep ends it.
 * - {@link sweepRuns} covers what a crash leaves: a `ready` step whose job was lost is sent again, a `running` step whose worker
 *   died is failed (it is never run again: it may have paid), and a run past its lifetime is failed.
 *
 * One person has at most `MAX_ACTIVE_RUNS` open runs; a further one is `pending` and starts when one ends. A step over a limit
 * (`limits.ts`) stays `ready` and is sent again when a step ends.
 *
 * A run is failed by its first failed step; steps already running then finish and keep their results, and nothing new starts. The
 * same holds for a cancel, which stays `cancelling` until they have.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { LEFT_ORGANIZATION_MESSAGE } from "../auth/lib/organization-policy";
import { pauseScopeOf } from "../chat/lib/pause-scope";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { enqueueJob } from "../lib/job-queue";
import { JOB_DISPATCH_TIMEOUT_MS } from "../lib/job-queue-config";
import { withoutUndefined } from "../lib/patch";
import { noteShardDue } from "../lib/shard-housekeeping";
import { redactSecrets } from "../lib/secret-redaction";
import { ownedStorageRefsInUrlFields, signOwnedUrlFieldsForDisplay } from "../lib/stored-url-fields";
import { MAX_LENGTH } from "../lib/validators";
import { notifyQuietly } from "../notifications/notify";
import { accountClosure } from "../organization-security/access-rows";
import { ACCOUNT_CLOSED_MESSAGE, chargeRound, loadTaskAccount, refundRoundKeys, roundQuotaKeys, roundWindowEnds } from "../tasks/account";
import { accumulateUsage, createBranchRouter, createEmptyUsage, type ExecutionContext, getExecutionOrder, getLastOutput, getSourceNodes } from "./core";
import {
    contextOf,
    MAX_RUN_NODES,
    resultOf,
    type RunGraph,
    runInlineNode,
    runsInline,
    stepsFrom,
    type StepResult,
    type StepState,
    WAITING_TYPES,
} from "./graph";
import { MAX_ACTIVE_RUNS, MAX_QUEUED_RUNS, MAX_RUNNING_AGENT_STEPS, poolOf, UNKNOWN_POOL_LIMIT } from "./limits";
import { placeholderValues } from "./placeholder-values";
import { vRunOrigin, vTokenUsage } from "./validators";
import { answerOf, type AskStepData, MAX_ANSWER_LENGTH, MAX_CHOICE_LENGTH, questionOf, wakeTimeOf } from "./wait-shape";
import { cutText } from "../lib/cut-text";

type Execution = Doc<"workflowExecutions">;
type Step = Doc<"nodeExecutions">;

/** How long a run may take from its start. */
export const RUN_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
/** A queued step no job has claimed by now is sent again. */
export const RESEND_AFTER_MS = 5 * 60 * 1000;
/** Longer than a delivery may run, so a live step is never taken for a dead one. */
export const STEP_DEADLINE_MS = JOB_DISPATCH_TIMEOUT_MS + 2 * 60 * 1000;
/** A held step is looked at this rarely: the end of the pause sends it (`chat/pause-release.ts`), this only covers a lost release. */
const PAUSED_RECHECK_MS = 60 * 60 * 1000;
/** The most one step may hand on. With the most steps a run has, a transaction reads at most about 20 MB. */
const MAX_OUTPUT_BYTES = 200 * 1024;
/** What the output steps may come to together: a run is read, exported and answered to the API with its whole result. */
const MAX_RESULT_BYTES = 512 * 1024;
const MAX_STORED_PROMPT = 20_000;
/** Steps of one person that may wait at the same time, over all their runs. */
const MAX_WAITING_STEPS = 20;
const SWEEP_BATCH = 25;

export const STEP_MESSAGES = {
    anonymousAgent: "Create an account to run agent steps in a workflow.",
    dailyLimit: "You've reached your daily limit for unattended runs. Run the workflow again tomorrow.",
    failed: "A step failed",
    lost: "The step stopped responding and was abandoned.",
    outputTooLarge: "The step's result is too large to hand on. Make it return less.",
    resultTooLarge: "The run's results are too large together. Hand on less in its output steps.",
    runTooLong: "The run was still open after 7 days and was ended.",
    tooManyQueued: "Too many workflow runs are waiting to start already. Stop some of them first.",
    tooManyWaiting: "Too many workflow steps are waiting already. Answer or stop some of them first.",
    unanswered: "Nobody answered the question in time.",
} as const;

export const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength;

const OPEN_STATUSES = new Set<Step["status"]>(["pending", "ready", "running", "waiting"]);

const isOpen = (step: Pick<Step, "status">): boolean => OPEN_STATUSES.has(step.status);

const runLink = (execution: Execution): string => `/workflow/${execution.projectId}/runs/${execution._id}`;

/** Every step of a run: at most `MAX_RUN_NODES` rows. */
export const stepsOf = async (db: QueryCtx["db"], executionId: Id<"workflowExecutions">): Promise<Step[]> =>
    await db
        .query("nodeExecutions")
        .withIndex("by_execution_and_node", (q) => q.eq("executionId", executionId))
        .collect();

/** Sends a step's job. A send that fails is left to the sweep: the write that made the step ready must not be lost with it. */
const sendStep = async (step: Pick<Step, "executionId" | "nodeId">): Promise<void> => {
    try {
        await enqueueJob(internal.workflow.run_step.runWorkflowStep, { executionId: step.executionId, nodeId: step.nodeId });
    } catch (error) {
        console.warn(`[workflow] step ${step.nodeId} of run ${step.executionId} could not be queued; the sweep sends it again:`, error);
    }
};

/** Ends the run: the steps it never came to are cancelled, and running ones are left to finish. */
const endRun = async (
    ctx: MutationCtx,
    execution: Execution,
    steps: ReadonlyArray<Step>,
    end: { error?: string; status: "cancelled" | "failed" },
): Promise<void> => {
    for (const step of steps) {
        if (isOpen(step) && step.status !== "running") {
            await ctx.db.patch("nodeExecutions", step._id, { completedAt: ctx.now, status: "cancelled" });
        }
    }

    const totalUsage = usageOf(steps);

    if (end.status === "cancelled" && steps.some((step) => step.status === "running")) {
        await ctx.db.patch("workflowExecutions", execution._id, { status: "cancelling", totalUsage });

        return;
    }

    await ctx.db.patch("workflowExecutions", execution._id, withoutUndefined({ completedAt: ctx.now, error: end.error, status: end.status, totalUsage }));

    if (end.status === "failed") {
        await tellOwner(ctx, execution, "failure", end.error);
    }

    await startNextRun(ctx, execution.userId); // secret-scanner:allow an id, read with the name of the set below as a password
};

const PASSING_FAILURES: ReadonlySet<string> = new Set([
    ACCOUNT_CLOSED_MESSAGE,
    STEP_MESSAGES.dailyLimit,
    STEP_MESSAGES.lost,
    STEP_MESSAGES.runTooLong,
    STEP_MESSAGES.tooManyWaiting,
    STEP_MESSAGES.unanswered,
]);

/** A run a trigger started has nobody looking at it, so its owner is told how it ended. */
const tellOwner = async (ctx: MutationCtx, execution: Execution, outcome: "failure" | "success", error?: string): Promise<void> => {
    if (execution.origin !== "event" && execution.origin !== "schedule" && execution.origin !== "webhook") {
        return;
    }

    if (execution.triggerId) {
        await ctx.scheduler.runAfter(0, internal.triggers.functions.settleWorkflowRun, {
            // A lost worker, a suspended account, a spent limit and a question nobody answered say nothing about the workflow itself.
            counts: error === undefined || !PASSING_FAILURES.has(error),
            ...(error !== undefined && { error }),
            startedAt: execution.startedAt ?? execution._creationTime,
            status: outcome === "success" ? "completed" : "failed",
            triggerId: execution.triggerId,
            workflowExecutionId: execution._id,
        });
    }

    const project = await ctx.db.projects.findFirst({ where: { _id: execution.projectId } });

    await notifyQuietly(ctx, {
        dedupeKey: `workflow-run:${execution._id}`,
        link: runLink(execution),
        outcome,
        title: project?.title ?? "Workflow",
        type: "trigger",
        userId: execution.userId,
    });
};

const activeRunsOf = async (ctx: MutationCtx, userId: string): Promise<number> => {
    const runs = await Promise.all(
        (["running", "cancelling"] as const).map(
            async (status) =>
                await ctx.db
                    .query("workflowExecutions")
                    .withIndex("by_user_and_status", (q) => q.eq("userId", userId).eq("status", status))
                    .take(MAX_ACTIVE_RUNS),
        ),
    );

    return runs.flat().length;
};

/** The runs waiting for a place, oldest first. */
const queuedRunsOf = async (ctx: MutationCtx, userId: string, limit: number): Promise<Execution[]> =>
    await ctx.db
        .query("workflowExecutions")
        .withIndex("by_user_and_status", (q) => q.eq("userId", userId).eq("status", "pending"))
        .order("asc")
        .take(limit);

/** Waiting runs one look takes, and how many looks one call makes, on its way to a run that may start: each run of a deleted workflow is cancelled where it stands. */
const GONE_PROJECT_LOOKAHEAD = 10;
const GONE_PROJECT_LOOKS = 5;

/** Gives a free place to the run that has waited longest, other than one whose workflow was deleted while it waited: that one starts nothing. */
const startNextRun = async (ctx: MutationCtx, userId: string): Promise<void> => {
    if ((await activeRunsOf(ctx, userId)) >= MAX_ACTIVE_RUNS) {
        return;
    }

    for (let look = 0; look < GONE_PROJECT_LOOKS; look += 1) {
        const queued = await queuedRunsOf(ctx, userId, GONE_PROJECT_LOOKAHEAD);

        for (const next of queued) {
            if ((await ctx.db.projects.findFirst({ where: { _id: next.projectId } })) === null) {
                await ctx.db.patch("workflowExecutions", next._id, { completedAt: ctx.now, status: "cancelled" });

                continue;
            }

            await ctx.db.patch("workflowExecutions", next._id, { deadlineAt: ctx.now + RUN_LIFETIME_MS, startedAt: ctx.now, status: "running" });
            await advanceRun(ctx, next._id);

            return;
        }

        if (queued.length < GONE_PROJECT_LOOKAHEAD) {
            return;
        }
    }
};

/**
 * Stops a run whose workflow was deleted, before its rows go (`gdpr.ts`): the steps it never came to are cancelled, a run that is still
 * going ends, and no run waiting for a place starts in its place. Running steps are left to finish; their result finds no run and is dropped.
 */
export const stopRunOfDeletedWorkflow = async (ctx: MutationCtx, execution: Doc<"workflowExecutions">): Promise<void> => {
    if (execution.status === "pending" || execution.status === "running") {
        await endRun(ctx, execution, await stepsOf(ctx.db, execution._id), { status: "cancelled" });
    }
};

const usageOf = (steps: ReadonlyArray<Pick<Step, "usage">>) => {
    const total = createEmptyUsage();

    for (const step of steps) {
        accumulateUsage(total, step.usage);
    }

    return total;
};

/** What a finished step's row says, from the result its executor answered. */
const finishedPatch = async (ctx: MutationCtx, execution: Execution, result: StepResult) => {
    // Signed URLs are stored as references and only for storage the run's owner owns; they are signed again on every read.
    const output: unknown = result.success ? await ownedStorageRefsInUrlFields(ctx, execution.userId, result.output) : undefined;
    const tooLarge = output !== undefined && bytesOf(output) > MAX_OUTPUT_BYTES;
    const succeeded = result.success && !tooLarge;
    const failure = tooLarge ? STEP_MESSAGES.outputTooLarge : (result.error ?? STEP_MESSAGES.failed);

    return withoutUndefined({
        branchId: result.branchId,
        completedAt: ctx.now,
        error: succeeded ? undefined : failure,
        output: succeeded ? output : undefined,
        status: succeeded ? ("completed" as const) : ("failed" as const),
        usage: result.usage,
        variables: result.variables,
    });
};

/**
 * Moves a run on from the state its steps are in. One pass in graph order is enough: a step settled here is settled before any step
 * that reads it is looked at. Calling it again changes nothing.
 */
export const advanceRun = async (ctx: MutationCtx, executionId: Id<"workflowExecutions">): Promise<void> => {
    const execution = await ctx.db.get("workflowExecutions", executionId);

    if (!execution) {
        return;
    }

    const steps = await stepsOf(ctx.db, executionId);

    if (execution.status === "cancelling") {
        await endRun(ctx, execution, steps, { status: "cancelled" });

        return;
    }

    if (execution.status !== "running") {
        return;
    }

    const graph = execution.workflowSnapshot as RunGraph;
    const byNode = new Map(steps.map((step) => [step.nodeId, step]));
    const router = createBranchRouter(graph);
    const run = { graph, runId: executionId as string, variables: execution.variables };
    const ready: Step[] = [];

    const update = async (step: Step, patch: Partial<Step>): Promise<void> => {
        await ctx.db.patch("nodeExecutions", step._id, patch as never);
        byNode.set(step.nodeId, { ...step, ...patch });
    };

    for (const nodeId of getExecutionOrder(graph.nodes, graph.edges)) {
        const step = byNode.get(nodeId);
        const node = graph.nodes.find((candidate) => candidate.id === nodeId);

        if (!step || !node) {
            continue;
        }

        const skipped = router.isSkipped(nodeId);

        if (step.status === "pending" && skipped) {
            await update(step, { completedAt: ctx.now, status: "skipped" });
        } else if (step.status === "pending" && getSourceNodes(nodeId, graph.edges).every((source) => isSettled(byNode.get(source)))) {
            if (runsInline(node)) {
                await update(step, {
                    startedAt: ctx.now,
                    ...(await finishedPatch(ctx, execution, inlineResult(run, await readableBy(ctx, execution, byNode, node), node, execution.inputs))),
                });
            } else if (WAITING_TYPES.has(node.type)) {
                await update(step, await beginWait(ctx, execution, step, node, contextOf(run, byNode, nodeId)));
            } else {
                await update(step, { dueAt: ctx.now + RESEND_AFTER_MS, status: "ready" });
                ready.push(step);
            }
        }

        const settled = byNode.get(nodeId);

        if (settled?.branchId !== undefined) {
            router.choose(nodeId, settled.branchId);
        }

        if (settled?.status === "failed") {
            await endRun(ctx, execution, [...byNode.values()], { error: settled.error, status: "failed" });

            return;
        }
    }

    const current = [...byNode.values()];

    if (current.every((step) => !isOpen(step))) {
        const result = resultOf(graph, byNode as ReadonlyMap<string, StepState>);

        if (bytesOf(result) > MAX_RESULT_BYTES) {
            await endRun(ctx, execution, current, { error: STEP_MESSAGES.resultTooLarge, status: "failed" });

            return;
        }

        await ctx.db.patch("workflowExecutions", executionId, {
            completedAt: ctx.now,
            result,
            status: "completed",
            totalUsage: usageOf(current),
        });
        await tellOwner(ctx, execution, "success");
        await startNextRun(ctx, execution.userId);

        return;
    }

    for (const step of ready) {
        await sendStep(step);
    }

    if (ready.length > 0) {
        await noteShardDue(ctx, ctx.now + RESEND_AFTER_MS, execution.userId);
    }
};

/**
 * What a step that waits becomes: `waiting` until its time, or finished at once when its time has passed. The run's own lifetime
 * stands still meanwhile, or a week's question would end the run that asks it.
 */
const beginWait = async (
    ctx: MutationCtx,
    execution: Execution,
    step: Step,
    node: RunGraph["nodes"][number],
    context: ExecutionContext,
): Promise<Partial<Step>> => {
    const asked = node.type === "ask" ? questionOf(node.data, placeholderValues(context, execution.inputs), ctx.now) : undefined;
    const wake = asked?.ok ? { ok: true as const, value: asked.value.dueAt } : (asked ?? wakeTimeOf(node.data, ctx.now));
    const failed = (error: string): Partial<Step> => {
        return { completedAt: ctx.now, error, startedAt: ctx.now, status: "failed" };
    };

    if (!wake.ok) {
        return failed(wake.error);
    }

    if (wake.value <= ctx.now) {
        return { startedAt: ctx.now, ...(await finishedPatch(ctx, execution, { output: getLastOutput(context), success: true })) };
    }

    const waiting = await ctx.db
        .query("nodeExecutions")
        .withIndex("by_status_and_dueAt", (q) => q.eq("status", "waiting"))
        .take(MAX_WAITING_STEPS);

    if (waiting.length >= MAX_WAITING_STEPS) {
        return failed(STEP_MESSAGES.tooManyWaiting);
    }

    // Read again: another step of this pass may have moved it already.
    const current = await ctx.db.get("workflowExecutions", execution._id);

    await ctx.db.patch("workflowExecutions", execution._id, { deadlineAt: (current?.deadlineAt ?? ctx.now + RUN_LIFETIME_MS) + wake.value - ctx.now });
    await noteShardDue(ctx, wake.value, execution.userId);

    if (asked?.ok) {
        // Neither the question nor the workflow's name: a notice is shown on a lock screen.
        await notifyQuietly(ctx, {
            dedupeKey: `workflow-question:${step._id}`,
            link: runLink(execution),
            title: "Workflow",
            type: "ask_user",
            userId: execution.userId,
        });
    }

    return { dueAt: wake.value, startedAt: ctx.now, status: "waiting", ...(asked?.ok && { question: asked.value.question }) };
};

const isSettled = (step: Step | undefined): boolean => step?.status === "completed" || step?.status === "skipped";

/**
 * The results a step that runs in the transaction reads. A template writes them into a text, where a stored reference would never be
 * signed again, so it gets the links a worker step gets.
 */
const readableBy = async (
    ctx: MutationCtx,
    execution: Execution,
    states: ReadonlyMap<string, Step>,
    node: RunGraph["nodes"][number],
): Promise<ReadonlyMap<string, StepState>> => {
    if (node.type !== "text" || node.data.mode === "input") {
        return states as ReadonlyMap<string, StepState>;
    }

    const signed = await Promise.all(
        [...states].map(async ([id, step]) => [id, { ...step, output: await signOwnedUrlFieldsForDisplay(ctx, execution.userId, step.output) }] as const),
    );

    return new Map(signed) as ReadonlyMap<string, StepState>;
};

/** A step that runs in the transaction. One that throws has failed, like one that says so. */
const inlineResult = (
    run: Parameters<typeof contextOf>[0],
    states: ReadonlyMap<string, StepState>,
    node: RunGraph["nodes"][number],
    inputs: Record<string, unknown> | undefined,
): StepResult => {
    try {
        return runInlineNode(node, contextOf(run, states, node.id), inputs);
    } catch (error) {
        return { error: error instanceof Error ? error.message : STEP_MESSAGES.failed, success: false };
    }
};

/** The finished steps a repeated run takes over: all but the steps it works again. Their usage stays with the run that paid it. */
const keptSteps = async (
    ctx: MutationCtx,
    userId: string,
    graph: RunGraph,
    repeat: { executionId: Id<"workflowExecutions">; nodeId: string; output?: unknown },
): Promise<Map<string, Partial<Step>>> => {
    const again = stepsFrom(repeat.nodeId, graph.edges);
    const kept = new Map<string, Partial<Step>>();

    const earlier = await stepsOf(ctx.db, repeat.executionId);

    for (const step of earlier) {
        if (again.has(step.nodeId) || !isSettled(step)) {
            continue;
        }

        const { branchId, output, status, variables } = step;

        kept.set(step.nodeId, withoutUndefined({ branchId, completedAt: ctx.now, output, status, variables }));
    }

    if (repeat.output !== undefined) {
        kept.set(repeat.nodeId, {
            completedAt: ctx.now,
            output: await ownedStorageRefsInUrlFields(ctx, userId, repeat.output),
            status: "completed",
        });
    }

    return kept;
};

/** Writes a run over `graph` and starts it. The caller has checked who may run it and that it can run (`launch.ts`). */
export const startRun = internalMutation
    .input({
        graph: v.any(),
        inputs: v.optional(v.record(v.string(), v.any())),
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        origin: vRunOrigin,
        projectId: v.id("projects"),
        /** Take over the results of an earlier run of the same graph, and work again from one step; with `output`, from the steps after it. */
        repeat: v.optional(v.object({ executionId: v.id("workflowExecutions"), nodeId: v.string().max(MAX_LENGTH.id), output: v.optional(v.any()) })),
        triggerId: v.optional(v.id("triggers")),
        userId: v.string().max(MAX_LENGTH.id),
        variables: v.optional(v.record(v.string(), v.string())),
    })
    .output(v.id("workflowExecutions"))
    .mutation(async ({ args, ctx }) => {
        const { inputs, organizationId, origin, projectId, repeat, triggerId, userId, variables } = args;

        // The launch read the workflow's graph in a query of its own: a delete that ran since took the workflow's rows (`gdpr.ts`), and a run
        // started now would stay until the account is erased.
        if ((await ctx.db.projects.findFirst({ where: { _id: projectId } })) === null) {
            throw new LunoraError("NOT_FOUND", "This workflow was deleted");
        }

        const graph = (await ownedStorageRefsInUrlFields(ctx, userId, args.graph)) as RunGraph;
        const active = await activeRunsOf(ctx, userId);
        const queued = active < MAX_ACTIVE_RUNS ? [] : await queuedRunsOf(ctx, userId, MAX_QUEUED_RUNS);

        if (queued.length >= MAX_QUEUED_RUNS) {
            throw new LunoraError("TOO_MANY_REQUESTS", STEP_MESSAGES.tooManyQueued);
        }

        const starts = active < MAX_ACTIVE_RUNS;
        // A run repeated from one a stranger's data started still holds that data, whoever repeats it.
        const earlier = repeat ? await ctx.db.get("workflowExecutions", repeat.executionId) : null;
        const untrustedInputs = origin === "webhook" || origin === "event" || earlier?.untrustedInputs === true;
        const executionId = (await ctx.db.insert("workflowExecutions", {
            origin,
            projectId,
            status: starts ? "running" : "pending",
            ...(starts && { deadlineAt: ctx.now + RUN_LIFETIME_MS, startedAt: ctx.now }),
            userId,
            workflowSnapshot: graph,
            ...(inputs && { inputs }),
            ...(triggerId && { triggerId }),
            ...(untrustedInputs && { untrustedInputs }),
            ...(repeat && { repeatOf: { executionId: repeat.executionId, nodeId: repeat.nodeId } }),
            ...(organizationId && { organizationId }),
            ...(variables && { variables }),
        })) as Id<"workflowExecutions">;

        const kept = repeat ? await keptSteps(ctx, userId, graph, repeat) : new Map<string, Partial<Step>>();

        for (const node of graph.nodes) {
            const pool = poolOf(node.data);

            await ctx.db.insert("nodeExecutions", {
                executionId,
                nodeId: node.id,
                nodeType: node.type,
                status: "pending",
                userId,
                ...(pool && { pool }),
                ...kept.get(node.id),
            });
        }

        await advanceRun(ctx, executionId);

        return executionId;
    });

const readStep = async (db: QueryCtx["db"], executionId: Id<"workflowExecutions">, nodeId: string): Promise<Step | null> =>
    await db
        .query("nodeExecutions")
        .withIndex("by_execution_and_node", (q) => q.eq("executionId", executionId).eq("nodeId", nodeId))
        .first();

/** One agent step costs what a task's round does: a unit of the daily messages and one of the daily unattended runs (`tasks/account.ts`). */
const chargeAgentStep = async (ctx: MutationCtx, userId: string): Promise<{ keys: string[]; windowEnds: number[] } | { refusal: string }> => {
    const account = await loadTaskAccount(ctx, userId);

    if (!account || account.isAnonymous) {
        return { refusal: STEP_MESSAGES.anonymousAgent };
    }

    if (!(await chargeRound(ctx, userId, account))) {
        return { refusal: STEP_MESSAGES.dailyLimit };
    }

    const keys = roundQuotaKeys(account);

    return { keys, windowEnds: await roundWindowEnds(ctx, userId, keys) };
};

/** Whether as many steps already run as the person's limits allow beside `step`: agent steps together, and the shared limit it names. */
const isLimitFull = async (ctx: MutationCtx, step: Step, userId: string): Promise<boolean> => {
    const isAgent = step.nodeType === "agent";

    if (!isAgent && step.pool === undefined) {
        return false;
    }

    // Bounded by the active runs and the steps of each; a row does not carry its result while it runs.
    const rows = await ctx.db
        .query("nodeExecutions")
        .withIndex("by_status_and_dueAt", (q) => q.eq("status", "running"))
        .take(MAX_ACTIVE_RUNS * MAX_RUN_NODES);
    const running = rows.filter((other) => other.userId === userId);

    if (isAgent && running.filter((other) => other.nodeType === "agent").length >= MAX_RUNNING_AGENT_STEPS) {
        return true;
    }

    if (step.pool === undefined) {
        return false;
    }

    const pool = await ctx.db
        .query("workflowPools")
        .withIndex("by_user_and_name", (q) => q.eq("userId", userId).eq("name", step.pool!))
        .first();

    return running.filter((other) => other.pool === step.pool).length >= (pool?.limit ?? UNKNOWN_POOL_LIMIT);
};

/** A step ended, so a held one may fit now: the longest-held ones are sent, and hold again if they do not. */
const sendHeldSteps = async (ctx: MutationCtx): Promise<void> => {
    const ready = await ctx.db
        .query("nodeExecutions")
        .withIndex("by_status_and_dueAt", (q) => q.eq("status", "ready"))
        .take(SWEEP_BATCH * 2);

    let sent = 0;

    // Only ones that fit now: a step held by another limit must not take the place of one this end made room for.
    for (const step of ready) {
        if (step.held !== true || step.userId === undefined || (await isLimitFull(ctx, step, step.userId))) {
            continue;
        }

        await sendStep(step);
        sent += 1;

        if (sent >= MAX_RUNNING_AGENT_STEPS) {
            break;
        }
    }
};

/** Whether a claim still holds its step: an agent asks before each tool call, so one that was given up on does nothing more. */
export const holdsStep = internalQuery
    .input({ claimId: v.string(), executionId: v.id("workflowExecutions"), nodeId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args: { claimId, executionId, nodeId }, ctx }) => {
        const step = await readStep(ctx.db, executionId, nodeId);

        return step?.status === "running" && step.claimId === claimId;
    });

/** Notes on the step what its agent was asked and the chat it works in, as soon as there is one: a step that fails has them too. */
export const noteStepRun = internalMutation
    .input({
        claimId: v.string(),
        executionId: v.id("workflowExecutions"),
        nodeId: v.string().max(MAX_LENGTH.id),
        prompt: v.string(),
        threadId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .mutation(async ({ args: { claimId, executionId, nodeId, prompt, threadId }, ctx }) => {
        const step = await readStep(ctx.db, executionId, nodeId);

        if (step?.status === "running" && step.claimId === claimId) {
            await ctx.db.patch("nodeExecutions", step._id, { prompt: cutText(redactSecrets(prompt), MAX_STORED_PROMPT), threadId });
        }

        return null;
    });

/** Takes a step for one delivery of its job, or `null` when it is not this delivery's to run. */
export const claimStep = internalMutation
    .input({ executionId: v.id("workflowExecutions"), nodeId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.string(), v.null()))
    .mutation(async ({ args: { executionId, nodeId }, ctx }) => {
        const execution = await ctx.db.get("workflowExecutions", executionId);
        const step = await readStep(ctx.db, executionId, nodeId);

        if (execution?.status !== "running" || step?.status !== "ready" || (await isAccountDeletionUnderway(ctx, execution.userId))) {
            return null;
        }

        const closure = await accountClosure(ctx, execution.userId);

        // Held, not claimed: the end of the pause sends it again. An account a directory closed is about to be paused.
        if ((await pauseScopeOf(ctx, { userId: execution.userId })) !== undefined || closure === "directory") {
            await ctx.db.patch("nodeExecutions", step._id, { dueAt: ctx.now + PAUSED_RECHECK_MS });

            return null;
        }

        if (closure === "suspension") {
            await ctx.db.patch("nodeExecutions", step._id, { completedAt: ctx.now, error: ACCOUNT_CLOSED_MESSAGE, status: "failed" });
            await advanceRun(ctx, executionId);

            return null;
        }

        if (execution.organizationId && !(await getMemberByOrganizationAndUser(ctx, execution.organizationId, execution.userId, "primary"))) {
            await ctx.db.patch("nodeExecutions", step._id, { completedAt: ctx.now, error: LEFT_ORGANIZATION_MESSAGE, status: "failed" });
            await advanceRun(ctx, executionId);

            return null;
        }

        if (await isLimitFull(ctx, step, execution.userId)) {
            // Not a job lost, so the sweep need not hurry: the next step that ends sends this one (`sendHeldSteps`).
            await ctx.db.patch("nodeExecutions", step._id, { dueAt: ctx.now + RESEND_AFTER_MS, held: true });

            return null;
        }

        // Charged in the claim's own transaction, so a step is charged once however often its job is delivered.
        const charge = step.nodeType === "agent" ? await chargeAgentStep(ctx, execution.userId) : undefined;

        if (charge && "refusal" in charge) {
            await ctx.db.patch("nodeExecutions", step._id, { completedAt: ctx.now, error: charge.refusal, status: "failed" });
            await advanceRun(ctx, executionId);

            return null;
        }

        const claimId = crypto.randomUUID();
        const dueAt = ctx.now + STEP_DEADLINE_MS;

        await ctx.db.patch("nodeExecutions", step._id, { claimId, dueAt, held: false, startedAt: ctx.now, status: "running", ...(charge && { charge }) });
        await noteShardDue(ctx, dueAt, execution.userId);

        return claimId;
    });

/** What the claimed step runs on: its node and the results before it, with stored files signed for this delivery. */
export const readStepRun = internalQuery
    .input({ executionId: v.id("workflowExecutions"), nodeId: v.string().max(MAX_LENGTH.id) })
    .query(async ({ args: { executionId, nodeId }, ctx }) => {
        const execution = await ctx.db.get("workflowExecutions", executionId);

        if (!execution) {
            return null;
        }

        const { frames, organizationId, userId, variables } = execution;
        const steps = await stepsOf(ctx.db, executionId);
        const graph = await signOwnedUrlFieldsForDisplay(ctx, userId, execution.workflowSnapshot as RunGraph);
        const context = contextOf(
            { graph, orgId: organizationId, runId: executionId as string, variables },
            new Map(steps.map((step) => [step.nodeId, step])) as ReadonlyMap<string, StepState>,
            nodeId,
        );

        return {
            frames: frames ?? {},
            graph,
            inputs: execution.inputs,
            orgId: organizationId,
            // A list, since the order of the results says which one is the step's input.
            outputs: Object.entries((await signOwnedUrlFieldsForDisplay(ctx, userId, context.nodeOutputs)) as Record<string, unknown>),
            untrustedInputs: execution.untrustedInputs === true,
            userId,
            variables: context.variables,
        };
    });

/** Records what a claimed step came to and moves the run on. A claim that no longer holds the step (it was given up on) writes nothing. */
export const finishStep = internalMutation
    .input({
        claimId: v.string(),
        executionId: v.id("workflowExecutions"),
        frames: v.optional(v.record(v.string(), v.string())),
        nodeId: v.string().max(MAX_LENGTH.id),
        result: v.object({
            branchId: v.optional(v.string()),
            error: v.optional(v.string()),
            output: v.optional(v.any()),
            /** The step failed before it used anything: its charge goes back. */
            refund: v.optional(v.boolean()),
            success: v.boolean(),
            usage: v.optional(vTokenUsage),
        }),
    })
    .output(v.null())
    .mutation(async ({ args: { claimId, executionId, frames, nodeId, result }, ctx }) => {
        const execution = await ctx.db.get("workflowExecutions", executionId);
        const step = await readStep(ctx.db, executionId, nodeId);

        if (!execution || step?.status !== "running" || step.claimId !== claimId) {
            return null;
        }

        if (frames && Object.keys(frames).length > 0) {
            await ctx.db.patch("workflowExecutions", executionId, { frames: { ...execution.frames, ...frames } });
        }

        if (result.refund && step.charge) {
            await refundRoundKeys(ctx, execution.userId, step.charge.keys, step.charge.windowEnds, ctx.now);
        }

        await ctx.db.patch("nodeExecutions", step._id, await finishedPatch(ctx, execution, result));
        await advanceRun(ctx, executionId);
        await sendHeldSteps(ctx);

        return null;
    });

/** Asks the run to stop. `false` when it had already ended. */
export const cancelRun = internalMutation
    .input({ executionId: v.id("workflowExecutions"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.boolean(), v.null()))
    .mutation(async ({ args: { executionId, userId }, ctx }) => {
        const execution = await ctx.db.get("workflowExecutions", executionId);

        if (execution?.userId !== userId) {
            return null;
        }

        if (execution.status !== "pending" && execution.status !== "running") {
            return false;
        }

        await endRun(ctx, execution, await stepsOf(ctx.db, executionId), { status: "cancelled" });

        return true;
    });

/** A person's answer to a waiting question. The first one is the step's result; `answered` says a later one came too late. */
export const answerStep = internalMutation
    .input({
        answer: v.object({ choice: v.optional(v.string().max(MAX_CHOICE_LENGTH)), text: v.optional(v.string().max(MAX_ANSWER_LENGTH)) }),
        executionId: v.id("workflowExecutions"),
        nodeId: v.string().max(MAX_LENGTH.id),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({ error: v.optional(v.string()), outcome: v.union(v.literal("answered"), v.literal("closed"), v.literal("invalid"), v.literal("not_found")) }),
    )
    .mutation(async ({ args: { answer, executionId, nodeId, userId }, ctx }) => {
        const execution = await ctx.db.get("workflowExecutions", executionId);
        const step = execution?.userId === userId ? await readStep(ctx.db, executionId, nodeId) : null;

        if (!execution || !step?.question) {
            return { outcome: "not_found" as const };
        }

        if (step.status !== "waiting") {
            return { outcome: "closed" as const };
        }

        const checked = answerOf(step.question, answer);

        if (!checked.ok) {
            return { error: checked.error, outcome: "invalid" as const };
        }

        await ctx.db.patch("nodeExecutions", step._id, await finishedPatch(ctx, execution, { output: checked.value, success: true }));

        // The time the question did not need goes off the run's lifetime again (`beginWait`).
        if (execution.deadlineAt !== undefined && step.dueAt !== undefined && step.dueAt > ctx.now) {
            await ctx.db.patch("workflowExecutions", executionId, { deadlineAt: execution.deadlineAt - (step.dueAt - ctx.now) });
        }

        await advanceRun(ctx, executionId);

        return { outcome: "answered" as const };
    });

/** What a waiting step becomes when its time is up: a wait goes on with its input, a question does what the step says. */
const endWait = async (ctx: MutationCtx, due: Step): Promise<void> => {
    // Read again: the wait that ended just before this one may have ended their run.
    const step = await ctx.db.get("nodeExecutions", due._id);
    const execution = step && (await ctx.db.get("workflowExecutions", step.executionId));

    if (!execution || step.status !== "waiting") {
        return;
    }

    const graph = execution.workflowSnapshot as RunGraph;
    const node = graph.nodes.find((candidate) => candidate.id === step.nodeId);
    const rows = await stepsOf(ctx.db, step.executionId);
    const steps = new Map(rows.map((row) => [row.nodeId, row]));
    const result = ((): StepResult => {
        if (step.nodeType !== "ask") {
            return { output: getLastOutput(contextOf({ graph, runId: step.executionId, variables: execution.variables }, steps, step.nodeId)), success: true };
        }

        return (node?.data as AskStepData | undefined)?.onTimeout === "continue"
            ? { output: { answered: false }, success: true }
            : { error: STEP_MESSAGES.unanswered, success: false };
    })();

    await ctx.db.patch("nodeExecutions", step._id, await finishedPatch(ctx, execution, result));
    await advanceRun(ctx, step.executionId);
};

const dueSteps = async (ctx: MutationCtx, status: "ready" | "running" | "waiting"): Promise<Step[]> =>
    await ctx.db
        .query("nodeExecutions")
        .withIndex("by_status_and_dueAt", (q) => q.eq("status", status).gt("dueAt", 0).lte("dueAt", ctx.now))
        .take(SWEEP_BATCH);

const nextDueAt = async (ctx: MutationCtx): Promise<number | undefined> => {
    const dues = await Promise.all(
        (["ready", "running", "waiting"] as const).map(
            async (status) =>
                await ctx.db
                    .query("nodeExecutions")
                    .withIndex("by_status_and_dueAt", (q) => q.eq("status", status).gt("dueAt", 0))
                    .first(),
        ),
    );
    const times = dues.flatMap((step) => (step?.dueAt === undefined ? [] : [step.dueAt]));

    return times.length === 0 ? undefined : Math.min(...times);
};

/** This shard's open steps and runs that are overdue. Answers when it wants to look again. */
export const sweepRuns = internalMutation
    .input({})
    .output(v.object({ nextDueAt: v.optional(v.number()) }))
    .mutation(async ({ ctx }) => {
        const lost = await dueSteps(ctx, "running");

        for (const step of lost) {
            await ctx.db.patch("nodeExecutions", step._id, { completedAt: ctx.now, error: STEP_MESSAGES.lost, status: "failed" });
            await advanceRun(ctx, step.executionId);
        }

        if (lost.length > 0) {
            await sendHeldSteps(ctx);
        }

        const waited = await dueSteps(ctx, "waiting");

        for (const step of waited) {
            await endWait(ctx, step);
        }

        const unclaimed = await dueSteps(ctx, "ready");

        for (const step of unclaimed) {
            await ctx.db.patch("nodeExecutions", step._id, { dueAt: ctx.now + RESEND_AFTER_MS });
            await sendStep(step);
        }

        for (const status of ["running", "cancelling"] as const) {
            const overdue = await ctx.db
                .query("workflowExecutions")
                .withIndex("by_status_and_deadlineAt", (q) => q.eq("status", status).gt("deadlineAt", 0).lte("deadlineAt", ctx.now))
                .take(SWEEP_BATCH);

            for (const execution of overdue) {
                await endRun(ctx, execution, await stepsOf(ctx.db, execution._id), { error: STEP_MESSAGES.runTooLong, status: "failed" });
            }
        }

        const next = await nextDueAt(ctx);

        return next === undefined ? {} : { nextDueAt: next };
    });

/** The end of a pause: every step that was held gets its job again (`chat/pause-release.ts`). */
export const releaseHeldSteps = async (ctx: MutationCtx, userId: string): Promise<void> => {
    if ((await pauseScopeOf(ctx, { userId })) !== undefined) {
        return;
    }

    const held = await ctx.db
        .query("nodeExecutions")
        .withIndex("by_status_and_dueAt", (q) => q.eq("status", "ready"))
        .take(SWEEP_BATCH * 4);

    for (const step of held) {
        await ctx.db.patch("nodeExecutions", step._id, { dueAt: ctx.now + RESEND_AFTER_MS });
        await sendStep(step);
    }
};
