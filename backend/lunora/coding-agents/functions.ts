/**
 * Coding-agent runs — the state machine and the public surface.
 *
 * A run is `queued` → `running` → `succeeded` | `failed` | `cancelled`. Only
 * `claimRun` moves it to `running` and only `completeRun` / `cancelRun` /
 * `expireRun` end it; each checks the current status first, so a late write
 * from a runner that lost a race is a no-op rather than a resurrection.
 *
 * Every public procedure loads by id and compares `userId`; another user's run
 * answers NOT_FOUND, never FORBIDDEN, so ids cannot be probed.
 */
import { stripHiddenText } from "@neore/ai/utils";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { resolveLeafRow } from "../agent/branch-rows";
import { addMessagesHandler, getMaxMessage } from "../agent/messages";
import { maskRowsOnThisShard } from "../chat/sensitive-terms-store";
import { callerSignInStanding } from "../auth/lib/caller-session";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { assertNotPaused } from "../chat/lib/pause-scope";
import { enqueueJob } from "../lib/job-queue";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { saveAiUserPreferences } from "../auth/lib/preference-writes";
import { modelListOf, readRunPolicy } from "../auth/lib/run-settings";
import { patchById, patchRow } from "../lib/patch";
import { createRatelimit, type RateLimitKey } from "../lib/rate-limiter";
import { notifyQuietly } from "../notifications/notify";
import { pullRequestAccessOf, serversOf } from "../source-control/host-drivers";
import { ACCOUNT_CLOSED_MESSAGE, loadTaskAccount } from "../tasks/account";
import type { CommitAuthor } from "./commands";
import {
    approvalRepoKey,
    CODING_AGENTS,
    isSetupSha,
    isValidBranchName,
    MAX_APPROVAL_REPO_URL,
    missingKeyMessage,
    parseRepoUrl,
    prBranchName,
    PROMPT_MAX,
    RUN_TIMEOUT_MS,
} from "./commands";
import { repoLabel } from "./repo-label";
import { PR_BUDGET_MS } from "./runner";
import { buildSetupFixPrompt, isFixableSetupStep, SETUP_STEP_MAX, setupLogTail } from "./setup-fix";
import { vCodingAgentId, vCodingAgentRunStatus } from "./validators";
import { isThreadLocked } from "../lib/thread-lock";

/** The reaper fires this long after the budget, for a runner that died without reporting. */
const REAPER_GRACE_MS = 3 * 60 * 1000;

/** A PR attempt still pending this long after its claim has lost its poll chain. */
const PR_REAP_AFTER_MS = PR_BUDGET_MS + REAPER_GRACE_MS;

/** Tail of the log kept on the row; older output is dropped with a marker. */
const LOG_MAX_CHARS = 96 * 1024;

const LOG_TRUNCATED_MARKER = "… (earlier output truncated)\n";

const ACTIVE_STATUSES = ["queued", "running"] as const;

type RunDoc = Doc<"codingAgentRuns">;

// ─── Views ───────────────────────────────────────────────────────────────────

const vRunView = v.object({
    _id: v.id("codingAgentRuns"),
    agent: vCodingAgentId,
    baseBranch: v.union(v.string(), v.null()),
    canOpenPr: v.boolean(),
    completedAt: v.union(v.number(), v.null()),
    createdAt: v.number(),
    diff: v.union(v.string(), v.null()),
    diffStat: v.union(v.string(), v.null()),
    diffTruncated: v.boolean(),
    error: v.union(v.string(), v.null()),
    log: v.string(),
    openPr: v.boolean(),
    prompt: v.string(),
    prPending: v.boolean(),
    prUrl: v.union(v.string(), v.null()),
    repoUrl: v.string(),
    // The repository and script id of a setup this run skipped for lack of approval, until it is approved.
    setupApprovalNeeded: v.union(v.object({ repoUrl: v.string(), setupSha: v.string() }), v.null()),
    // The prepared "Fix setup" task, while one may be started from this run.
    setupFix: v.union(v.object({ prompt: v.string(), step: v.string() }), v.null()),
    // False once the failed run has used its attempts, so the view stops offering a fix (startSetupFix refuses it anyway).
    setupFixAllowed: v.boolean(),
    setupFixRunId: v.union(v.id("codingAgentRuns"), v.null()),
    // Every "Fix setup" attempt started from this run, oldest first; the view shows each one.
    setupFixRunIds: v.array(v.id("codingAgentRuns")),
    startedAt: v.union(v.number(), v.null()),
    status: vCodingAgentRunStatus,
    summary: v.union(v.string(), v.null()),
});

/**
 * Whether the run's repository is on a host its owner can open a pull request on: the connector's (whether that is signed in is only
 * known to the action), or a server they connected.
 */
const isOnReachableHost = async (ctx: Pick<QueryCtx, "db">, { repoUrl, userId }: Pick<RunDoc, "repoUrl" | "userId">): Promise<boolean> => {
    const { status } = pullRequestAccessOf(await serversOf(ctx, userId), repoUrl);

    return status === "ready";
};

/** Whether the run has a change to open a pull request with. Its host is the action's to judge, which says what to connect. */
export const canOpenPullRequest = (run: Pick<RunDoc, "diff" | "diffTruncated" | "prStatus" | "prUrl" | "status">): boolean =>
    run.status === "succeeded" && Boolean(run.diff) && run.diffTruncated !== true && !run.prUrl && run.prStatus !== "pending";

/** True while `startedAt` names the attempt that is still pending: a retry or an ended attempt makes it false. */
const isCurrentPullRequestAttempt = (run: Pick<RunDoc, "prStartedAt" | "prStatus">, startedAt: number): boolean =>
    run.prStatus === "pending" && run.prStartedAt === startedAt;

/** A `pending` PR older than its budget plus the reaper's grace: nothing is polling it any more. */
export const isPullRequestStale = (run: Pick<RunDoc, "prStartedAt" | "prStatus" | "updatedAt">, now: number): boolean =>
    run.prStatus === "pending" && now - (run.prStartedAt ?? run.updatedAt) > PR_REAP_AFTER_MS;

/** A fix run that ended without finishing: the failed step may be tried again from the original run. */
const RETRYABLE_FIX_STATUSES = new Set<RunDoc["status"]>(["cancelled", "failed"]);

/** Fix attempts one failed run keeps: each one is a sandbox run, and the run view shows every attempt. */
const MAX_SETUP_FIX_ATTEMPTS = 10;

/** The fixable setup step a failed run stopped at, whether or not a fix run has been started for it. */
const failedSetupStep = (run: Pick<RunDoc, "setupFailure" | "status">) => {
    const step = run.setupFailure?.step;

    if (step === undefined || run.status !== "failed" || !isFixableSetupStep(step)) {
        return undefined;
    }

    return step;
};

/**
 * The step "Fix setup" applies to: a failed run that stopped at a fixable setup step, whose fix run (if any) ended
 * without finishing. `fixRunStatus` is the linked fix run's status, `undefined` when there is none.
 */
export const setupFixStep = (run: Pick<RunDoc, "setupFailure" | "setupFixRunId" | "status">, fixRunStatus?: RunDoc["status"]) => {
    const step = failedSetupStep(run);
    const fixDone = run.setupFixRunId === undefined || (fixRunStatus !== undefined && RETRYABLE_FIX_STATUSES.has(fixRunStatus));

    return step !== undefined && fixDone ? step : undefined;
};

/** The status of the fix run linked to `run`, for {@link setupFixStep}. */
const linkedFixStatus = async (ctx: Pick<QueryCtx, "db">, run: Pick<RunDoc, "setupFixRunId">): Promise<RunDoc["status"] | undefined> => {
    if (run.setupFixRunId === undefined) {
        return undefined;
    }

    const fixRun = await ctx.db.get("codingAgentRuns", run.setupFixRunId);

    return fixRun?.status;
};

/**
 * The fix offer for a failed run. It does not read the fix run, so the view is not re-sent on every fix-run write;
 * the client hides the button while the linked fix run is still going (see the run view).
 */
const setupFixView = (run: RunDoc): { prompt: string; step: string } | null => {
    const step = failedSetupStep(run);

    return step && run.setupFailure ? { prompt: buildSetupFixPrompt({ logTail: run.setupFailure.logTail, step }), step } : null;
};

const toView = async (ctx: Pick<QueryCtx, "db">, run: RunDoc) => {
    return {
        _id: run._id,
        agent: run.agent,
        baseBranch: run.baseBranch ?? null,
        canOpenPr: canOpenPullRequest(run) && (await isOnReachableHost(ctx, run)),
        completedAt: run.completedAt ?? null,
        createdAt: run.createdAt,
        diff: run.diff ?? null,
        diffStat: run.diffStat ?? null,
        diffTruncated: run.diffTruncated === true,
        error: run.error ?? null,
        log: run.log,
        openPr: run.openPr,
        prompt: run.prompt,
        prPending: run.prStatus === "pending",
        prUrl: run.prUrl ?? null,
        repoUrl: run.repoUrl,
        setupApprovalNeeded: run.setupApprovalSha === undefined ? null : { repoUrl: run.repoUrl, setupSha: run.setupApprovalSha },
        setupFix: setupFixView(run),
        setupFixAllowed: (run.setupFixRunIds?.length ?? 0) < MAX_SETUP_FIX_ATTEMPTS,
        setupFixRunId: run.setupFixRunId ?? null,
        setupFixRunIds: run.setupFixRunIds ?? [],
        startedAt: run.startedAt ?? null,
        status: run.status,
        summary: run.summary ?? null,
    };
};

export const appendToLog = (log: string, text: string): string => {
    const next = log + text;

    if (next.length <= LOG_MAX_CHARS) {
        return next;
    }

    const tail = next.slice(next.length - (LOG_MAX_CHARS - LOG_TRUNCATED_MARKER.length));
    const lineStart = tail.indexOf("\n");

    return LOG_TRUNCATED_MARKER + (lineStart === -1 ? tail : tail.slice(lineStart + 1));
};

// ─── Public ──────────────────────────────────────────────────────────────────

export const getRun = authQuery
    .input({ runId: v.id("codingAgentRuns") })
    .output(v.union(vRunView, v.null()))
    .query(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        return run && run.userId === ctx.user.userId ? await toView(ctx, run) : null;
    });

/** The run a chat tool call started — the tool part knows only its call id. */
export const getRunByToolCall = authQuery
    .input({ toolCallId: v.string().check((value) => value.length > 0 && value.length <= 256, { message: "Invalid tool call id" }) })
    .output(v.union(vRunView, v.null()))
    .query(async ({ args, ctx }) => {
        const run = await ctx.db
            .query("codingAgentRuns")
            .withIndex("by_user_and_toolCallId", (q) => q.eq("userId", ctx.user.userId).eq("toolCallId", args.toolCallId))
            .first();

        return run ? await toView(ctx, run) : null;
    });

/** The newest run of a task assigned to a coding agent. */
export const getLatestRunForTask = authQuery
    .input({ taskId: v.id("tasks") })
    .output(v.union(vRunView, v.null()))
    .query(async ({ args, ctx }) => {
        const task = await ctx.db.get("tasks", args.taskId);

        if (!task || task.userId !== ctx.user.userId) {
            return null;
        }

        const run = await ctx.db
            .query("codingAgentRuns")
            .withIndex("by_task_and_createdAt", (q) => q.eq("taskId", args.taskId))
            .order("desc")
            .first();

        return run && run.userId === ctx.user.userId ? await toView(ctx, run) : null;
    });

export const cancelRun = authMutation
    .use(rateLimit("chat/update"))
    .input({ runId: v.id("codingAgentRuns") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || run.userId !== ctx.user.userId) {
            throw new LunoraError("NOT_FOUND", "Run not found");
        }

        if (!(ACTIVE_STATUSES as ReadonlyArray<string>).includes(run.status)) {
            return null;
        }

        const { now } = ctx;

        await patchById(ctx.db, "codingAgentRuns", run._id, {
            completedAt: now,
            error: "Cancelled",
            log: appendToLog(run.log, "Cancelled by user.\n"),
            status: "cancelled",
            updatedAt: now,
        });

        if (run.sandboxId) {
            await ctx.scheduler.runAfter(0, internal.coding_agents.execute.killRunSandbox, { sandboxId: run.sandboxId });
        }

        // The thread gets its follow-up and a waiting task round its answer.
        await ctx.scheduler.runAfter(0, internal.coding_agents.execute.finishRun, { runId: run._id });

        ctx.log.event("coding_agents.cancel_run", { hadSandbox: run.sandboxId !== undefined });

        return null;
    });

// ─── Internal: lifecycle ─────────────────────────────────────────────────────

/** Whether the user stored their own key for `provider`, without decrypting it. */
const storedProviderKey = async (ctx: Pick<QueryCtx, "db">, userId: string, provider: "anthropic" | "openai"): Promise<boolean> => {
    const prefs = await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();
    const entry = (prefs?.providerApiKeys as Record<string, { enabled?: boolean; encryptedKey?: string }> | undefined)?.[provider];

    return Boolean(entry?.enabled && entry.encryptedKey);
};

export const hasProviderKey = internalQuery
    .input({ provider: v.union(v.literal("anthropic"), v.literal("openai")), userId: v.string() })
    .output(v.boolean())
    .query(async ({ args, ctx }) => await storedProviderKey(ctx, args.userId, args.provider));

export const TOO_MANY_RUNS_MESSAGE = "You have started too many coding agent runs recently. Try again later.";

/** Why `userId` may not start a run now, or the hourly limit a start takes one unit of. Charges nothing. */
const startStanding = async (ctx: QueryCtx, userId: string): Promise<{ limitKey: RateLimitKey } | { problem: string }> => {
    const account = await loadTaskAccount(ctx, userId);

    if (!account) {
        return { problem: "Your account no longer exists." };
    }

    if (account.isClosed) {
        return { problem: ACCOUNT_CLOSED_MESSAGE };
    }

    if (account.isAnonymous) {
        return { problem: "Coding agents need an account. Sign up to delegate work to one." };
    }

    if (await isAccountDeletionUnderway(ctx, userId)) {
        return { problem: "This account is being deleted." };
    }

    for (const status of ACTIVE_STATUSES) {
        const active = await ctx.db
            .query("codingAgentRuns")
            .withIndex("by_user_and_status", (q) => q.eq("userId", userId).eq("status", status))
            .first();

        if (active) {
            return { problem: "A coding agent is already running for you. Wait for it to finish or cancel it first." };
        }
    }

    return { limitKey: `codingAgent/run:${account.tier}` };
};

/** Why `userId` may not start a run now, or `undefined`. Charges the rate limit when it may. */
const startProblem = async (ctx: MutationCtx, userId: string): Promise<string | undefined> => {
    const standing = await startStanding(ctx, userId);

    if ("problem" in standing) {
        return standing.problem;
    }

    const { ok } = await createRatelimit(standing.limitKey, ctx.db as never).limit(userId);

    return ok ? undefined : TOO_MANY_RUNS_MESSAGE;
};

interface NewRun {
    agent: RunDoc["agent"];
    branch?: string;
    fixesSetupStep?: string;
    openPr: boolean;
    prompt: string;
    repoUrl: string;
    setupFixOf?: Id<"codingAgentRuns">;
    taskId?: Id<"tasks">;
    taskRunId?: Id<"taskRuns">;
    threadId?: string;
    toolCallId?: string;
    userId: string;
}

/** What a person is told when their organization lists the models its members may use. */
export const CODING_AGENT_MODEL_LIST_MESSAGE =
    "Your organization allows only the models and providers its policy lists, so coding agents on your own key are not allowed in it.";

/** The organization a run belongs to: its chat's (else the one a temporary chat started in), else its task's. */
const runOrganization = async (ctx: Pick<QueryCtx, "db">, args: Pick<NewRun, "taskId" | "threadId">): Promise<string | null> => {
    if (args.threadId !== undefined) {
        const thread = await ctx.db.get("threads", args.threadId as Id<"threads">);

        if (thread?.organizationId || thread?.capOrganizationId) {
            return thread.organizationId ?? thread.capOrganizationId ?? null;
        }
    }

    const task = args.taskId === undefined ? null : await ctx.db.get("tasks", args.taskId);

    return task?.organizationId ?? null;
};

/**
 * The agent calls its own provider with the person's key, out of the backend's reach: an organization that lists the models its
 * members may use allows no such run. The space is the chat's or the task's; a policy that cannot be read counts as a list.
 */
const organizationProblem = async (ctx: Pick<QueryCtx, "db">, args: Pick<NewRun, "taskId" | "threadId" | "userId">): Promise<string | undefined> => {
    const space = await runOrganization(ctx, args);

    return space !== null && modelListOf(await readRunPolicy(ctx, args.userId, space)).kind !== "none" ? CODING_AGENT_MODEL_LIST_MESSAGE : undefined;
};

/** Whether `userId` may start a run from this chat now, by the checks of {@link insertRun} and with nothing charged. */
export const readCodingAgentStanding = async (
    ctx: QueryCtx,
    args: Pick<NewRun, "threadId" | "userId">,
): Promise<{ limitKey: RateLimitKey } | { problem: string }> => {
    const problem = await organizationProblem(ctx, args);

    return problem === undefined ? await startStanding(ctx, args.userId) : { problem };
};

/**
 * Create a run after every admission check: account, one active run per user,
 * rate limit, a valid repo/branch/prompt. The start step and the reaper are
 * scheduled in the same transaction, so a created run always has both.
 */
const insertRun = async (ctx: MutationCtx, args: NewRun): Promise<{ error: string } | { runId: Id<"codingAgentRuns"> }> => {
    let repoUrl: string;

    try {
        repoUrl = parseRepoUrl(args.repoUrl).cloneUrl;
    } catch (error) {
        return { error: error instanceof Error ? error.message : "Invalid repository" };
    }

    const branch = args.branch?.trim() || undefined;

    if (branch !== undefined && !isValidBranchName(branch)) {
        return { error: "Invalid branch name" };
    }

    // The sandbox agent runs this text with the user's key: hidden characters never reach it.
    const prompt = stripHiddenText(args.prompt).text.trim();

    if (prompt.length === 0 || prompt.length > PROMPT_MAX) {
        return { error: `The task must be between 1 and ${String(PROMPT_MAX)} characters` };
    }

    const problem = (await startProblem(ctx, args.userId)) ?? (await organizationProblem(ctx, args));

    if (problem) {
        return { error: problem };
    }

    // A run that outlived its chat's deletion starts nothing: the delete has passed, and nothing would delete this run.
    if (args.threadId !== undefined && (await threadIsGone(ctx, args.threadId))) {
        return { error: "This chat was deleted" };
    }

    // The same for a task: its deletion took its runs, and one started now would never be deleted.
    if (args.taskId !== undefined && (await ctx.db.get("tasks", args.taskId)) === null) {
        return { error: "This task was deleted" };
    }

    const { now } = ctx;
    // lunora-advisor-exempt owner_field_from_args_not_auth -- a helper, not a procedure: every caller passes the run's owner from the server side (startSetupFix: ctx.user.userId; a task: its owner from the claim; the chat tool: the authenticated user). createRun is internal.
    const runId = await ctx.db.insert("codingAgentRuns", {
        agent: args.agent,
        branch,
        createdAt: now,
        fixesSetupStep: args.fixesSetupStep,
        log: "",
        openPr: args.openPr,
        prompt,
        repoUrl,
        setupFixOf: args.setupFixOf,
        status: "queued",
        taskId: args.taskId,
        taskRunId: args.taskRunId,
        threadId: args.threadId,
        toolCallId: args.toolCallId,
        updatedAt: now,
        userId: args.userId,
    });

    // Jobs queue (`lib/job-queue.ts`); a redelivery is refused by `claimRun`.
    await enqueueJob(internal.coding_agents.execute.startCodingAgentRun, { runId });
    await ctx.scheduler.runAfter(RUN_TIMEOUT_MS + REAPER_GRACE_MS, internal.coding_agents.execute.reapRun, { runId });

    return { runId };
};

/** Whether the chat a run names is deleted or being deleted; an id that names no chat at all is left to the caller. */
const threadIsGone = async (ctx: Pick<MutationCtx, "db">, threadId: string): Promise<boolean> => {
    const id = ctx.db.normalizeId("threads", threadId);

    if (id === null) {
        return false;
    }

    const thread = await ctx.db.get("threads", id);

    return thread === null || thread.deletingAt !== undefined;
};

export const createRun = internalMutation
    .input({
        agent: vCodingAgentId,
        branch: v.optional(v.string()),
        openPr: v.boolean(),
        prompt: v.string(),
        repoUrl: v.string(),
        taskId: v.optional(v.id("tasks")),
        taskRunId: v.optional(v.id("taskRuns")),
        threadId: v.optional(v.string()),
        toolCallId: v.optional(v.string()),
        userId: v.string(),
    })
    .output(v.union(v.object({ runId: v.id("codingAgentRuns") }), v.object({ error: v.string() })))
    .mutation(async ({ args, ctx }) => await insertRun(ctx, args));

/**
 * "Fix setup" in the run view: start a run on the same repository and branch, in the same thread, with the task the
 * person read and may have edited. Only from the caller's own failed run that stopped at a fixable step, one fix at a
 * time: a retry starts only after the newest fix ended failed or cancelled.
 */
export const startSetupFix = authMutation
    .use(rateLimit("chat/update"))
    .input({
        // Bounded at the boundary: the editor's own limit is the same, and a larger string is refused before any work.
        prompt: v.string().check((value) => value.length <= PROMPT_MAX, { message: "The task is too long" }),
        runId: v.id("codingAgentRuns"),
    })
    .output(v.union(v.object({ runId: v.id("codingAgentRuns") }), v.object({ error: v.string() })))
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || run.userId !== ctx.user.userId) {
            throw new LunoraError("NOT_FOUND", "Run not found");
        }

        await assertNotPaused(ctx, { userId: ctx.user.userId });

        const step = setupFixStep(run, await linkedFixStatus(ctx, run));

        if (!step) {
            return { error: "This run cannot start a setup fix." };
        }

        if ((run.setupFixRunIds?.length ?? 0) >= MAX_SETUP_FIX_ATTEMPTS) {
            return { error: `This run already has ${String(MAX_SETUP_FIX_ATTEMPTS)} setup fix attempts; start a new run instead.` };
        }

        // A fix for a task that is gone, or not the caller's, would run with no task to show its result in.
        if (run.taskId !== undefined) {
            const task = await ctx.db.get("tasks", run.taskId as Id<"tasks">);

            if (!task || task.userId !== ctx.user.userId) {
                return { error: "The task this run came from was deleted, so the fix's result could not be shown there." };
            }
        }

        // A fix in a chat that is gone, not the caller's, or locked would run with no place to show its result.
        if (run.threadId !== undefined) {
            const thread = await ctx.db.get("threads", run.threadId as Id<"threads">);

            if (!thread || thread.deleted || thread.userId !== ctx.user.userId || isThreadLocked(thread)) {
                return { error: "The chat this run came from is gone or locked, so the fix's result could not be shown there." };
            }
        }

        // Checked before `insertRun`, which charges the run rate limit: a run without the key fails at once anyway.
        if (!(await storedProviderKey(ctx, ctx.user.userId, CODING_AGENTS[run.agent].providerKey))) {
            return { error: missingKeyMessage(run.agent) };
        }

        const created = await insertRun(ctx, {
            agent: run.agent,
            ...(run.branch !== undefined && { branch: run.branch }),
            fixesSetupStep: step,
            // The fix continues the failed run's work, so it opens a pull request exactly when that run was asked to.
            openPr: run.openPr,
            prompt: args.prompt,
            repoUrl: run.repoUrl,
            setupFixOf: run._id,
            // The fix belongs to the failed run's task too: its organization's model list holds for it as for the run it repairs.
            ...(run.taskId !== undefined && { taskId: run.taskId }),
            ...(run.threadId !== undefined && { threadId: run.threadId }),
            userId: ctx.user.userId,
        });

        if ("runId" in created) {
            await patchById(ctx.db, "codingAgentRuns", run._id, {
                setupFixRunId: created.runId,
                setupFixRunIds: [...(run.setupFixRunIds ?? []), created.runId],
                updatedAt: ctx.now,
            });
        }

        ctx.log.event("coding_agents.start_setup_fix", { started: "runId" in created, step });

        return created;
    });

/** `queued` → `running`; `null` when the run is gone or no longer queued. */
export const claimRun = internalMutation
    .input({ runId: v.id("codingAgentRuns") })
    .output(
        v.union(
            v.object({
                agent: vCodingAgentId,
                branch: v.optional(v.string()),
                fixesSetupStep: v.optional(v.string()),
                openPr: v.boolean(),
                prompt: v.string(),
                repoUrl: v.string(),
                userId: v.string(),
            }),
            v.null(),
        ),
    )
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || run.status !== "queued") {
            return null;
        }

        const { now } = ctx;

        await patchById(ctx.db, "codingAgentRuns", run._id, { keyProtocol: true, startedAt: now, status: "running", updatedAt: now });

        return {
            agent: run.agent,
            ...(run.branch !== undefined && { branch: run.branch }),
            ...(run.fixesSetupStep !== undefined && { fixesSetupStep: run.fixesSetupStep }),
            openPr: run.openPr,
            prompt: run.prompt,
            repoUrl: run.repoUrl,
            userId: run.userId,
        };
    });

const vCancelled = v.object({ cancelled: v.boolean() });

/** Append already-redacted text. Answers whether the run was cancelled meanwhile. */
export const appendRunLog = internalMutation
    .input({ runId: v.id("codingAgentRuns"), text: v.string() })
    .output(vCancelled)
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || run.status !== "running") {
            return { cancelled: true };
        }

        await patchById(ctx.db, "codingAgentRuns", run._id, { log: appendToLog(run.log, args.text), updatedAt: ctx.now });

        return { cancelled: false };
    });

export const setRunSandbox = internalMutation
    .input({ runId: v.id("codingAgentRuns"), sandboxId: v.string() })
    .output(vCancelled)
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run) {
            return { cancelled: true };
        }

        // Recorded even on a cancelled run, so a later sweep can still kill it.
        await patchById(ctx.db, "codingAgentRuns", run._id, { sandboxId: args.sandboxId, updatedAt: ctx.now });

        return { cancelled: run.status !== "running" };
    });

/** The inbox entry for a finished run; deduped per run (a completion and the reaper can both land). */
const notifyCodingAgentRun = async (
    ctx: MutationCtx,
    run: Doc<"codingAgentRuns">,
    outcome: "failure" | "success",
    detail: string | undefined,
): Promise<void> => {
    let link = "/dashboard";

    if (run.threadId) {
        link = `/chat/${run.threadId}`;
    } else if (run.taskId) {
        link = "/tasks";
    } else if (run.setupFixOf) {
        // A fix has no task of its own; it belongs where the failed run was started.
        const failed = await ctx.db.get("codingAgentRuns", run.setupFixOf);

        if (failed?.taskId) {
            link = "/tasks";
        }
    }

    await notifyQuietly(ctx, {
        dedupeKey: `coding_agent:${run._id}`,
        link,
        outcome,
        title: `${repoLabel(run.repoUrl)}: ${run.prompt}`,
        type: "coding_agent",
        userId: run.userId,
        ...(detail && { body: detail }),
    });
};

export const completeRun = internalMutation
    .input({
        baseBranch: v.optional(v.string()),
        baseSha: v.optional(v.string()),
        diff: v.optional(v.string()),
        diffStat: v.optional(v.string()),
        diffTruncated: v.optional(v.boolean()),
        error: v.optional(v.string()),
        exitCode: v.optional(v.number()),
        runId: v.id("codingAgentRuns"),
        status: v.union(v.literal("succeeded"), v.literal("failed"), v.literal("cancelled")),
        summary: v.optional(v.string()),
    })
    .output(v.null())
    .mutation(async ({ args: { runId, ...outcome }, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", runId);

        if (!run || !(ACTIVE_STATUSES as ReadonlyArray<string>).includes(run.status)) {
            return null;
        }

        const { now } = ctx;

        await patchById(ctx.db, "codingAgentRuns", runId, { ...outcome, completedAt: now, updatedAt: now });

        if (outcome.status !== "cancelled") {
            await notifyCodingAgentRun(
                ctx,
                run,
                outcome.status === "succeeded" ? "success" : "failure",
                outcome.status === "succeeded" ? outcome.summary : outcome.error,
            );
        }

        return null;
    });

/** The reaper's half: a run still active past its budget is failed. Returns its sandbox to kill. */
export const expireRun = internalMutation
    .input({ runId: v.id("codingAgentRuns") })
    .output(v.union(v.object({ sandboxId: v.optional(v.string()) }), v.null()))
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || !(ACTIVE_STATUSES as ReadonlyArray<string>).includes(run.status)) {
            return null;
        }

        const { now } = ctx;
        const error = `Timed out after ${String(RUN_TIMEOUT_MS / 60_000)} minutes`;

        // A setup failure stored by a poll that raced this timeout is dropped: the run did not end at that step.
        await patchById(ctx.db, "codingAgentRuns", run._id, {
            completedAt: now,
            error,
            log: appendToLog(run.log, `${error}.\n`),
            setupFailure: undefined,
            status: "failed",
            updatedAt: now,
        });
        await notifyCodingAgentRun(ctx, run, "failure", error);

        return { ...(run.sandboxId !== undefined && { sandboxId: run.sandboxId }) };
    });

// ─── Internal: polling and follow-ups ────────────────────────────────────────

/** Whether a poll numbered `seq` may run: true for exactly one delivery, which also advances the sequence. */
export const isCurrentPoll = (pollSeq: number | undefined, seq: number): boolean => (pollSeq ?? 0) === seq;

/**
 * Claim poll `seq` of a run (or its PR). Polls travel on the jobs queue, which
 * delivers at least once; each poll enqueues the next, so a redelivered poll
 * would otherwise start a second chain that polls — and appends to the log —
 * in parallel with the first, forever. Only the first delivery of `seq` wins.
 */
export const claimPoll = internalMutation
    .input({ prStartedAt: v.optional(v.number()), runId: v.id("codingAgentRuns"), seq: v.number() })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || !isCurrentPoll(run.pollSeq, args.seq)) {
            return false;
        }

        // A PR poll of an earlier attempt must not use up the sequence number the retry's first poll holds.
        if (args.prStartedAt !== undefined && !isCurrentPullRequestAttempt(run, args.prStartedAt)) {
            return false;
        }

        await patchById(ctx.db, "codingAgentRuns", run._id, { pollSeq: args.seq + 1 });

        return true;
    });

/** What one poll needs, or `null` once the run is no longer running. */
export const getRunForPoll = internalQuery
    .input({ runId: v.id("codingAgentRuns") })
    .output(
        v.union(
            v.object({
                agent: vCodingAgentId,
                logOffset: v.number(),
                sandboxId: v.optional(v.string()),
                startedAt: v.number(),
                summary: v.optional(v.string()),
                userId: v.string(),
            }),
            v.null(),
        ),
    )
    .query(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || run.status !== "running") {
            return null;
        }

        return {
            agent: run.agent,
            logOffset: run.logOffset ?? 0,
            ...(run.sandboxId !== undefined && { sandboxId: run.sandboxId }),
            startedAt: run.startedAt ?? run.createdAt,
            ...(run.summary !== undefined && { summary: run.summary }),
            userId: run.userId,
        };
    });

/** How long an offer of the key may stay open without being settled before another may be made. */
export const KEY_OFFER_LEASE_MS = 60_000;

/**
 * The first poll that is about to give a run its provider key claims the hand-over here, before the key leaves. What the
 * sandbox says (the key request, the approval record) can be written by the agent once it runs, so the backend's own record
 * decides: approval intake closes with the first claim and never reopens (an answered prompt is not restored by a repeat
 * poll), and the key is granted again only if the previous offer ended without delivery. `setupApprovalSha` is the commit
 * the script's control record named, accepted only here and only as a commit id.
 */
export const claimKeyHandover = internalMutation
    .input({
        runId: v.id("codingAgentRuns"),
        setupApprovalSha: v.optional(v.string()),
    })
    .output(v.object({ granted: v.boolean(), offer: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || run.status !== "running") {
            return { granted: false, offer: 0 };
        }

        // An offer is open until it is settled. One that never got as far as sending (the action died after the claim) lapses
        // after a while, so the run is not left waiting on an offer nobody is making. One that reached "sending" may have
        // delivered the key and never lapses: a second key must not reach an agent that is already running.
        const lapsed = run.keyHandover === "offering" && ctx.now - (run.keyOfferedAt ?? 0) > KEY_OFFER_LEASE_MS;
        // No record is not eligibility by itself. A first offer is for a run the backend itself registered for the delayed
        // hand-over (`keyProtocol`, set when it was claimed, before its script existed): a run of the earlier script already
        // has its key and may be running its agent, so what its sandbox asks for is the agent's, whatever its log shows.
        const registered = run.keyProtocol === true;
        const offer = (run.keyOfferGeneration ?? 0) + 1;
        const granted = (registered && run.keyHandover === undefined) || lapsed;
        const open = registered && run.setupApprovalClosed !== true;

        if (granted || open) {
            await patchById(ctx.db, "codingAgentRuns", run._id, {
                ...(granted && { keyHandover: "offering" as const, keyOfferedAt: ctx.now, keyOfferGeneration: offer }),
                ...(open && {
                    setupApprovalClosed: true,
                    ...(granted && args.setupApprovalSha !== undefined && isSetupSha(args.setupApprovalSha) && { setupApprovalSha: args.setupApprovalSha }),
                }),
            });
        }

        return { granted, offer: granted ? offer : 0 };
    });

/** The publish is about to run: from here on the key may be delivered, whatever happens to the rest of the offer. */
export const markKeySending = internalMutation
    .input({ offer: v.number(), runId: v.id("codingAgentRuns") })
    .output(v.object({ proceed: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        // Cancelling and releasing the key compete here, and this is where one of them wins: a run that is no longer running
        // gets no key, whether or not its sandbox has been killed yet.
        // A stale poll (its offer replaced by a newer one) is refused whatever the state.
        if (run?.status !== "running" || run.keyHandover !== "offering" || run.keyOfferGeneration !== args.offer) {
            return { proceed: false };
        }

        await patchById(ctx.db, "codingAgentRuns", run._id, { keyHandover: "sending" as const });

        return { proceed: true };
    });

/** How an offer of the key ended: delivered for good, or not delivered, which allows another offer. */
export const settleKeyHandover = internalMutation
    .input({ delivered: v.boolean(), offer: v.number(), runId: v.id("codingAgentRuns") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        // Only the current offer is settled: an older poll's late answer cannot close or open a newer one.
        if (run?.keyOfferGeneration === args.offer && (run.keyHandover === "offering" || run.keyHandover === "sending")) {
            await patchById(ctx.db, "codingAgentRuns", run._id, { keyHandover: args.delivered ? ("delivered" as const) : undefined });
        }

        return null;
    });

/** One poll's worth of redacted log. Answers whether the run was cancelled meanwhile. */
export const recordPoll = internalMutation
    .input({
        offset: v.number(),
        runId: v.id("codingAgentRuns"),
        // The poll that saw `setup-failed:<step>`: the end of the log is kept with the step, for "Fix setup".
        setupFailedStep: v.optional(v.string()),
        // That log's end, read from the sandbox itself: the poll's own chunk may stop short of it (see `readSetupLogTail`).
        setupFailedTail: v.optional(v.string()),
        summary: v.optional(v.string()),
        text: v.string(),
    })
    .output(vCancelled)
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || run.status !== "running") {
            return { cancelled: true };
        }

        const log = args.text ? appendToLog(run.log, args.text) : run.log;

        await patchById(ctx.db, "codingAgentRuns", run._id, {
            ...(args.text && { log }),
            ...(args.setupFailedStep !== undefined && {
                setupFailure: {
                    logTail: setupLogTail(args.setupFailedTail ?? log),
                    step: args.setupFailedStep.slice(0, SETUP_STEP_MAX),
                },
            }),
            logOffset: args.offset,
            ...(args.summary !== undefined && { summary: args.summary.slice(0, 20_000) }),
            updatedAt: ctx.now,
        });

        return { cancelled: false };
    });

/**
 * Claim a finished run's follow-ups exactly once. Several steps can end a run
 * (the poller, a cancel, the reaper); whichever calls this first gets
 * `{ claimed: true }`, every later call `{ claimed: false }`.
 */
export const claimFinish = internalMutation
    .input({ runId: v.id("codingAgentRuns") })
    .output(v.object({ claimed: v.boolean(), wantsPr: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || run.finishedAt !== undefined || (ACTIVE_STATUSES as ReadonlyArray<string>).includes(run.status)) {
            return { claimed: false, wantsPr: false };
        }

        await patchById(ctx.db, "codingAgentRuns", run._id, { finishedAt: ctx.now });

        return { claimed: true, wantsPr: run.openPr && run.status === "succeeded" && canOpenPullRequest(run) };
    });

/** What the follow-ups (thread message, task round) need, read when they run — after any PR. */
export const getRunForFollowUp = internalQuery
    .input({ runId: v.id("codingAgentRuns") })
    .output(
        v.union(
            v.object({
                agent: vCodingAgentId,
                diffStat: v.optional(v.string()),
                error: v.optional(v.string()),
                hasDiff: v.boolean(),
                prUrl: v.optional(v.string()),
                repoUrl: v.string(),
                status: vCodingAgentRunStatus,
                summary: v.optional(v.string()),
                taskRunId: v.optional(v.id("taskRuns")),
                threadId: v.optional(v.string()),
                userId: v.string(),
            }),
            v.null(),
        ),
    )
    .query(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run) {
            return null;
        }

        return {
            agent: run.agent,
            ...(run.diffStat !== undefined && { diffStat: run.diffStat }),
            ...(run.error !== undefined && { error: run.error }),
            hasDiff: Boolean(run.diff),
            ...(run.prUrl !== undefined && { prUrl: run.prUrl }),
            repoUrl: run.repoUrl,
            status: run.status,
            ...(run.summary !== undefined && { summary: run.summary }),
            ...(run.taskRunId !== undefined && { taskRunId: run.taskRunId }),
            ...(run.threadId !== undefined && { threadId: run.threadId }),
            userId: run.userId,
        };
    });

// ─── Internal: pull requests ─────────────────────────────────────────────────

const GIT_NAME_CHARACTER = /[\p{L}\p{N}]/u;

/** Control characters (a newline, a NUL) and angle brackets, which Git or the script that writes the identity will not carry. */
const UNSAFE_IDENTITY_CHARACTER = /[\p{Cc}<>]/u;

/**
 * The identity a commit is made as, from the account. `null` keeps the agent as author: an account without a
 * name, or whose email is not verified, gives `null`, so the commit never carries an empty or guessed identity,
 * and nobody can have commits attributed to an address they have not proved. While the account is being deleted
 * the identity is refused too: the preference is removed only at the last deletion steps.
 */
export const commitAuthorOf = (user: { email?: string; emailVerified?: boolean; name?: string } | null, deletionUnderway: boolean): CommitAuthor | null => {
    // Git refuses a name made only of spaces, control characters or punctuation, so one with no letter or digit keeps the agent as author.
    if (deletionUnderway || !user?.email || !user.name || !GIT_NAME_CHARACTER.test(user.name) || user.emailVerified !== true) {
        return null;
    }

    if (UNSAFE_IDENTITY_CHARACTER.test(user.name) || UNSAFE_IDENTITY_CHARACTER.test(user.email)) {
        return null;
    }

    return { email: user.email, name: user.name };
};

/**
 * The person a pull request's commits are made as, when they opted in (`codingAgentCommitIdentity`).
 * `null` keeps the agent as author (see {@link commitAuthorOf}).
 */
export const commitAuthorFor = internalQuery
    .input({ userId: v.string() })
    .output(v.union(v.null(), v.object({ email: v.string(), name: v.string() })))
    .query(async ({ args, ctx }) => {
        const prefs = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", args.userId))
            .unique();

        if (prefs?.codingAgentCommitIdentity !== "user") {
            return null;
        }

        const user = await ctx.db.user.findFirst({ where: { _id: ctx.db.asId("user", args.userId) } });

        return commitAuthorOf(user, await isAccountDeletionUnderway(ctx, args.userId));
    });

/** Choose who a coding agent's pull request commits are made as. Off (`agent`) is the default. */
export const setCodingAgentCommitIdentity = authMutation
    .use(rateLimit("chat/update"))
    .input({ identity: v.union(v.literal("agent"), v.literal("user")) })
    .output(v.null())
    .mutation(async ({ args: { identity }, ctx }) => {
        if (await isAccountDeletionUnderway(ctx, ctx.user.userId)) {
            throw new LunoraError("FORBIDDEN", "This account is being deleted.");
        }

        const prefs = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", ctx.user.userId))
            .unique();

        await saveAiUserPreferences(ctx.db, prefs, ctx.user.userId, { codingAgentCommitIdentity: identity }, ctx.user.activeOrganization?.id ?? null);

        ctx.log.event("coding_agents.set_commit_identity", { identity });

        return null;
    });

/** Approvals kept per account; the oldest go first. */
export const MAX_SETUP_APPROVALS = 200;

/** Audit entries kept in the row while they wait to be published; published ones go first when it is full. */
const MAX_APPROVAL_AUDIT = 100;

type ApprovalAuditEntry = NonNullable<Doc<"aiUserPreferences">["codingAgentSetupApprovalAudit"]>[number];

/**
 * The audit outbox after one grant or withdrawal, to be written in the same patch as the change: the entry exists exactly
 * when the change does. Published entries are dropped first when the row is full.
 */
const withAuditEntry = (
    audit: ReadonlyArray<ApprovalAuditEntry> | undefined,
    entry: { action: "grant" | "withdraw"; at: number; repoUrl: string; setupSha: string },
): ApprovalAuditEntry[] => {
    const kept = [...(audit ?? [])];
    const id = `${entry.at.toString(36)}-${kept.length.toString(36)}-${entry.action}-${entry.setupSha.slice(0, 8)}`;
    const next = [...kept, { ...entry, id }];

    while (next.length > MAX_APPROVAL_AUDIT) {
        const published = next.findIndex((candidate) => candidate.published === true);

        next.splice(published === -1 ? 0 : published, 1);
    }

    return next;
};

/** A commit id is 40 hexadecimal characters; the schemas bound the input to that before it is checked. */
const SETUP_SHA_LENGTH = 40;

const vSetupApproval = v.object({ approvedAt: v.number(), repoUrl: v.string(), setupSha: v.string() });

/** The repository's approval identity, or a refusal for a URL that is not one or is too long to store. */
const approvalKeyOf = (raw: string): string => {
    try {
        const key = approvalRepoKey(raw);

        if (new TextEncoder().encode(key).length > MAX_APPROVAL_REPO_URL) {
            throw new Error("The repository URL is too long");
        }

        return key;
    } catch (error) {
        throw new LunoraError("BAD_REQUEST", error instanceof Error ? error.message : "Invalid repository");
    }
};

/**
 * What an approval, or its withdrawal, needs: the caller's own live sign-in on a web or first-party app (`own`,
 * `auth/lib/caller-session.ts`). An admin acting as the account, a browser extension's grant, a token that names no session and a
 * session that has ended or is unreadable all fail closed: what code the account's runs execute is the owner's decision, made
 * from their own sign-in.
 */
export const requireOwnSignIn = async (ctx: Parameters<typeof callerSignInStanding>[0]): Promise<void> => {
    const standing = await callerSignInStanding(ctx);

    if (standing === "impersonated") {
        throw new LunoraError("FORBIDDEN", "Setup approvals cannot be changed while impersonating");
    }

    if (standing !== "own") {
        throw new LunoraError("FORBIDDEN", "Setup approvals can only be changed from your own signed-in session");
    }
};

const loadApprovalPrefs = async (ctx: Pick<MutationCtx, "db">, userId: string) =>
    await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();

/**
 * Approve a repository's `.neore/setup` for one commit (the run log names it when it skips an unapproved commit).
 * Setup runs the repository's own build tooling, so the approval covers the whole checkout at that commit: any later
 * commit, including one that changes only the build configuration, needs a new approval. It does not cover what the
 * approved build downloads (package registries, remote scripts); that stays part of the decision to approve.
 */
export const approveRepoSetup = authMutation
    .input({ repoUrl: v.string().max(MAX_APPROVAL_REPO_URL), runId: v.optional(v.id("codingAgentRuns")), setupSha: v.string().max(SETUP_SHA_LENGTH) })
    .use(rateLimit("chat/update"))
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await requireOwnSignIn(ctx);

        if (await isAccountDeletionUnderway(ctx, ctx.user.userId)) {
            throw new LunoraError("FORBIDDEN", "This account is being deleted.");
        }

        if (!isSetupSha(args.setupSha)) {
            throw new LunoraError("BAD_REQUEST", "The commit id must be 40 hexadecimal characters");
        }

        const repoUrl = approvalKeyOf(args.repoUrl);
        // The run that asked: it must be the caller's, for this repository and this commit, before anything is written.
        const run = args.runId === undefined ? null : await ctx.db.get("codingAgentRuns", args.runId);

        if (args.runId !== undefined && (!run || run.userId !== ctx.user.userId)) {
            throw new LunoraError("NOT_FOUND", "Run not found");
        }

        if (run && (run.setupApprovalSha !== args.setupSha || approvalRepoKey(run.repoUrl) !== repoUrl)) {
            throw new LunoraError("BAD_REQUEST", "This run did not ask for that approval");
        }

        const prefs = await loadApprovalPrefs(ctx, ctx.user.userId);
        const approvals = prefs?.codingAgentSetupApprovals ?? [];

        // The prompt is answered whether this approval is new or already stored.
        if (run) {
            await patchById(ctx.db, "codingAgentRuns", run._id, { setupApprovalSha: undefined });
        }

        if (approvals.some((entry) => approvalRepoKey(entry.repoUrl) === repoUrl && entry.setupSha === args.setupSha)) {
            ctx.log.event("coding_agents.approve_setup_repeated", { answeredRun: run !== null, approvals: approvals.length });

            return null;
        }

        const next = [...approvals, { approvedAt: ctx.now, repoUrl, setupSha: args.setupSha }].slice(-MAX_SETUP_APPROVALS);

        await saveAiUserPreferences(
            ctx.db,
            prefs,
            ctx.user.userId,
            {
                codingAgentSetupApprovalAudit: withAuditEntry(prefs?.codingAgentSetupApprovalAudit, {
                    action: "grant",
                    at: ctx.now,
                    repoUrl,
                    setupSha: args.setupSha,
                }),
                codingAgentSetupApprovals: next,
            },
            ctx.user.activeOrganization?.id ?? null,
        );
        await ctx.scheduler.runAfter(0, internal.coding_agents.functions.publishSetupApprovalAudit, { userId: ctx.user.userId });

        ctx.log.event("coding_agents.approve_setup", { approvals: next.length });

        return null;
    });

/**
 * The outbox consumer: publishes the grants and withdrawals the approval mutations wrote into the account's row to the
 * global history (`documentHistory`, which `listUserActivity` and the data export read). The entries were committed with
 * their change, so a rolled-back change has none. Each entry becomes one history row, found again by its id before it is
 * inserted, so a repeated delivery, or a retry after a lost answer, adds nothing; the entry is marked published after.
 */
export const publishSetupApprovalAudit = internalMutation
    .input({ userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const prefs = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", args.userId))
            .unique();
        const audit = prefs?.codingAgentSetupApprovalAudit ?? [];
        const pending = audit.filter((entry) => entry.published !== true);

        if (!prefs || pending.length === 0) {
            return null;
        }

        for (const entry of pending) {
            const existing = await ctx.db.documentHistory.findFirst({ where: { documentId: entry.id, tableName: APPROVAL_HISTORY_TABLE } });

            if (!existing) {
                await ctx.db.insert("documentHistory", {
                    attribution: { action: entry.action, source: "outbox" },
                    doc: { repoUrl: entry.repoUrl, setupSha: entry.setupSha },
                    documentId: entry.id,
                    isDeleted: entry.action === "withdraw",
                    tableName: APPROVAL_HISTORY_TABLE,
                    ts: entry.at,
                    userId: args.userId,
                });
            }
        }

        const done = new Set(pending.map((entry) => entry.id));

        await patchById(ctx.db, "aiUserPreferences", prefs._id, {
            codingAgentSetupApprovalAudit: audit.map((entry) => (done.has(entry.id) ? { ...entry, published: true } : entry)),
        });

        return null;
    });

/** The history table name a setup approval's grants and withdrawals are published under. */
const APPROVAL_HISTORY_TABLE = "codingAgentSetupApprovals";

/** The caller's saved setup approvals, oldest first: what their runs may still execute. */
export const listSetupApprovals = authQuery
    .input({})
    .output(v.array(vSetupApproval))
    .query(async ({ ctx }) => {
        const prefs = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", ctx.user.userId))
            .unique();

        const approvals = prefs?.codingAgentSetupApprovals ?? [];

        ctx.log.event("coding_agents.list_setup_approvals", { approvals: approvals.length });

        return approvals;
    });

/**
 * Withdraw one approval: later runs skip that commit's setup again. A run already started keeps what it has; the script
 * checked the list once, when it began.
 */
export const revokeRepoSetup = authMutation
    .input({ repoUrl: v.string().max(MAX_APPROVAL_REPO_URL), setupSha: v.string().max(SETUP_SHA_LENGTH) })
    .use(rateLimit("chat/update"))
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await requireOwnSignIn(ctx);

        // A malformed id is refused, not answered as a revocation that changed nothing.
        if (!isSetupSha(args.setupSha)) {
            throw new LunoraError("BAD_REQUEST", "The commit id must be 40 hexadecimal characters");
        }

        const repoUrl = approvalKeyOf(args.repoUrl);
        const prefs = await loadApprovalPrefs(ctx, ctx.user.userId);
        const approvals = prefs?.codingAgentSetupApprovals ?? [];
        const next = approvals.filter((entry) => !(approvalRepoKey(entry.repoUrl) === repoUrl && entry.setupSha === args.setupSha));

        if (next.length === approvals.length) {
            ctx.log.event("coding_agents.revoke_setup_missing", { approvals: approvals.length });

            return null;
        }

        await saveAiUserPreferences(
            ctx.db,
            prefs,
            ctx.user.userId,
            {
                codingAgentSetupApprovalAudit: withAuditEntry(prefs?.codingAgentSetupApprovalAudit, {
                    action: "withdraw",
                    at: ctx.now,
                    repoUrl,
                    setupSha: args.setupSha,
                }),
                codingAgentSetupApprovals: next,
            },
            ctx.user.activeOrganization?.id ?? null,
        );
        await ctx.scheduler.runAfter(0, internal.coding_agents.functions.publishSetupApprovalAudit, { userId: ctx.user.userId });

        ctx.log.event("coding_agents.revoke_setup", { approvals: next.length });

        return null;
    });

/** The commit ids `userId` approved to run setup for `repoUrl`, oldest first. */
export const getSetupApprovals = internalQuery
    .input({ repoUrl: v.string().max(MAX_APPROVAL_REPO_URL), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.array(v.string()))
    .query(async ({ args, ctx }) => {
        const prefs = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", args.userId))
            .unique();
        const key = approvalRepoKey(args.repoUrl);

        return (prefs?.codingAgentSetupApprovals ?? []).filter((entry) => approvalRepoKey(entry.repoUrl) === key).map((entry) => entry.setupSha);
    });

/**
 * Claim the right to open this run's PR: the owner's, finished, with a complete
 * diff, not already opened or in flight. Marks it `pending`, which is also what
 * makes a double click (or the auto-PR racing the button) start only one.
 */
export const beginPullRequest = internalMutation
    .input({ followUp: v.boolean(), runId: v.id("codingAgentRuns"), userId: v.string() })
    .output(
        v.union(
            v.object({
                baseBranch: v.string(),
                diff: v.string(),
                pollSeq: v.number(),
                prompt: v.string(),
                repoUrl: v.string(),
                /** Identifies this attempt (its `prStartedAt`); every later write for it must present it. */
                startedAt: v.number(),
                summary: v.optional(v.string()),
            }),
            v.object({ error: v.string() }),
        ),
    )
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || run.userId !== args.userId) {
            return { error: "Run not found" };
        }

        const { now } = ctx;

        // A stale `pending` is claimed again; its reaper may not have run.
        if (run.prStatus === "pending" && !isPullRequestStale(run, now)) {
            return { error: "A pull request for this run is already being opened." };
        }

        if (!canOpenPullRequest({ ...run, prStatus: undefined }) || !run.diff || !run.baseBranch) {
            return { error: "This run has no change that can be turned into a pull request." };
        }

        await patchById(ctx.db, "codingAgentRuns", run._id, {
            prFollowUp: args.followUp,
            prSandboxId: undefined,
            prStartedAt: now,
            prStatus: "pending",
            updatedAt: now,
        });

        // A reclaimed attempt's reaper may never have run, and its sandbox id is cleared above:
        // schedule the kill in this transaction so the claim and the cleanup commit together.
        // A failed kill leaves the sandbox to its own E2B lifetime (PR_SANDBOX_TIMEOUT_MS).
        if (run.prStatus === "pending" && run.prSandboxId !== undefined) {
            await ctx.scheduler.runAfter(0, internal.coding_agents.execute.killRunSandbox, { sandboxId: run.prSandboxId });
        }

        // Fails the attempt if its poll chain is lost; a no-op once it has ended or been claimed again.
        await ctx.scheduler.runAfter(PR_REAP_AFTER_MS, internal.coding_agents.execute.reapPullRequest, { runId: run._id, startedAt: now });

        return {
            baseBranch: run.baseBranch,
            diff: run.diff,
            pollSeq: run.pollSeq ?? 0,
            prompt: run.prompt,
            repoUrl: run.repoUrl,
            startedAt: now,
            ...(run.summary !== undefined && { summary: run.summary }),
        };
    });

/**
 * Attach the attempt's sandbox. Answers false when the attempt is no longer the
 * pending one (reclaimed, reaped or ended): the caller then owns a sandbox
 * nothing tracks and kills it.
 */
export const setPullRequestSandbox = internalMutation
    .input({ runId: v.id("codingAgentRuns"), sandboxId: v.string(), startedAt: v.number() })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || !isCurrentPullRequestAttempt(run, args.startedAt)) {
            return false;
        }

        await patchById(ctx.db, "codingAgentRuns", run._id, { prSandboxId: args.sandboxId, updatedAt: ctx.now });

        return true;
    });

/** What one PR poll needs, or `null` once no PR is in flight. */
export const getPullRequestForPoll = internalQuery
    .input({ runId: v.id("codingAgentRuns") })
    .output(
        v.union(
            v.object({
                baseBranch: v.string(),
                prompt: v.string(),
                repoUrl: v.string(),
                sandboxId: v.optional(v.string()),
                startedAt: v.number(),
                summary: v.optional(v.string()),
                userId: v.string(),
            }),
            v.null(),
        ),
    )
    .query(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || run.prStatus !== "pending" || !run.baseBranch) {
            return null;
        }

        return {
            baseBranch: run.baseBranch,
            prompt: run.prompt,
            repoUrl: run.repoUrl,
            ...(run.prSandboxId !== undefined && { sandboxId: run.prSandboxId }),
            startedAt: run.prStartedAt ?? run.updatedAt,
            ...(run.summary !== undefined && { summary: run.summary }),
            userId: run.userId,
        };
    });

/** Ends a `pending` PR attempt: the URL, or `failed`. Clears everything the attempt held. Answers whether the follow-ups were waiting on it. */
const endPullRequest = async (ctx: MutationCtx, run: RunDoc, log: string, prUrl?: string): Promise<boolean> => {
    await patchRow(ctx.db, "codingAgentRuns", run, {
        log: appendToLog(run.log, log),
        prFollowUp: undefined,
        prSandboxId: undefined,
        prStartedAt: undefined,
        prStatus: prUrl === undefined ? "failed" : undefined,
        ...(prUrl !== undefined && { prUrl }),
        updatedAt: ctx.now,
    });

    return run.prFollowUp === true;
};

/** End an in-flight PR: record the URL or the failure. Answers whether the follow-ups were waiting on it. */
export const completePullRequest = internalMutation
    .input({ log: v.string(), prUrl: v.optional(v.string()), runId: v.id("codingAgentRuns"), startedAt: v.number() })
    .output(v.object({ followUp: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        // Only the attempt it was started for may end it; a late one from before a retry changes nothing.
        if (!run || !isCurrentPullRequestAttempt(run, args.startedAt)) {
            return { followUp: false };
        }

        return { followUp: await endPullRequest(ctx, run, args.log, args.prUrl) };
    });

/**
 * The PR reaper's half: fail the attempt scheduled for `startedAt` if it is
 * still pending. A finished attempt, or one claimed again since (a different
 * `prStartedAt`), is left alone. Returns the sandbox to kill and whether the
 * follow-ups were waiting.
 */
export const expirePullRequest = internalMutation
    .input({ runId: v.id("codingAgentRuns"), startedAt: v.number() })
    .output(v.union(v.object({ followUp: v.boolean(), sandboxId: v.optional(v.string()) }), v.null()))
    .mutation(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run || !isCurrentPullRequestAttempt(run, args.startedAt)) {
            return null;
        }

        // The script may have pushed its branch before the PR was lost: name it.
        const followUp = await endPullRequest(
            ctx,
            run,
            `Could not open the pull request: timed out. If the branch ${prBranchName(run._id)} was pushed, it has no pull request; open one from it, or retry.\n`,
        );

        return { followUp, ...(run.prSandboxId !== undefined && { sandboxId: run.prSandboxId }) };
    });

/**
 * The run's result as a follow-up assistant message in the thread that
 * started it, under the coding agent's name, as a new turn on the thread's
 * active branch. Skipped when the thread is gone or no longer the owner's.
 */
export const postRunResult = internalMutation
    .input({ agentName: v.string(), runId: v.id("codingAgentRuns"), text: v.string(), threadId: v.string(), userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId as Id<"threads">);

        if (!thread || thread.deleted || thread.userId !== args.userId || isThreadLocked(thread)) {
            return null;
        }

        const last = await getMaxMessage(ctx, thread._id);
        // A branched thread: hang the reply off the leaf the user is looking at.
        // An unbranched one needs no explicit parent (the previous row is it).
        const leaf = thread.activeLeafMessageId ? await resolveLeafRow(ctx, thread._id, thread.activeLeafMessageId) : null;

        // The agent's report can quote what it read in the owner's files, terms included: in a shared thread it is stored masked with the
        // owner's. The thread is theirs, so their terms are on this shard and the `null` only satisfies the type.
        const masked = await maskRowsOnThisShard(ctx, thread, args.userId, [
            { message: { content: args.text, role: "assistant" as const }, status: "success" as const },
        ]);

        if (!masked) {
            return null;
        }

        await addMessagesHandler(ctx, {
            agentName: args.agentName,
            ...(masked.maskOwner !== undefined && { maskOwner: masked.maskOwner }),
            messages: masked.rows,
            overrideOrder: (last?.order ?? -1) + 1,
            ...(leaf && { parentMessageId: leaf._id }),
            threadId: thread._id,
            userId: args.userId,
        });

        await patchById(ctx.db, "threads", thread._id, { updatedAt: ctx.now });

        return null;
    });

/** The outcome a waiting task round turns into its answer. */
export const getRunForTaskRound = internalQuery
    .input({ runId: v.id("codingAgentRuns") })
    .output(
        v.union(
            v.object({
                diffStat: v.optional(v.string()),
                error: v.optional(v.string()),
                prUrl: v.optional(v.string()),
                status: vCodingAgentRunStatus,
                summary: v.optional(v.string()),
                taskId: v.optional(v.id("tasks")),
                taskRunId: v.optional(v.id("taskRuns")),
            }),
            v.null(),
        ),
    )
    .query(async ({ args, ctx }) => {
        const run = await ctx.db.get("codingAgentRuns", args.runId);

        if (!run) {
            return null;
        }

        return {
            ...(run.diffStat !== undefined && { diffStat: run.diffStat }),
            ...(run.error !== undefined && { error: run.error }),
            ...(run.prUrl !== undefined && { prUrl: run.prUrl }),
            status: run.status,
            ...(run.summary !== undefined && { summary: run.summary }),
            ...(run.taskId !== undefined && { taskId: run.taskId }),
            ...(run.taskRunId !== undefined && { taskRunId: run.taskRunId }),
        };
    });
