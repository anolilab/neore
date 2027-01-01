/**
 * Sub-agent runs — admission, the state machine and the public view.
 *
 * `delegateToSubAgent` (`chat/tools/delegate-to-sub-agent.ts`) hands a task to
 * a headless agent run in a NEW thread, linked to the delegating one by a
 * `threadRelationships` row (`branchType: "subagent"`). The tool returns at
 * once; the run happens on the jobs queue (`execute.ts`) and its answer is
 * posted back to the parent thread as a follow-up assistant message, as a
 * coding agent's is.
 *
 * A run is `queued` → `running` → `succeeded` | `failed` | `cancelled`. Only
 * `claimRun` starts one and only {@link finishRun} ends one, each checking the current
 * status first — so a redelivered job, or a late finish racing the reaper, is a
 * no-op rather than a second run or a second post. A one-shot child that stops on
 * an approval request goes `running` → `awaiting` ({@link markRunAwaiting}) and back
 * when its owner answers ({@link resumeRunForAnswer}); the continuation ends it
 * ({@link completeResumedRun}). The owner answers the request on the child's thread.
 *
 * A WORKER (`mode: "worker"`) is a sub-agent thread that outlives one run: its first run creates the
 * child thread, and every later dispatch — the lead's `messageWorker` tool call or the user typing in
 * the thread (`dispatchToWorker`) — is one more run row on the same thread. Admission charges nothing
 * for a worker run; the claim does, once, when the run leaves `queued`. A dispatch is deduped by a
 * `worker-dispatch` claim taken before the rate limit, so a redelivery returns the first run's receipt.
 *
 * Admission, in one transaction: an account that may run background work (not
 * anonymous, not being deleted), the parent thread owned by the caller, the
 * depth and fan-out caps (`logic.ts`), the `subAgents/run` rate limit, and one
 * charge to the task quotas (`tasks/account.ts:chargeRound`). Everything
 * enqueued lands on the calling shard — the thread owner's.
 */
import { markLeadChain, markOthersWords } from "../agent/others-words";
import { cutText } from "../lib/cut-text";
import { carriesQuotedLines } from "../chat/lib/attached-text";
import { callerSessionNotOwn } from "../auth/lib/caller-session";
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { MODEL_LOOKUP } from "@neore/ai/models";
import { stripHiddenText } from "@neore/ai/utils";
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { resolveLeafRow } from "../agent/branch-rows";
import { addMessagesHandler, getMaxMessage } from "../agent/messages";
import { maskRowsOnThisShard } from "../chat/sensitive-terms-store";
import { ASK_USER_TOOL_NAME } from "../chat/tools/ask-user-constants";
import { isQuestionRequest } from "./pending-question";
import { isChildRunThread } from "../chat/lib/typed-chat-kind";
import { isThreadStreaming } from "../agent/thread-streaming";
import { type EndedPause, isRunHeld, isRunHeldByReply, isSentByReply, isThreadHeld } from "../chat/lib/held-run";
import { inputHidesText } from "../chat/lib/input-hides-text";
import { clearAwaitingInput, insertThread, insertThreadRelationship, patchThread } from "../agent/table-writes";
import { hostOrganizationRefusal } from "../acp/lib/organization-cap";
import { sessionOfThread } from "../acp/lib/sessions";
import { startFailureMessage } from "../acp/lib/start";
import { openHostSession } from "../acp/lib/start-session";
import { isLiveStream } from "../chat/streaming/persistent/host";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { isDeviceInScope } from "../devices/lib/scope";
import { loadEligibleThread } from "../devices/internal";
import { isDeviceOnline } from "../devices/lib/state";
import { sha256Hex } from "../lib/crypto";
import { claimOnce, releaseClaim, WORKER_DISPATCH_CLAIM_TTL_MS, WORKER_DISPATCH_SCOPE, WORKER_STOP_SCOPE } from "../lib/claim-once";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { enqueueJob } from "../lib/job-queue";
import { patchById } from "../lib/patch";
import { currentShard, ROOT_SHARD_KEY } from "../lib/shard-context";
import { runAfterOnShard, runAfterWithRetry } from "../lib/shard-scheduler";
import { systemDb } from "../lib/rls/scope";
import { readLimitState } from "../lib/limit-state";
import { createRatelimit, type RateLimitKey } from "../lib/rate-limiter";
import { notifyQuietly } from "../notifications/notify";
import {
    ACCOUNT_CLOSED_MESSAGE,
    ACCOUNT_GONE_MESSAGE,
    admitAccount,
    chargeRound,
    DAILY_LIMIT_MESSAGE,
    loadTaskAccount,
    roundQuotaKeys,
} from "../tasks/account";
import { isTaskModelAllowed } from "../tasks/logic";
import { threadGateOutcome, throwUnlessGranted } from "../chat/lib/thread-gate";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { LEFT_ORGANIZATION_MESSAGE } from "../auth/lib/organization-policy";
import { isAccountClosed } from "../organization-security/access-rows";
import type { PendingToolRequest } from "../chat/lib/tool-approval-claim";
import { findPendingRequestOnLatestTurn, latestTurnRows, openRequestsOfLatestTurn, SUB_AGENT_RUN_ENDED_BY } from "../chat/lib/tool-approval-claim";
import { denyToolApprovalRun, isToolApprovalRunExpired, PENDING_APPROVAL_TTL_MS, pendingApprovalCutoff } from "../chat/lib/tool-approval-cleanup";
import { MAX_LENGTH } from "../lib/validators";
import { RUN_STALE_MS, RUN_WATCH_RETRY } from "../chat/lib/interrupted-run";
import { isAlwaysAllowRefused } from "../chat/lib/tool-permissions";
import { HOST_SESSION_BUSY_RETRY_MS, HOST_START_MAX_ATTEMPTS, hostRunActivity, hostStartRetryDelayMs, sendHostRunTurn } from "./host-runs";

import { mayBeTakenUp } from "../acp/lib/revive";
import { newestHostTurn, runsOnOwnWords } from "../acp/lib/own-words";
import { admittedThreadMessages } from "../agent/admitted-thread-db";
import { admitOwnedThread, requireOwnedThread } from "../agent/thread-read-access";
import { isThreadLocked, LOCKED_THREAD_TITLE } from "../lib/thread-lock";
import {
    beatWatchDecision,
    buildResultMessage,
    chainPauseProblem,
    chainWaitProblem,
    COMPLETION_MESSAGE_IDS_MAX,
    DELETED_QUEUE_CANCEL_MAX,
    DISPATCH_SOURCES,
    type DispatchSource,
    dispatchSourceProblem,
    distinctChildCount,
    INTERRUPTED_RUN_MESSAGE,
    intersectWithLeadTools,
    isActiveSubAgentStatus,
    isLoopLive,
    isWorkerLoopLive,
    nextQueuedWorkerRun,
    normalizeToolAllowlist,
    oneShotReapDue,
    postRetryDelayMs,
    postsBack,
    resolveSubAgentModel,
    resultContent,
    runDelivery,
    SUB_AGENT_APPROVAL_EXPIRED_MESSAGE,
    SUB_AGENT_MAX_PER_RUN,
    SUB_AGENT_MAX_TOOLS,
    SUB_AGENT_NAME,
    SUB_AGENT_POST_FAILURE_MAX_ATTEMPTS,
    SUB_AGENT_POST_MAX_ATTEMPTS,
    SUB_AGENT_REAP_SLACK_MS,
    SUB_AGENT_RUN_STATUSES,
    SUB_AGENT_SKILL_SLUG_MAX,
    SUB_AGENT_STALE_MS,
    SUB_AGENT_TASK_MAX,
    SUB_WORKER_QUIET_MS,
    subAgentCapProblem,
    subAgentRoom,
    truncateResult,
    WORKER_CLIENT_ID_MAX,
    WORKER_NAME_MAX,
    WORKER_POLICY_MAX_PER_HOUR,
    WORKER_STALE_MESSAGE,
    workerCurrentRun,
    workerFollowUp,
    workerPostFailure,
    workerReapDecision,
} from "./logic";
import type { vWorkerPolicy } from "./validators";
import { vDispatchSource, vHostRunnerRequest, vSubAgentRoleName, vSubAgentRunMode, vSubAgentRunRole, vSubAgentRunStatus } from "./validators";
import type { SubAgentRoleName, SubAgentRunRole } from "./roles";
import { isRoleModelAllowed, resolveHostRoleLaunch, resolveRoleLaunch } from "./roles";
import { policyOrganizationOf } from "../auth/lib/run-settings";
import { delegationProjectId, effectiveRoleSettings, roleCheckReads, roleModelRefusal } from "./role-settings";
import { takingReplyOutcome } from "./waits";

type RunDoc = Doc<"subAgentRuns">;

export interface CreateSubAgentRunArgs {
    /** The task, trigger or eval run whose chain this is (`chainSourceKey`); unset for the owner's chat. */
    chainSource?: string;
    /** The task round that chain is in (`taskRuns` id). */
    chainTaskRunId?: string;
    /** Who sent the dispatch; a lead's own call when unset. */
    dispatchedBy?: DispatchSource;
    /** An admin acting as the person is behind it (`subAgentRuns.impersonated`). */
    impersonated?: boolean;
    /** The organization that capped the dispatching run; used when the parent thread has no stored organization. */
    organizationId?: string;
    parentModel?: string;
    parentThreadId: string;
    /** The role the call named, already resolved against the settings (`createRun`); a worker's later runs copy its first's. */
    role?: SubAgentRunRole;
    skillSlug?: string;
    task: string;
    toolAllowlist?: string[];
    toolCallId?: string;
    userId: string;
}

/** The depth of `threadId`: 0 for a user's own thread, the run's depth for a sub-agent's thread. */
const threadDepth = async (ctx: Pick<QueryCtx, "db">, threadId: string): Promise<number> => {
    const run = await ctx.db
        .query("subAgentRuns")
        .withIndex("by_childThreadId", (q) => q.eq("childThreadId", threadId))
        .first();

    return run?.depth ?? 0;
};

/** Enough rows to see the cap is reached; never the whole history. */
const SUB_AGENT_MAX_SCAN = 10;

const countChildren = async (ctx: Pick<QueryCtx, "db">, parentThreadId: string, statuses: ReadonlyArray<RunDoc["status"]>): Promise<number> => {
    let count = 0;

    for (const status of statuses) {
        const rows = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", parentThreadId).eq("status", status))
            .take(SUB_AGENT_MAX_SCAN);

        count += rows.length;
    }

    return count;
};

interface CommonAdmission {
    account: NonNullable<Awaited<ReturnType<typeof loadTaskAccount>>>;
    allowlist: string[] | undefined;
    parent: Doc<"threads">;
    skillSlug: string | undefined;
    task: string;
}

/**
 * Who may delegate from a conversation: an account that may run background work (not anonymous, not being deleted) and owns the
 * conversation. It charges nothing; the admission and the read of what is left (`readDelegationRoom`) both ask it.
 */
const admitDelegator = async (
    ctx: QueryCtx,
    args: Pick<CreateSubAgentRunArgs, "parentThreadId" | "userId">,
): Promise<Pick<CommonAdmission, "account" | "parent"> | { error: string }> => {
    const admitted = await admitAccount(ctx, args.userId, "Sub-agents need an account. Sign up to delegate work to them.");

    if ("problem" in admitted) {
        return { error: admitted.problem };
    }

    if (await isAccountDeletionUnderway(ctx, args.userId)) {
        return { error: "This account is being deleted." };
    }

    // The child runs with the caller's tools and keys in a thread of theirs, so
    // only the parent thread's owner may delegate from it — not a collaborator.
    const parent = await ctx.db.get("threads", args.parentThreadId as Id<"threads">);

    if (!parent || parent.deleted || parent.userId !== args.userId) {
        return { error: "Only the owner of this conversation can delegate to sub-agents." };
    }

    // A conversation being hard-deleted starts nothing more: its runs are ending, and a new one would spend.
    if (isGoingThread(parent, ctx.now)) {
        return { error: "This chat is being deleted." };
    }

    return { account: admitted.account, parent };
};

/** The checks every run shares, in order: the task, the skill, the allowlist and who delegates ({@link admitDelegator}). */
const admitCommon = async (
    ctx: MutationCtx,
    args: Pick<CreateSubAgentRunArgs, "parentThreadId" | "skillSlug" | "task" | "toolAllowlist" | "userId">,
): Promise<CommonAdmission | { error: string }> => {
    // Hidden characters can carry instructions nobody reads; the worker's prompt never has them. Every dispatch (a person's, a lead's tool call) passes here.
    const task = stripHiddenText(args.task).text.trim();

    if (task.length === 0 || task.length > SUB_AGENT_TASK_MAX) {
        return { error: `The task must be between 1 and ${String(SUB_AGENT_TASK_MAX)} characters` };
    }

    const skillSlug = args.skillSlug?.trim() || undefined;

    if (skillSlug !== undefined && skillSlug.length > SUB_AGENT_SKILL_SLUG_MAX) {
        return { error: "Invalid skill" };
    }

    const allowlist = normalizeToolAllowlist(args.toolAllowlist);

    if ("error" in allowlist) {
        return allowlist;
    }

    const delegator = await admitDelegator(ctx, args);

    return "error" in delegator ? delegator : { ...delegator, allowlist: allowlist.tools, skillSlug, task };
};

/**
 * Whether a run of chain source `key` already waits for its owner's approval (`by_chainSource_and_status`): the admission
 * and the pause both read it, so a task or trigger has one waiting child at most. `false` for a chat-started chain.
 */
const chainHasWaitingRun = async (ctx: Pick<QueryCtx, "db">, key: string | undefined): Promise<boolean> => {
    if (key === undefined) {
        return false;
    }

    const waiting = await ctx.db
        .query("subAgentRuns")
        .withIndex("by_chainSource_and_status", (q) => q.eq("chainSource", key).eq("status", "awaiting"))
        .first();

    return waiting !== null;
};

const TOO_MANY_STARTS_MESSAGE = "You have started too many sub-agents recently. Try again later.";

/** The hourly limit on starting sub-agents. */
const startLimitKey = (account: CommonAdmission["account"]): RateLimitKey => `subAgents/run:${account.tier}`;

/** What a one-shot run is refused for before anything is charged: the fan-out, depth and chain caps, then the membership. */
const oneShotCaps = async (ctx: QueryCtx, parent: Doc<"threads">, args: Pick<CreateSubAgentRunArgs, "chainSource" | "organizationId" | "userId">) => {
    const parentDepth = await threadDepth(ctx, parent._id);
    // Every child ever started from the lead counts, a worker once however many runs it had.
    const counts = {
        activeChildren: await countChildren(ctx, parent._id, ["queued", "running", "awaiting"]),
        parentDepth,
        ...(parentDepth > 0 && { totalChildren: await lifetimeChildren(ctx, parent._id) }),
    };
    // The organization the run is stamped with: the lead chat's, or the one a temporary lead chat was started in, else the caller's.
    const organizationId = parent.organizationId ?? parent.capOrganizationId ?? args.organizationId;
    const problem =
        subAgentCapProblem(counts) ??
        chainWaitProblem(args.chainSource, await chainHasWaitingRun(ctx, args.chainSource)) ??
        (await membershipRefusal(ctx, organizationId, args.userId)) ??
        undefined;

    return { counts, organizationId, problem };
};

/**
 * How many sub-agents a run in this conversation may start now, by the checks of {@link admitSubAgentRun} and with nothing charged.
 * `refusal` is what the admission would answer when that is none.
 */
export const readDelegationRoom = async (
    ctx: QueryCtx,
    args: Pick<CreateSubAgentRunArgs, "chainSource" | "organizationId" | "parentThreadId" | "userId">,
): Promise<{ active?: number; canStart: number; refusal?: string }> => {
    const delegator = await admitDelegator(ctx, args);

    if ("error" in delegator) {
        return { canStart: 0, refusal: delegator.error };
    }

    const { account, parent } = delegator;
    const { counts, problem } = await oneShotCaps(ctx, parent, args);
    const active = counts.activeChildren;

    if (problem) {
        return { active, canStart: 0, refusal: problem };
    }

    // Each start takes one unit of every one of these.
    const starts = await readLimitState(ctx, startLimitKey(account), args.userId);
    const rounds = await Promise.all(roundQuotaKeys(account).map(async (key) => await readLimitState(ctx, key, args.userId)));

    if (starts.left < 1) {
        return { active, canStart: 0, refusal: TOO_MANY_STARTS_MESSAGE };
    }

    const roundsLeft = Math.min(...rounds.map(({ left }) => left));

    return roundsLeft < 1
        ? { active, canStart: 0, refusal: DAILY_LIMIT_MESSAGE }
        : { active, canStart: Math.min(subAgentRoom(counts), starts.left, roundsLeft) };
};

/**
 * Every admission check, charging the rate limit and quotas last; returns the
 * row to insert. A refusal is `{ error }` — for the model to read — rather than
 * a throw, so what a refused start consumed stays consumed, as in chat.
 */
export const admitSubAgentRun = async (
    ctx: MutationCtx,
    args: CreateSubAgentRunArgs,
): Promise<{ error: string } | { row: Omit<RunDoc, "_creationTime" | "_id"> }> => {
    const common = await admitCommon(ctx, args);

    if ("error" in common) {
        return common;
    }

    const { account, allowlist, parent, skillSlug, task } = common;
    const { counts, organizationId, problem } = await oneShotCaps(ctx, parent, args);

    if (problem) {
        return { error: problem };
    }

    const { ok } = await createRatelimit(startLimitKey(account), ctx.db as never).limit(args.userId);

    if (!ok) {
        return { error: TOO_MANY_STARTS_MESSAGE };
    }

    if (!(await chargeRound(ctx, args.userId, account))) {
        return { error: DAILY_LIMIT_MESSAGE };
    }

    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    const now = Date.now();

    return {
        row: {
            ...(args.chainSource !== undefined && { chainSource: args.chainSource }),
            ...(args.chainTaskRunId !== undefined && { chainTaskRunId: args.chainTaskRunId }),
            createdAt: now,
            depth: counts.parentDepth + 1,
            dispatchedBy: args.dispatchedBy ?? "lead",
            ...(args.impersonated && { impersonated: true as const }),
            organizationId,
            parentModel: args.parentModel,
            parentThreadId: parent._id,
            ...(args.role && { role: args.role }),
            skillSlug,
            status: "queued",
            task,
            toolAllowlist: allowlist,
            toolCallId: args.toolCallId,
            updatedAt: now,
            userId: args.userId,
        },
    };
};

// ─── Workers ─────────────────────────────────────────────────────────────────

/** Why a worker dispatch was refused; `kind` picks the error a person-facing procedure throws. */
export interface WorkerRefusal {
    error: string;
    kind: "archived" | "forbidden" | "limit" | "not_found" | "other";
}

export interface WorkerRunArgs extends CreateSubAgentRunArgs {
    /** The worker's child thread; unset creates a worker. */
    childThreadId?: string;
    /** A user-typed dispatch's dedupe key; a lead's dispatch carries `toolCallId` instead. */
    clientId?: string;
    /** Set by a tool call of a coding agent's chat on a computer, and needed there: the turn it was admitted in, and whether the person said yes to it or it runs on their Auto. */
    fromComputer?: { turnId: string; wasAsked: boolean };
    /** Set by a tool call of a headless run: nobody there can approve, so a host worker is out of reach. */
    headless?: boolean;
    /** The lead run's effective tool names; unset when a person creates the worker. */
    leadTools?: string[];
    /** A new worker's model. */
    model?: string;
    /** A new worker's name, which is its thread title. */
    name?: string;
    /** Nothing but what the person typed, in their own sign-in, is in a user-typed dispatch. */
    ownWords?: boolean;
    /**
     * Where a new worker's runs execute: a coding agent on one of the caller's computers, for a pair that computer offered.
     * A worker keeps the runner its first run had; asking an existing worker for another is refused.
     */
    runner?: HostRunnerRequest;
}

export interface HostRunnerRequest {
    agentKey: string;
    deviceId: string;
    folderId: string;
    kind: "host";
}

export interface WorkerReceipt {
    runId: Id<"subAgentRuns">;
    state: RunDoc["status"];
    workerId: string;
}

/** Runs of one worker read to find its latest or active one; a worker has one active run at a time. */
const WORKER_RUNS_CHECKED = 20;

/** A worker's first run: it holds the lead, the depth, the runner and the tool allowlist every later run copies. */
const workerOrigin = async (ctx: Pick<MutationCtx | QueryCtx, "db">, childThreadId: string): Promise<RunDoc | null> => {
    const origin = await ctx.db
        .query("subAgentRuns")
        .withIndex("by_childThreadId", (q) => q.eq("childThreadId", childThreadId))
        .first();

    return origin?.mode === "worker" ? origin : null;
};

/** Pages of cancelled runs `latestWorkerRuns` reads looking for a stopped loop that may still be unwinding. */
const CANCELLED_PAGES_CHECKED = 4;

/**
 * The worker's newest runs, newest first by `createdAt`, plus the queued and running ones, and the cancelled
 * ones down to the newest that started (a stopped loop may still be unwinding), however old: a burst of newer cancelled messages
 * must not push a live run out of view, or a second one would start beside it. Admission keeps `createdAt` strictly increasing per worker, so the order is the order
 * the messages were sent even when `_creationTime` ties.
 */
const latestWorkerRuns = async (ctx: Pick<MutationCtx | QueryCtx, "db">, childThreadId: string): Promise<RunDoc[]> => {
    const recent = await ctx.db
        .query("subAgentRuns")
        .withIndex("by_childThreadId", (q) => q.eq("childThreadId", childThreadId))
        .order("desc")
        .take(WORKER_RUNS_CHECKED);
    const seen = new Set<string>(recent.map((run) => run._id));
    const older: RunDoc[] = [];

    for (const status of ["running", "queued"] as const) {
        const live = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_childThreadId_and_status", (q) => q.eq("childThreadId", childThreadId).eq("status", status))
            .order("desc")
            .take(WORKER_RUNS_CHECKED);

        older.push(...live.filter((run) => !seen.has(run._id)));
    }

    // Only the newest cancelled run that started can still have a loop unwinding (nothing starts beside a live
    // loop), but runs cancelled while queued never started and can sit above it in any number. The scan stops after
    // a few pages so a long history is not re-read on every lookup; a loop past them is still released by the reaper.
    let cursor: string | null = null;

    for (let done = false, pages = 0; !done && pages < CANCELLED_PAGES_CHECKED; pages += 1) {
        const page = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_childThreadId_and_status", (q) => q.eq("childThreadId", childThreadId).eq("status", "cancelled"))
            .order("desc")
            .paginate({ cursor, numItems: WORKER_RUNS_CHECKED });

        older.push(...page.page.filter((run) => !seen.has(run._id)));
        cursor = page.continueCursor;
        done = page.isDone || page.page.some((run) => run.startedAt !== undefined);
    }

    return [...recent, ...older].toSorted((a, b) => b.createdAt - a.createdAt);
};

/**
 * Puts a queued run on the jobs queue, in the caller's transaction, with its reaper for a one-shot
 * run. A worker run's reaper starts at its claim (`claimQueuedRun`), so a run that waits in line, or
 * for a consumer, never runs its clock down while it has not started.
 */
const startQueuedRun = async (ctx: MutationCtx, run: Pick<RunDoc, "_id" | "mode" | "runner">): Promise<void> => {
    if (run.runner?.kind === "host") {
        await startHostRun(ctx, run._id);

        return;
    }

    // Their own queue: a lead waiting for this run holds a jobs-queue invocation, and a queue adds no consumer while a
    // batch is processing, so on the same queue the run could sit behind its own waiter.
    await enqueueJob(internal.sub_agents.execute.runSubAgent, { runId: run._id }, { queue: "subAgents" });

    if (run.mode !== "worker") {
        await ctx.scheduler.runAfter(SUB_AGENT_STALE_MS, internal.sub_agents.functions.reapRun, { runId: run._id });
    }
};

/** Whether a run's computer may still be used in its lead conversation's project (the device tools' scope rule). */
const isHostInLeadScope = async (ctx: MutationCtx, run: Pick<RunDoc, "parentThreadId" | "runner" | "userId">): Promise<boolean> => {
    const deviceId = run.runner?.kind === "host" ? ctx.db.normalizeId("devices", run.runner.deviceId) : null;
    const device = deviceId ? await ctx.db.devices.findFirst({ where: { _id: deviceId, userId: run.userId } }) : null;
    const lead = await systemDb(ctx).get("threads", run.parentThreadId as Id<"threads">);

    return device !== null && lead !== null && isDeviceInScope(device, lead.projectId);
};

/**
 * `LEFT_ORGANIZATION_MESSAGE` when the owner is no longer a member of the run's organization, else `null`. Checked before
 * anything is charged: such a run would fail when it starts (`runHeadlessAgent` refuses it), so it must not cost a round.
 */
const membershipRefusal = async (ctx: QueryCtx, organizationId: string | null | undefined, userId: string): Promise<string | null> =>
    organizationId && !(await getMemberByOrganizationAndUser(ctx, organizationId, userId, "primary")) ? LEFT_ORGANIZATION_MESSAGE : null;

/**
 * Starts a host run in the caller's transaction: claims it (no charge: the agent bills its own account) and sends its
 * message as the `acp_send` call. A host that cannot be reached fails the run at once, through {@link finishRun}, so the
 * lead hears a failure like any other and the queue moves on. A computer that is only busy (its open-call budget is spent,
 * or a turn holds the session) is not a failure: the run goes back to the head of the line and
 * {@link retryHostRunStart} tries it again, so the messages behind it wait too instead of meeting the same refusal.
 */
const startHostRun = async (ctx: MutationCtx, runId: Id<"subAgentRuns">): Promise<void> => {
    const claimed = await claimQueuedRun(ctx, runId);

    if (!claimed) {
        return;
    }

    // A message that waited in line is sent under the rule it was admitted by: the lead may have been shared since.
    if (!(await loadEligibleThread({ db: systemDb(ctx) }, claimed.parentThreadId as Id<"threads">, claimed.userId))) {
        await finishRun(ctx, runId, { error: HOST_NEEDS_OWN_CONVERSATION, kind: "failed" });

        return;
    }

    // ...and the computer's projects may have changed, or the lead moved to another project.
    if (!(await isHostInLeadScope(ctx, claimed))) {
        await finishRun(ctx, runId, { error: HOST_OUT_OF_SCOPE, kind: "failed" });

        return;
    }

    // Read again here: a turn can wait behind another for a long time, and meanwhile the owner may have left the
    // organization or the organization may have tightened its cap.
    const refused = await hostOrganizationRefusal(ctx, claimed.organizationId, claimed.userId);

    if (refused) {
        await finishRun(ctx, runId, { error: refused, kind: "failed" });

        return;
    }

    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    const sent = await sendHostRunTurn(ctx, claimed, Date.now());

    if (!("error" in sent)) {
        return;
    }

    // A turn that holds the session ends by itself, so a run waiting behind a long one is not failed for the wait.
    const attempts = (claimed.hostStartAttempts ?? 0) + (sent.holdsSession === true ? 0 : 1);

    if (!sent.retry || attempts >= HOST_START_MAX_ATTEMPTS) {
        await finishRun(ctx, runId, { error: sent.error, kind: "failed" });

        return;
    }

    await putHostRunBack(ctx, claimed, attempts, sent.holdsSession === true ? HOST_SESSION_BUSY_RETRY_MS : hostStartRetryDelayMs(attempts));
};

/**
 * Undoes a host run's claim after a busy answer and schedules the next try. The run keeps its place at the head of the
 * line, so a later message is never started ahead of it (`claimQueuedRun` starts the head only). A retry that finds
 * the run started, cancelled or ended is a no-op: the claim decides, so a duplicate retry is harmless.
 */
const putHostRunBack = async (ctx: MutationCtx, run: RunDoc, attempts: number, delayMs: number): Promise<void> => {
    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    const now = Date.now();

    await patchById(ctx.db, "subAgentRuns", run._id, { hostStartAttempts: attempts, startedAt: undefined, status: "queued", updatedAt: now });

    const worker = run.childThreadId ? await ctx.db.get("threads", run.childThreadId as Id<"threads">) : null;

    // The claim marked the thread running; a reply the person started there meanwhile keeps it so.
    if (worker?.status === "running" && !(await isThreadStreaming(ctx, worker._id))) {
        await patchThread(ctx.db, worker._id, { status: "active", updatedAt: now });
    }

    await ctx.scheduler.runAfter(delayMs, internal.sub_agents.functions.retryHostRunStart, { runId: run._id });
};

/** Tries again to start a host run that met a busy computer (a no-op unless it is still the queued head of its line). */
export const retryHostRunStart = internalMutation
    .input({ runId: v.id("subAgentRuns") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await startHostRun(ctx, args.runId);

        return null;
    });

/** Lifetime runs of a lead read to count its distinct children; the depth cap keeps real counts tiny. */
const SUB_AGENT_LIFETIME_SCAN = 200;

const lifetimeChildren = async (ctx: Pick<QueryCtx, "db">, parentThreadId: string): Promise<number> => {
    const runs: RunDoc[] = [];

    for (const status of ["queued", "running", "awaiting", "succeeded", "failed", "cancelled"] as const) {
        runs.push(
            ...(await ctx.db
                .query("subAgentRuns")
                .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", parentThreadId).eq("status", status))
                .take(SUB_AGENT_LIFETIME_SCAN)),
        );
    }

    return distinctChildCount(runs);
};

/** The run an earlier delivery of this dispatch inserted, if any. */
const findDispatchedRun = async (ctx: Pick<MutationCtx, "db">, args: WorkerRunArgs): Promise<RunDoc | null> => {
    if (args.toolCallId !== undefined) {
        return await ctx.db
            .query("subAgentRuns")
            .withIndex("by_user_and_toolCallId", (q) => q.eq("userId", args.userId).eq("toolCallId", args.toolCallId))
            .first();
    }

    if (args.childThreadId !== undefined) {
        const recent = await latestWorkerRuns(ctx, args.childThreadId);

        return recent.find((run) => run.clientId === args.clientId) ?? null;
    }

    // A worker being created has no thread yet: its first run is among the lead's.
    for (const status of ["queued", "running", "awaiting", "succeeded", "failed", "cancelled"] as const) {
        const runs = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", args.parentThreadId).eq("status", status))
            .order("desc")
            .take(SUB_AGENT_LIFETIME_SCAN);
        const found = runs.find((run) => run.clientId === args.clientId && run.userId === args.userId);

        if (found) {
            return found;
        }
    }

    return null;
};

const HOST_NEEDS_A_PERSON = "Messaging a worker on a computer needs a person in the conversation to approve it, so a background run cannot do it.";

const HOST_NEEDS_OWN_CONVERSATION =
    "A worker on a computer can only be used from a conversation that is yours alone: not shared, public, a group chat or a messenger conversation.";

const HOST_NO_TOOLS_OR_SKILL =
    "A worker on a computer takes no tool list or skill: the coding agent there uses its own tools, each asked for on the computer, and only the task text reaches it.";

const TOO_MANY_HOST_STARTS = "You have started too many agents on your computers recently. Try again later.";

const HOST_OUT_OF_SCOPE = "That computer is not allowed in this conversation's project. Change which projects it may be used in, in its settings.";

const HOST_NOT_APPROVED = "That agent is not approved for that folder on this computer. Approve it in the desktop app first.";

/** The offered pair a new host worker will run, from the caller's own computer; null for a cloud worker. */
const resolveHostRunner = async (
    ctx: MutationCtx,
    args: Pick<WorkerRunArgs, "runner" | "userId">,
): Promise<{ device: Doc<"devices">; offer: NonNullable<Doc<"devices">["acpOffers"]>[number] } | { error: string } | null> => {
    if (args.runner === undefined) {
        return null;
    }

    const deviceId = ctx.db.normalizeId("devices", args.runner.deviceId);
    const device = deviceId ? await ctx.db.devices.findFirst({ where: { _id: deviceId, userId: args.userId } }) : null;
    // Only a pair that computer itself offered (approved in its own window): Rust checks it again when the call arrives.
    const offer = device?.acpOffers?.find((candidate) => candidate.agentKey === args.runner!.agentKey && candidate.folderId === args.runner!.folderId);

    if (!device?.encryptedSecret || !offer) {
        return { error: HOST_NOT_APPROVED };
    }

    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    if (!isDeviceOnline(device, Date.now())) {
        return { error: "That computer is not online." };
    }

    return { device, offer };
};

const HOUR_MS = 60 * 60_000;

/** Worker runs of one lead's readable in the last hour: enough rows to see a limit is reached. */
const DISPATCHES_COUNTED = 200;

/**
 * How many dispatches the lead's workers received in the last hour, for its policy's `maxDispatchesPerHour`.
 *
 * Reads the user's newest runs across every conversation and filters to this lead, so it is exact only
 * while the user has at most {@link DISPATCHES_COUNTED} runs an hour: the `subAgents/run` rate limit (10 an hour
 * on free, 60 on premium) is what guarantees that. Raise that limit past the window and this undercounts, and the cap with it.
 */
export const dispatchesInLastHour = async (ctx: Pick<QueryCtx, "db">, userId: string, parentThreadId: string, now: number): Promise<number> => {
    const recent = await ctx.db
        .query("subAgentRuns")
        .withIndex("by_user_and_createdAt", (q) => q.eq("userId", userId).gte("createdAt", now - HOUR_MS))
        .take(DISPATCHES_COUNTED);

    return recent.filter((run) => run.mode === "worker" && run.parentThreadId === parentThreadId).length;
};

/**
 * Why a coding agent on the person's computer may not start one more worker from its chat (`acp/own-tools.ts`), or `undefined`. Such an agent goes on for
 * hours and the person's Auto can let it start workers unasked, so each turn has a number of its own, and a worker's agent starts none: agents never
 * start agents without end. A worker the person starts from that chat is theirs, and is not counted.
 */
const computerLeadProblem = async (
    ctx: Pick<QueryCtx, "db">,
    parent: Doc<"threads">,
    { fromComputer, userId }: Pick<WorkerRunArgs, "fromComputer" | "userId">,
): Promise<string | undefined> => {
    if (isChildRunThread(parent) || (await threadDepth(ctx, parent._id)) > 0) {
        return "A worker cannot start workers from a computer. Do this part of the work yourself.";
    }

    // Locked since the call was admitted: the lock ends no turn that runs.
    if (isThreadLocked(parent)) {
        return "This chat is locked, so nothing was started.";
    }

    const turn = await newestHostTurn(ctx, parent._id);

    // Read again here: the turn the call was admitted in can have ended, and another begun, since.
    if (
        fromComputer === undefined ||
        turn === null ||
        !isLiveStream(turn) ||
        turn.hostTurnId !== fromComputer.turnId ||
        turn.hostImpersonated === true ||
        turn.hostOrigin !== undefined ||
        (!fromComputer.wasAsked && !(await runsOnOwnWords(ctx, { threadId: parent._id, turnId: fromComputer.turnId, userId })))
    ) {
        return "The turn you were asked in is over, so nothing was started.";
    }

    const since = await ctx.db
        .query("subAgentRuns")
        .withIndex("by_user_and_createdAt", (q) => q.eq("userId", userId).gte("createdAt", turn._creationTime))
        .take(DISPATCHES_COUNTED);
    const started = since.filter((run) => run.parentThreadId === parent._id && run.toolCallId !== undefined).length;

    // More runs than are read cannot be counted: as many as may start are taken to have.
    return started >= SUB_AGENT_MAX_PER_RUN || since.length === DISPATCHES_COUNTED
        ? `You can start at most ${String(SUB_AGENT_MAX_PER_RUN)} workers in one turn. Do the rest of the work yourself.`
        : undefined;
};

/**
 * Admits and inserts one worker run, creating the worker's child thread when `childThreadId` is
 * unset. The dispatch is claimed first (`worker-dispatch`), before the rate limit and the insert: a
 * redelivery finds its claim taken and gets the first run back with `created: false`, consuming
 * nothing. A refusal after the claim gives it back, so a retry of the same key is not read as a
 * replay. Charges nothing: a worker run is charged when it is claimed (`claimQueuedRun`).
 *
 * Tools: a new worker's are the requested names the lead could call itself (`leadTools`), or all of
 * the lead's when none are named; a later run copies the worker's first. Depth, runner and lead are
 * the first run's too.
 */
export const admitWorkerRun = async (ctx: MutationCtx, args: WorkerRunArgs): Promise<WorkerRefusal | { created: boolean; idle: boolean; run: RunDoc }> => {
    const other = (error: string): WorkerRefusal => {
        return { error, kind: "other" };
    };
    const dispatchId = args.toolCallId ?? args.clientId;

    if (dispatchId === undefined || dispatchId.length === 0 || dispatchId.length > WORKER_CLIENT_ID_MAX) {
        return other("A dispatch needs an id.");
    }

    const common = await admitCommon(ctx, args);

    if ("error" in common) {
        return other(common.error);
    }

    const { account, parent, skillSlug, task } = common;
    let origin: RunDoc | null = null;
    let child: Doc<"threads"> | null = null;

    if (args.childThreadId !== undefined) {
        child = await ctx.db.get("threads", args.childThreadId as Id<"threads">);
        origin = await workerOrigin(ctx, args.childThreadId);

        if (!child || child.deleted || child.userId !== args.userId || !origin || origin.parentThreadId !== parent._id) {
            return { error: "Worker not found.", kind: "not_found" };
        }
    }

    const claimKey = args.toolCallId === undefined ? `client:${args.childThreadId ?? args.parentThreadId}:${dispatchId}` : `tool:${args.userId}:${dispatchId}`;

    if (!(await claimOnce(ctx, WORKER_DISPATCH_SCOPE, claimKey, WORKER_DISPATCH_CLAIM_TTL_MS, args.userId))) {
        const dispatched = await findDispatchedRun(ctx, args);

        return dispatched ? { created: false, idle: false, run: dispatched } : other("This dispatch was already handled.");
    }

    const refuse = async (refusal: WorkerRefusal): Promise<WorkerRefusal> => {
        await releaseClaim(ctx, WORKER_DISPATCH_SCOPE, claimKey);

        return refusal;
    };

    // An existing worker keeps its runner; a request for another is refused rather than followed.
    if (origin && args.runner !== undefined) {
        const session = origin.runner?.kind === "host" ? await sessionOfThread(ctx, args.childThreadId as Id<"threads">) : null;

        if (!session || session.deviceId !== args.runner.deviceId || session.agentKey !== args.runner.agentKey || session.folderId !== args.runner.folderId) {
            return await refuse(other("A worker keeps the runner it started with."));
        }
    }

    // The runner this dispatch reaches: the worker's own, or the one a new worker was asked for.
    const runnerKind = origin?.runner?.kind ?? args.runner?.kind ?? "headless";
    // The lead's policy, before the caps and the rate limit: a source it refuses consumes nothing.
    const source = args.dispatchedBy ?? "lead";
    const sourceProblem = dispatchSourceProblem({ policy: parent.workerPolicy, runner: { kind: runnerKind }, source });

    if (sourceProblem) {
        return await refuse({ error: sourceProblem, kind: "forbidden" });
    }

    // Only a tool call of the agent on the computer has a call's id there: no cloud agent runs in such a chat.
    const computerStart = args.fromComputer !== undefined || (parent.runner === "host" && args.toolCallId !== undefined);
    const computerProblem = computerStart ? await computerLeadProblem(ctx, parent, args) : undefined;

    if (computerProblem !== undefined) {
        return await refuse({ error: computerProblem, kind: "limit" });
    }

    // An agent on a computer acts with the user's rights there: a person in the conversation must stand behind each message.
    // The tool asks first (`needsApproval`); a headless run cannot be asked, and an unattended source never was.
    if (runnerKind === "host" && (args.headless === true || (source !== "lead" && source !== "user"))) {
        return await refuse({ error: HOST_NEEDS_A_PERSON, kind: "forbidden" });
    }

    // The same rule as the device tools: the agent acts with the user's rights on their computer, so nobody else's text may
    // be in the lead's context. The grant lookup decides past RLS: a hidden grant row must not read as "not shared".
    if (runnerKind === "host" && !(await loadEligibleThread({ db: systemDb(ctx) }, parent._id, args.userId))) {
        return await refuse({ error: HOST_NEEDS_OWN_CONVERSATION, kind: "forbidden" });
    }

    // The owner must still be a member, before anything is created or charged; a worker on a computer also needs the
    // organization's cap at `auto` (`hostOrganizationRefusal`), before any thread, session or start call exists. A new worker
    // takes the organization its thread is stamped with; an existing one keeps its own.
    // A chat moved out of an organization keeps `organizationId: ""`: on a computer it is read as none, as the admission of its agent's calls reads it.
    const parentOrganizationId = computerStart ? parent.organizationId || undefined : parent.organizationId;
    const newWorkerOrganizationId = parentOrganizationId ?? parent.capOrganizationId ?? args.organizationId;
    const workerOrganizationId = child?.organizationId ?? newWorkerOrganizationId;
    const organizationRefusal =
        runnerKind === "host"
            ? await hostOrganizationRefusal(ctx, workerOrganizationId, args.userId)
            : await membershipRefusal(ctx, workerOrganizationId, args.userId);

    if (organizationRefusal) {
        return await refuse({ error: organizationRefusal, kind: "forbidden" });
    }

    // Only the task text reaches a coding agent on a computer: a tool list or skill the caller asks for would read as a
    // limit that nothing applies there. (The lead's own tool names, which a cloud worker inherits, are not one: a host
    // worker never stores them, below.)
    if (runnerKind === "host" && (common.allowlist !== undefined || skillSlug !== undefined)) {
        return await refuse(other(HOST_NO_TOOLS_OR_SKILL));
    }

    const host = origin ? null : await resolveHostRunner(ctx, args);

    if (host && "error" in host) {
        return await refuse(other(host.error));
    }

    // A computer limited to some projects runs work only for conversations in them, the rule the device tools follow.
    if (runnerKind === "host") {
        const runner = origin?.runner ?? args.runner;
        const deviceId = runner && "deviceId" in runner ? ctx.db.normalizeId("devices", runner.deviceId) : null;
        const device = deviceId ? await ctx.db.devices.findFirst({ where: { _id: deviceId, userId: args.userId } }) : null;

        if (!device || !isDeviceInScope(device, parent.projectId)) {
            return await refuse(other(HOST_OUT_OF_SCOPE));
        }
    }

    const hourlyCap = parent.workerPolicy?.maxDispatchesPerHour;

    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    if (hourlyCap !== undefined && (await dispatchesInLastHour(ctx, args.userId, parent._id, Date.now())) >= hourlyCap) {
        return await refuse({ error: "This conversation has reached its hourly limit for worker messages.", kind: "limit" });
    }

    // Whether the worker has no run going or waiting, so this one starts at once.
    let idle = true;
    // The newest run's `createdAt`: a message sent in the same millisecond still queues behind it.
    let newestRunAt = 0;

    if (child && origin) {
        if (child.status === "archived") {
            return await refuse({ error: "This worker is archived. Restore it to message it again.", kind: "archived" });
        }

        if (isThreadLocked(child)) {
            return await refuse(other("This worker is locked."));
        }

        const recent = await latestWorkerRuns(ctx, child._id);

        idle = recent.every((run) => !isActiveSubAgentStatus(run.status) && !isWorkerLoopLive(run));
        newestRunAt = recent[0]?.createdAt ?? 0;
    }

    let allowlist = origin?.toolAllowlist;

    if (!origin) {
        const tools = intersectWithLeadTools(common.allowlist, args.leadTools);

        if ("error" in tools) {
            return await refuse(other(tools.error));
        }

        // A host worker keeps no tool list: its agent uses its own tools, each asked for on the computer.
        allowlist = runnerKind === "host" ? undefined : tools.tools;
    }

    const depth = origin?.depth ?? (await threadDepth(ctx, parent._id)) + 1;
    // A message to an existing worker starts no new child, so only a new worker meets the lifetime cap.
    const capProblem = subAgentCapProblem({
        activeChildren: await countChildren(ctx, parent._id, ["queued", "running", "awaiting"]),
        parentDepth: depth - 1,
        ...(depth > 1 && !origin && { totalChildren: await lifetimeChildren(ctx, parent._id) }),
    });

    if (capProblem) {
        return await refuse(other(capProblem));
    }

    // Opening a session is starting an agent on a computer, so it spends the budget `startHostSession` spends. It is
    // read before anything is spent: a refusal here is an answer, not a thrown error, so a spent sub-agent start would stay
    // spent for a worker that was never created.
    const startLimit = host ? createRatelimit(`hosts/start:${account.tier}`, ctx.db as never) : null;

    const startsLeft = startLimit ? await startLimit.getRemaining(args.userId) : null;

    if (startsLeft && startsLeft.remaining < 1) {
        return await refuse({ error: TOO_MANY_HOST_STARTS, kind: "limit" });
    }

    const { ok } = await createRatelimit(startLimitKey(account), ctx.db as never).limit(args.userId);

    if (!ok) {
        return await refuse({ error: TOO_MANY_STARTS_MESSAGE, kind: "limit" });
    }

    const startSpent = startLimit ? await startLimit.limit(args.userId) : null;

    if (startSpent && !startSpent.ok) {
        return await refuse({ error: TOO_MANY_HOST_STARTS, kind: "limit" });
    }

    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    const now = Date.now();
    let childThreadId = child?._id;

    if (!childThreadId) {
        const name = cutText(args.name?.trim() || task.split("\n", 1)[0]!, WORKER_NAME_MAX);
        const model = resolveSubAgentModel({
            defaultModel: DEFAULT_CHAT_MODEL,
            isAllowed: (id) => isTaskModelAllowed(id, (lookupId) => MODEL_LOOKUP.get(lookupId)),
            parentModel: args.parentModel,
            // A role's model passed the same rule at `createRun`, so it is the one picked.
            preferredModel: args.role?.model ?? args.model,
        });

        childThreadId = await insertThread(ctx.db, {
            createdAt: now,
            // A host worker runs on its agent, not on a cloud model.
            model: host ? host.offer.agentKey : model,
            ...(!host && args.role?.reasoningEffort !== undefined && { reasoningEffort: args.role.reasoningEffort }),
            organizationId: newWorkerOrganizationId,
            ...(host && { runner: "host" as const }),
            status: "active",
            tags: ["sub-agent", "worker"],
            title: name,
            updatedAt: now,
            userId: args.userId,
        });
        await insertThreadRelationship(ctx.db, {
            branchPoint: 0,
            branchType: "subagent",
            createdAt: now,
            parentThreadId: parent._id,
            threadId: childThreadId,
            userId: args.userId,
        });

        if (host) {
            // A chat that works in a worktree of its own keeps its agents out of the shared folder: the worker gets one as well, or does not start.
            const lead = computerStart ? await sessionOfThread(ctx, parent._id) : null;
            const inWorktree = lead?.worktreeId !== undefined || lead?.fanOutId !== undefined;
            const opened = await openHostSession(
                ctx,
                {
                    asks: computerStart,
                    device: host.device,
                    hostSessionId: `sub-${await sha256Hex(`${args.userId}:${childThreadId}`)}`,
                    offer: host.offer,
                    ...(inWorktree && { onlyInWorktree: true, worktree: {} }),
                    origin: undefined,
                    originPrompted: false,
                    threadId: childThreadId,
                    userId: args.userId,
                },
                now,
            );

            // Thrown, not returned: the thread, the session and the claim are written, and only a throw takes them back.
            if ("error" in opened) {
                throw new LunoraError("BAD_REQUEST", startFailureMessage(opened.error));
            }
        }
    }

    const row: Omit<RunDoc, "_creationTime" | "_id"> = {
        ...(args.chainSource !== undefined && { chainSource: args.chainSource }),
        ...(args.chainTaskRunId !== undefined && { chainTaskRunId: args.chainTaskRunId }),
        childThreadId,
        clientId: args.toolCallId === undefined ? args.clientId : undefined,
        createdAt: Math.max(now, newestRunAt + 1),
        depth,
        dispatchedBy: args.dispatchedBy ?? "lead",
        ...(args.impersonated && { impersonated: true as const }),
        ...((origin ? origin.leadOnComputer : computerStart) && { leadOnComputer: true as const }),
        mode: "worker",
        // An existing worker keeps the organization its thread was stamped with, so a follow-up is capped as the first run was.
        organizationId: workerOrganizationId,
        ...(args.ownWords === true && { ownWords: true as const }),
        parentModel: args.parentModel,
        parentThreadId: parent._id,
        runner: origin?.runner ?? (host ? { deviceId: host.device._id, kind: "host" } : { kind: "headless" }),
        // A worker keeps the role its first run launched with, as it keeps its skill.
        ...((origin ? origin.role : args.role) && { role: origin ? origin.role : args.role }),
        skillSlug: origin?.skillSlug ?? skillSlug,
        status: "queued",
        task,
        toolAllowlist: allowlist,
        toolCallId: args.toolCallId,
        updatedAt: now,
        userId: args.userId,
    };

    const runId = await ctx.db.insert("subAgentRuns", row);

    return { created: true, idle, run: { ...row, _creationTime: now, _id: runId } };
};

/**
 * Admits a worker run. One that finds the worker idle is enqueued with its reaper; one that finds a
 * run going or waiting stays `queued` and is started by {@link finishRun} when its turn comes. It
 * still counts toward the lead's concurrent cap, so queueing never widens it.
 */
export const dispatchWorkerRun = async (ctx: MutationCtx, args: WorkerRunArgs): Promise<WorkerRefusal | WorkerReceipt> => {
    const admitted = await admitWorkerRun(ctx, args);

    if ("error" in admitted) {
        return admitted;
    }

    if (admitted.created && admitted.idle) {
        await startQueuedRun(ctx, admitted.run);
    }

    // A host run starts (or fails) inside the start itself, so the receipt reads the row, not the snapshot admission took.
    const started = admitted.run.runner?.kind === "host" ? await ctx.db.get("subAgentRuns", admitted.run._id) : null;
    const state = started?.status ?? admitted.run.status;

    return { runId: admitted.run._id, state, workerId: admitted.run.childThreadId! };
};

/**
 * The role a dispatch from `parentThreadId` names, as the settings in effect there have it: the user's roles,
 * overridden by the parent thread's project. Refuses a role without a model or whose model the sub-agent rule refuses,
 * except for a worker on a computer (`onHost`), which runs on its coding agent and takes only the instructions.
 */
export const resolveRunRole = async (
    ctx: MutationCtx,
    args: { organizationId?: string; parentThreadId: string; userId: string },
    roleName: SubAgentRoleName,
    onHost = false,
): Promise<{ error: string } | { role: SubAgentRunRole }> => {
    const { ownersInstructions, roles } = await effectiveRoleSettings(ctx, args.userId, await delegationProjectId(ctx, args.parentThreadId));
    const attributed = (role: SubAgentRunRole): SubAgentRunRole =>
        role.instructions && ownersInstructions.has(roleName) ? { ...role, instructionsBy: "projectOwner" } : role;

    if (onHost) {
        return { role: attributed(resolveHostRoleLaunch(roles, roleName).role) };
    }

    const launch = resolveRoleLaunch(roles, roleName, isRoleModelAllowed);

    if ("error" in launch) {
        return launch;
    }

    // A project's owner set its overrides: the model must also pass this user's own run checks, and the lists of the organization the run
    // is in (the lead chat's, else the one the run started in, as the admission stamps the row).
    const parent = await ctx.db.get("threads", args.parentThreadId as Id<"threads">);
    const organizationId = policyOrganizationOf(parent, args.organizationId);
    const refusal = await roleModelRefusal(launch.role.model, roleCheckReads(ctx, args.userId, organizationId));

    return refusal
        ? {
              error: `The ${roleName} role's model cannot run for you: ${refusal} Delegate without a role, or ask the user to pick another model for it in Settings → Sub-agent roles.`,
          }
        : { role: attributed(launch.role) };
};

export const createRun = internalMutation
    .input({
        chainSource: v.optional(v.string().max(200)),
        chainTaskRunId: v.optional(v.string().max(MAX_LENGTH.id)),
        dispatchedBy: vDispatchSource,
        // A coding agent's tool call, from its chat on a computer.
        fromComputer: v.optional(v.object({ turnId: v.string().max(MAX_LENGTH.id), wasAsked: v.boolean() })),
        // Set by a headless run's tool call: nobody there can approve a message to a computer.
        headless: v.optional(v.boolean()),
        // A new worker's runner: a coding agent on one of the caller's computers (checked against what it offered).
        host: v.optional(vHostRunnerRequest),
        // The reply that calls was started by an admin acting as the person (`RunTurn.impersonated`).
        impersonated: v.optional(v.boolean()),
        // Bounded at the boundary; the name is cut to its display length further down, and a tool name has its own pattern.
        leadTools: v.optional(v.array(v.string().max(128))),
        model: v.optional(v.string().max(256)),
        name: v.optional(v.string().max(1000)),
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        parentModel: v.optional(v.string()),
        parentThreadId: v.string(),
        // A worker: the thread outlives this run and is messaged again with `messageWorker`.
        persistent: v.optional(v.boolean()),
        // A role the user gave a model of its own (`sub-agents/roles.ts`).
        role: v.optional(vSubAgentRoleName),
        skillSlug: v.optional(v.string()),
        task: v.string(),
        toolAllowlist: v.optional(v.array(v.string())),
        toolCallId: v.optional(v.string()),
        userId: v.string(),
    })
    .output(
        v.union(
            v.object({ runId: v.id("subAgentRuns"), state: v.optional(vSubAgentRunStatus), workerId: v.optional(v.string()) }),
            v.object({ error: v.string() }),
        ),
    )
    .mutation(async ({ args: { chainSource, host, persistent, role: roleName, ...rest }, ctx }) => {
        // Resolved before anything is charged: a role without a usable model is the lead's to read, and costs nothing.
        let args: typeof rest & { role?: SubAgentRunRole } = rest;

        if (roleName !== undefined) {
            const launch = await resolveRunRole(ctx, rest, roleName, host !== undefined);

            if ("error" in launch) {
                return launch;
            }

            args = { ...rest, role: launch.role };
        }

        // A worker never waits for approval, but it carries the chain source on, so the one-shot children it delegates
        // count toward their task's or trigger's limit, and an eval's still never pause.
        if (persistent) {
            const dispatched = await dispatchWorkerRun(ctx, {
                ...args,
                ...(chainSource !== undefined && { chainSource }),
                ...(host && { runner: { ...host, kind: "host" as const } }),
            });

            return "error" in dispatched ? { error: dispatched.error } : { runId: dispatched.runId, state: dispatched.state, workerId: dispatched.workerId };
        }

        const admitted = await admitSubAgentRun(ctx, { ...args, ...(chainSource !== undefined && { chainSource }) });

        if ("error" in admitted) {
            return admitted;
        }

        const runId = await ctx.db.insert("subAgentRuns", admitted.row);

        // Jobs queue (`lib/job-queue.ts`) on this shard — the parent thread
        // owner's; a redelivery is refused by `claimRun`.
        await startQueuedRun(ctx, { _id: runId });

        return { runId };
    });

/**
 * A lead's message to one of its workers (the `messageWorker` tool). The tool call id dedupes it.
 */
export const messageWorker = internalMutation
    .input({
        // The lead run's chain (`chainSourceKey`), carried on to what the worker delegates during this message.
        chainSource: v.optional(v.string().max(200)),
        chainTaskRunId: v.optional(v.string().max(MAX_LENGTH.id)),
        dispatchedBy: vDispatchSource,
        headless: v.optional(v.boolean()),
        impersonated: v.optional(v.boolean()),
        message: v.string().max(SUB_AGENT_TASK_MAX),
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        parentThreadId: v.string(),
        toolCallId: v.string(),
        userId: v.string(),
        workerId: v.string(),
    })
    .output(v.union(v.object({ runId: v.id("subAgentRuns"), state: vSubAgentRunStatus, workerId: v.string() }), v.object({ error: v.string() })))
    .mutation(async ({ args, ctx }) => {
        const dispatched = await dispatchWorkerRun(ctx, {
            ...(args.chainSource !== undefined && { chainSource: args.chainSource }),
            ...(args.chainTaskRunId !== undefined && { chainTaskRunId: args.chainTaskRunId }),
            childThreadId: args.workerId,
            dispatchedBy: args.dispatchedBy,
            ...(args.headless !== undefined && { headless: args.headless }),
            ...(args.impersonated && { impersonated: true }),
            ...(args.organizationId && { organizationId: args.organizationId }),
            parentThreadId: args.parentThreadId,
            task: args.message,
            toolCallId: args.toolCallId,
            userId: args.userId,
        });

        return "error" in dispatched ? { error: dispatched.error } : dispatched;
    });

/**
 * `queued` → `running`, once: a redelivered job finds the run no longer queued
 * and gets `null`. Returns the run as it was claimed.
 *
 * A worker run is charged here, once, as it leaves `queued` — so a run cancelled while queued costs
 * nothing, and a redelivery (which gets `null` above) cannot charge twice. When the daily limit is
 * spent the run ends as failed, and when the worker was archived, deleted or locked meanwhile it ends
 * cancelled; the claim answers `null` for both. A worker runs one message at a time: a run with
 * another running, or an older one waiting, stays queued (`null`, charging nothing) until
 * {@link finishRun} starts it in its turn.
 */
export const claimQueuedRun = async (ctx: MutationCtx, runId: Id<"subAgentRuns">): Promise<RunDoc | null> => {
    const run = await ctx.db.get("subAgentRuns", runId);

    if (!run || run.status !== "queued") {
        return null;
    }

    // A run whose parent is gone or being hard-deleted starts nothing: its result has nowhere to go, and it would spend.
    // Every delegated run starts here, however many there are. `startNextWorkerRun` stops a worker's line at such a run
    // first, so this cancel does not walk the line; the delete's batched cleanup ends the rest.
    if (await isLeadGoing(ctx, run.parentThreadId)) {
        await finishRun(ctx, run._id, { kind: "cancelled" });

        return null;
    }

    // The person paused the reply that delegated this: it waits its turn, and `releaseHeldRuns` starts it again.
    if (await isRunHeld(ctx, run)) {
        return null;
    }

    // Closed while it waited: it ends here, on a computer too. Never left queued for a pause to release: none may come.
    if (await isAccountClosed(ctx, run.userId)) {
        await finishRun(ctx, run._id, { error: ACCOUNT_CLOSED_MESSAGE, kind: "failed" });

        return null;
    }

    // A worker's thread exists already, so the link `linkChildThread` makes for a one-shot run is not made again.
    const worker = run.mode === "worker" && run.childThreadId ? await ctx.db.get("threads", run.childThreadId as Id<"threads">) : null;

    if (run.mode === "worker") {
        // Archived, deleted or locked after this run was queued: it ends cancelled and uncharged, the
        // thread stays as it is, and the rest of the queue drains the same way.
        // A worker being hard-deleted (`deletingAt`) starts nothing more, past what its delete has cancelled so far.
        if (!worker || worker.deleted || isGoingThread(worker, ctx.now) || worker.status === "archived" || isThreadLocked(worker)) {
            await finishRun(ctx, run._id, { kind: "cancelled" });

            return null;
        }

        if (nextQueuedWorkerRun(await latestWorkerRuns(ctx, worker._id))?._id !== run._id) {
            return null;
        }

        // The agent on a computer bills its own account: no round of ours is spent on its runs.
        if (run.runner?.kind !== "host") {
            // The owner may have left the run's organization while it waited: the run would be refused when it starts, so it
            // fails here, uncharged, and the queue moves on.
            const leftOrganization = await membershipRefusal(ctx, run.organizationId, run.userId);

            if (leftOrganization) {
                await finishRun(ctx, run._id, { error: leftOrganization, kind: "failed" });

                return null;
            }

            const account = await loadTaskAccount(ctx, run.userId);

            if (!account || !(await chargeRound(ctx, run.userId, account))) {
                await finishRun(ctx, run._id, { error: account ? DAILY_LIMIT_MESSAGE : ACCOUNT_GONE_MESSAGE, kind: "failed" });

                return null;
            }
        }
    }

    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    const now = Date.now();

    await patchById(ctx.db, "subAgentRuns", run._id, { startedAt: now, status: "running", updatedAt: now });

    if (run.mode === "worker") {
        // Tied to this claim: a busy computer puts the run back and claims it again, and the earlier claim's
        // reaper must then stop instead of running a second chain beside this one.
        await ctx.scheduler.runAfter(SUB_AGENT_STALE_MS, internal.sub_agents.functions.reapRun, { claimedAt: now, runId: run._id });
    }

    // "running" is what the thread list reads to offer its Stop; `finishRun` puts it back.
    if (worker?.status === "active") {
        await patchThread(ctx.db, worker._id, { status: "running", updatedAt: now });
    }

    return run;
};

/** Queued runs of one lead looked at per release; a lead's fan-out cap keeps real counts far below. */
const HELD_RUNS_RELEASED = 50;

/**
 * The queued runs sent by `stream`'s reply that `stillHeld` does not keep: none unless it was the thread owner's reply. Newest
 * first, so cancelling never moves a worker's line on to a run that is about to be cancelled too.
 */
const runsOfEndedPause = async (
    ctx: Pick<MutationCtx, "db">,
    stream: EndedPause,
    stillHeld: (ctx: Pick<MutationCtx, "db">, run: RunDoc) => Promise<boolean>,
): Promise<RunDoc[]> => {
    const thread = await ctx.db.get("threads", stream.threadId as Id<"threads">);

    if (thread?.userId !== stream.userId) {
        return [];
    }

    const queued = await ctx.db
        .query("subAgentRuns")
        .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", stream.threadId).eq("status", "queued"))
        .order("desc")
        .take(HELD_RUNS_RELEASED);
    const ended: RunDoc[] = [];

    for (const run of queued) {
        if (isSentByReply(run, stream._creationTime) && !(await stillHeld(ctx, run))) {
            ended.push(run);
        }
    }

    return ended;
};

/**
 * A held pause was resumed or superseded: its queued runs are put on the queue again and held results posted, in the
 * transaction that cleared the hold, so no reaper finds a released run without its new window.
 */
export const releaseHeldRuns = async (ctx: MutationCtx, stream: EndedPause): Promise<void> => {
    const held = await runsOfEndedPause(ctx, stream, isRunHeld);

    for (const run of held) {
        // The wait was not the run's: the reaper scheduled before the pause finds it not yet due.
        if (run.mode !== "worker") {
            // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
            await patchById(ctx.db, "subAgentRuns", run._id, { releasedAt: Date.now() });
        }

        await startQueuedRun(ctx, run);
    }

    await releaseHeldResults(ctx, stream.threadId);
};

/**
 * Puts one queued run back on the queue when nothing holds it any more, with a new reaper window. A run already on the
 * queue is claimed once, so a second job is a no-op.
 */
export const releaseQueuedRun = async (ctx: MutationCtx, run: RunDoc): Promise<void> => {
    if (await isRunHeld(ctx, run)) {
        return;
    }

    if (run.mode !== "worker") {
        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        await patchById(ctx.db, "subAgentRuns", run._id, { releasedAt: Date.now() });
    }

    await startQueuedRun(ctx, run);
};

/**
 * A held pause expired or its owner stopped the reply: the queued runs it sent are ended, and held results posted. A pause
 * of the bot or of everything keeps none of them: they would start, and be charged, on resume.
 */
export const cancelHeldRuns = async (ctx: MutationCtx, stream: EndedPause): Promise<void> => {
    const held = await runsOfEndedPause(ctx, stream, isRunHeldByReply);

    for (const run of held) {
        await cancelSubAgentRun(ctx, run._id);
    }

    await releaseHeldResults(ctx, stream.threadId);
};

/** `queued` → `running`; `null` when the run is gone or already claimed. */
export const claimRun = internalMutation
    .input({ runId: v.id("subAgentRuns") })
    .output(
        v.union(
            v.object({
                chainSource: v.optional(v.string().max(200)),
                chainTaskRunId: v.optional(v.string().max(MAX_LENGTH.id)),
                childThreadId: v.optional(v.string()),
                clientId: v.optional(v.string()),
                depth: v.number(),
                dispatchedBy: v.optional(vDispatchSource),
                leadOnComputer: v.optional(v.literal(true)),
                mode: v.optional(vSubAgentRunMode),
                // The worker's own model, read from its thread: the picker there changes only that worker.
                model: v.optional(v.string()),
                organizationId: v.optional(v.string()),
                parentModel: v.optional(v.string()),
                parentThreadId: v.string(),
                role: v.optional(vSubAgentRunRole),
                skillSlug: v.optional(v.string()),
                task: v.string(),
                toolAllowlist: v.optional(v.array(v.string())),
                userId: v.string(),
            }),
            v.null(),
        ),
    )
    .mutation(async ({ args, ctx }) => {
        const run = await claimQueuedRun(ctx, args.runId);

        if (!run) {
            return null;
        }

        // The claim's own time, which the watch is tied to (`claimQueuedRun` returns the row as it was before).
        const claimed = await ctx.db.get("subAgentRuns", run._id);
        const claimedAt = claimed?.startedAt;

        // This loop beats while it lives (`execute.ts`); the watch ends the run within minutes once it stops.
        if (claimedAt !== undefined) {
            await runAfterWithRetry(ctx.scheduler, RUN_STALE_MS, internal.sub_agents.functions.watchRunBeat, { claimedAt, runId: run._id }, RUN_WATCH_RETRY);
        }

        const worker = run.mode === "worker" && run.childThreadId ? await ctx.db.get("threads", run.childThreadId as Id<"threads">) : null;

        return {
            ...(run.chainSource !== undefined && { chainSource: run.chainSource }),
            ...(run.chainTaskRunId !== undefined && { chainTaskRunId: run.chainTaskRunId }),
            ...(run.childThreadId !== undefined && { childThreadId: run.childThreadId }),
            ...(run.clientId !== undefined && { clientId: run.clientId }),
            depth: run.depth,
            ...(run.dispatchedBy !== undefined && { dispatchedBy: run.dispatchedBy }),
            ...(run.leadOnComputer && { leadOnComputer: true as const }),
            ...(run.mode !== undefined && { mode: run.mode }),
            ...(worker?.model !== undefined && { model: worker.model }),
            ...(run.organizationId !== undefined && { organizationId: run.organizationId }),
            ...(run.parentModel !== undefined && { parentModel: run.parentModel }),
            parentThreadId: run.parentThreadId,
            ...(run.role !== undefined && { role: run.role }),
            ...(run.skillSlug !== undefined && { skillSlug: run.skillSlug }),
            task: run.task,
            ...(run.toolAllowlist !== undefined && { toolAllowlist: run.toolAllowlist }),
            userId: run.userId,
        };
    });

/** See {@link attachChildThread}. Returns whether this call linked it. */
export const linkChildThread = async (ctx: MutationCtx, runId: Id<"subAgentRuns">, childThreadId: string): Promise<boolean> => {
    const run = await ctx.db.get("subAgentRuns", runId);

    if (!run || run.childThreadId !== undefined || !isActiveSubAgentStatus(run.status)) {
        return false;
    }

    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    const now = Date.now();

    await patchById(ctx.db, "subAgentRuns", run._id, { childThreadId, updatedAt: now });

    // "running" is what the thread list reads to offer its Stop; `finishRun` puts it back.
    const child = await ctx.db.get("threads", childThreadId as Id<"threads">);

    if (child?.status === "active") {
        await patchThread(ctx.db, child._id, { status: "running", updatedAt: now });
    }

    await insertThreadRelationship(ctx.db, {
        branchPoint: 0,
        branchType: "subagent",
        createdAt: now,
        parentThreadId: run.parentThreadId as Id<"threads">,
        threadId: childThreadId as Id<"threads">,
        userId: run.userId,
    });

    return true;
};

/**
 * Records the child thread the run created and links it under the parent, so
 * the "open thread" link works while the run is still going. Once per run.
 * Returns whether it linked: `false` means the run ended first (stopped), and
 * the caller must not generate into a thread nothing points at.
 */
export const attachChildThread = internalMutation
    .input({ childThreadId: v.string(), runId: v.id("subAgentRuns") })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => await linkChildThread(ctx, args.runId, args.childThreadId));

/**
 * The result as a follow-up assistant message in the parent thread, under the
 * sub-agent's name, as a new turn on the thread's active branch. Writes nothing
 * and answers why when the thread is gone, no longer the run's owner's (`retry: false`, it
 * will not come back), or locked (`retry: true`, it may be unlocked); `undefined` means it wrote.
 */
const GONE_PARENT_REASON = "The conversation that started this run is gone.";

/**
 * How long a hard delete's `deletingAt` holds. A delete chain that failed or was abandoned has no hook to clear it, so past
 * this the thread counts as live again (it can delegate, and results post to it). Far past any delete chain's length.
 */
const DELETING_HOLDS_MS = 60 * 60_000;

/** Whether `thread` is being hard-deleted: marked on the delete's first page (`agent/threads.ts`), and not stale. */
const isGoingThread = (thread: Pick<Doc<"threads">, "deletingAt">, now: number): boolean =>
    thread.deletingAt !== undefined && now - thread.deletingAt < DELETING_HOLDS_MS;

/** Whether a run's parent (lead) thread is gone or being hard-deleted: one that starts nothing more. */
const isLeadGoing = async (ctx: Pick<MutationCtx, "db" | "now">, parentThreadId: string): Promise<boolean> => {
    const lead = await ctx.db.get("threads", parentThreadId as Id<"threads">);

    return !lead || isGoingThread(lead, ctx.now);
};

/** A deleted parent, one being deleted, or one no longer the run owner's, can never take the post. */
const isGoneParent = (thread: Doc<"threads"> | null, run: RunDoc, now: number): boolean =>
    !thread || thread.deleted === true || isGoingThread(thread, now) || thread.userId !== run.userId;

const postToParent = async (ctx: MutationCtx, run: RunDoc, text: string): Promise<{ reason: string; retry: boolean } | undefined> => {
    const thread = await ctx.db.get("threads", run.parentThreadId as Id<"threads">);

    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    if (!thread || isGoneParent(thread, run, Date.now())) {
        return { reason: GONE_PARENT_REASON, retry: false };
    }

    // A locked parent takes no background post: the result stays with the run, unread.
    if (isThreadLocked(thread)) {
        return { reason: "The conversation that started this run is locked.", retry: true };
    }

    const last = await getMaxMessage(ctx, thread._id);
    // A branched thread: hang the reply off the leaf the user is looking at.
    const leaf = thread.activeLeafMessageId ? await resolveLeafRow(ctx, thread._id, thread.activeLeafMessageId) : null;

    // The result is the sub-agent's report, which can quote what it read in the owner's material: in a shared thread it is stored
    // masked with the owner's terms. The run's user owns the parent (`isGoneParent`), so the terms are on this shard and the refusal only satisfies the type.
    const masked = await maskRowsOnThisShard(ctx, thread, run.userId, [
        { message: { content: resultContent(text, run.runner?.kind === "host"), role: "assistant" as const }, status: "success" as const },
    ]);

    if (!masked) {
        return { reason: "The result could not be kept without exposing the sender's sensitive terms.", retry: false };
    }

    await addMessagesHandler(ctx, {
        agentName: SUB_AGENT_NAME,
        ...(masked.maskOwner !== undefined && { maskOwner: masked.maskOwner }),
        messages: masked.rows,
        overrideOrder: (last?.order ?? -1) + 1,
        ...(leaf && { parentMessageId: leaf._id }),
        threadId: thread._id,
        userId: run.userId,
    });

    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    await patchById(ctx.db, "threads", thread._id, { updatedAt: Date.now() });

    return undefined;
};

/** Starts the worker's next queued run, if none is going: the head of the line has no job until now. */
const startNextWorkerRun = async (ctx: MutationCtx, childThreadId: string): Promise<void> => {
    // A worker being hard-deleted moves its line no further: each start would cancel the head through `finishRun`, which
    // starts the next, so one mutation would walk the whole queue. Its delete cancels the queue in bounded batches
    // (`cancelDeletedThreadQueue`); `claimQueuedRun` refuses a going worker's run as a backstop.
    const worker = await ctx.db.get("threads", childThreadId as Id<"threads">);

    // A thread already gone (its delete's last page) is the same: nothing of it starts.
    if (!worker || isGoingThread(worker, ctx.now)) {
        return;
    }

    const next = nextQueuedWorkerRun(await latestWorkerRuns(ctx, childThreadId));

    // Nor at a run whose lead is gone or going: its claim would cancel it through `finishRun`, which would start the next,
    // and so on down the line. The lead's delete ends those runs in bounded batches (`cancelDeletedThreadDelegated`).
    if (next && (await isLeadGoing(ctx, next.parentThreadId))) {
        return;
    }

    if (next) {
        await startQueuedRun(ctx, next);
    }
};

/**
 * Moves a worker's line on after a run that was cancelled while running: its loop stops at the next
 * step boundary, and until then it still writes into the thread, so the worker counts as busy (a new
 * message queues) until the loop exits ({@link completeRun}) or, if it died, its beat watch or the reaper fires. A no-op
 * for any other run, and for a stopped one already marked gone.
 */
const resumeLineAfterStoppedRun = async (ctx: MutationCtx, runId: Id<"subAgentRuns">): Promise<void> => {
    const run = await ctx.db.get("subAgentRuns", runId);

    if (run?.mode === "worker" && isWorkerLoopLive(run) && run.status === "cancelled" && run.childThreadId !== undefined) {
        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        const now = Date.now();

        await patchById(ctx.db, "subAgentRuns", run._id, { loopExitedAt: now, updatedAt: now });
        await startNextWorkerRun(ctx, run.childThreadId);
    }
};

/** Stops the live host turn a run sent, if it is still going: what was written is kept, and the computer is told to cancel. */
const stopHostTurnOf = async (ctx: MutationCtx, run: RunDoc, now: number): Promise<void> => {
    const stream = run.hostTurnId === undefined ? null : await ctx.db.persistentStreams.findFirst({ where: { hostTurnId: run.hostTurnId } });

    if (stream && isLiveStream(stream)) {
        const { cancelHostTurnNow } = await import("../acp/lib/finish");

        await cancelHostTurnNow(ctx, stream, now);
    }
};

/** A failed run may carry what it wrote (`result`): the lead reads it beside the short `error`, which is cut at 1000 characters. */
export type SubAgentOutcome = { error: string; kind: "failed"; result?: string } | { kind: "cancelled" } | { kind: "succeeded"; result: string };

/** The first check of a nested result held for its parent's one-shot run; later checks back off, up to an hour apart. */
const heldPostDelayMs = (waits: number): number => Math.min(60_000 * 2 ** waits, 60 * 60_000);

/** The longest between two looks at a turn on a computer: a later turn that is short is seen while it runs, and releases the result as it ends. */
const HOST_TURN_LOOK_MS = 10 * 60_000;

/** How long after a turn on a computer timed out a result still waits for it to be taken up again. */
const TAKEN_UP_WAIT_MS = 30 * 60_000;

/** Whether `threadId` is the child thread of a one-shot run that still goes (running, or waiting on an approval). */
const oneShotRunGoesOn = async (ctx: Pick<QueryCtx, "db">, threadId: string): Promise<boolean> => {
    for (const status of ["running", "awaiting"] as const) {
        const run = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_childThreadId_and_status", (q) => q.eq("childThreadId", threadId).eq("status", status))
            .first();

        if (run && run.mode !== "worker") {
            return true;
        }
    }

    return false;
};

/** Whether `threadId` has an unexpired pending request: one indexed read, the gate of the turn's check below. */
const hasPendingRequest = async (ctx: Pick<QueryCtx, "db">, threadId: string, now: number): Promise<boolean> => {
    const pending = await ctx.db
        .query("toolApprovalRuns")
        .withIndex("by_threadId_status_createdAt", (q) => q.eq("threadId", threadId).eq("status", "pending").gte("createdAt", pendingApprovalCutoff(now)))
        .first();

    return pending !== null;
};

/**
 * Whether `thread` waits on a request its owner can still answer: open on its latest turn, pending and not expired. A post
 * would move the thread past it, and then it could not be answered. One indexed read gates the turn's: a thread with no
 * unexpired pending request costs that read alone. Not `awaitingInput`, which a chat run sets only after it recorded its
 * requests and closed its stream: a post in that gap would land past them.
 */
const waitsOnOpenRequest = async (ctx: Pick<QueryCtx, "db">, thread: Doc<"threads">, now: number): Promise<boolean> => {
    if (!(await hasPendingRequest(ctx, thread._id, now))) {
        return false;
    }

    const open = openRequestsOfLatestTurn(await latestTurnRows(ctx, thread._id, thread.activeLeafMessageId));

    for (const approvalId of open.keys()) {
        const row = await ctx.db
            .query("toolApprovalRuns")
            .withIndex("by_approvalId", (q) => q.eq("approvalId", approvalId))
            .first();

        if (row?.threadId === thread._id && row.status === "pending" && !isToolApprovalRunExpired(row, now)) {
            return true;
        }
    }

    return false;
};

/** Nested runs of one thread read per status when its run ends; the held posts' own checks cover any beyond them. */
const HELD_RESULTS_RELEASED = 20;

/** How long past due a post check is still trusted to run: scheduler lag, far short of a dead-letter's retries. */
const POST_CHECK_GRACE_MS = 60_000;

/**
 * Schedules `run`'s next post check under a fresh token, recorded with its due time as the run's `postCheckId` and
 * `postCheckAt` in the same mutation. A check acts only while its token is current (`postResult`), and nothing is
 * cancelled: if this mutation rolls back, neither the new token nor its check exists, and the old check is still current.
 * With `coalesce` (a release), a check that would be due no sooner than the current one, which is still ahead, schedules
 * nothing, so repeated releases queue no extra jobs; one that moves the check forward, or finds it overdue, supersedes it.
 */
const schedulePostCheck = async (
    ctx: MutationCtx,
    run: Pick<RunDoc, "_id" | "postCheckAt" | "postCheckId">,
    delayMs: number,
    args: { attempt: number; failures?: number; waits?: number },
    { coalesce = false }: { coalesce?: boolean } = {},
): Promise<void> => {
    const due = ctx.now + delayMs;

    // Only a check not yet overdue is trusted: one more than `POST_CHECK_GRACE_MS` past due may have been deferred, or
    // dead-lettered once its retries ran out, so a release then schedules a fresh check whose token supersedes it. The
    // grace keeps a check due now (a release's own) trusted while the scheduler gets to it.
    if (
        coalesce &&
        run.postCheckId !== undefined &&
        run.postCheckAt !== undefined &&
        run.postCheckAt + POST_CHECK_GRACE_MS > ctx.now &&
        run.postCheckAt <= due
    ) {
        return;
    }

    const check = crypto.randomUUID();

    await ctx.scheduler.runAfter(delayMs, internal.sub_agents.functions.postResult, { ...args, check, runId: run._id });
    await patchById(ctx.db, "subAgentRuns", run._id, { postCheckAt: due, postCheckId: check });
};

/**
 * The results `childThreadId` held back are posted now ({@link postRunResult} checks again): its one-shot run ended, or a
 * request it waited on was answered (`resumeClaimedRun`).
 */
export const releaseHeldResults = async (ctx: MutationCtx, childThreadId: string): Promise<void> => {
    for (const status of ["succeeded", "failed", "cancelled"] as const) {
        const nested = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", childThreadId).eq("status", status))
            .order("desc")
            .take(HELD_RESULTS_RELEASED);

        for (const row of nested) {
            if (row.resultPostedAt === undefined && row.resultTakenAt === undefined && row.postFailed === undefined && postsBack(row)) {
                await schedulePostCheck(ctx, row, 0, { attempt: 0 }, { coalesce: true });
            }
        }
    }
};

/**
 * Posts an ended run's result to the parent thread, once, if the lead asked for it
 * ({@link postsBack}). While the parent is still streaming — typically the very run
 * whose `delegateToSubAgent` call started this one — the post is rescheduled, so it
 * lands after that reply rather than between its steps; past
 * {@link SUB_AGENT_POST_MAX_ATTEMPTS} it posts anyway.
 *
 * `resultPostedAt` is set only with the message write. A locked parent leaves it unset and
 * the post is retried with backoff; after {@link SUB_AGENT_POST_FAILURE_MAX_ATTEMPTS} tries
 * the run ends in `postFailed`, the terminal state the worker row shows, and a deleted or
 * no-longer-owned parent ends there at once. `failures` counts the tries. Returns whether
 * this call posted.
 */
export const postRunResult = async (ctx: MutationCtx, runId: Id<"subAgentRuns">, attempt: number, failures = 0, waits = 0): Promise<boolean> => {
    const run = await ctx.db.get("subAgentRuns", runId);

    if (
        !run ||
        isActiveSubAgentStatus(run.status) ||
        run.resultPostedAt !== undefined ||
        run.resultTakenAt !== undefined ||
        run.postFailed !== undefined ||
        !postsBack(run)
    ) {
        return false;
    }

    const parent = await ctx.db.get("threads", run.parentThreadId as Id<"threads">);

    // A parent that is gone cannot take the post, whatever stream it left behind.
    if (isGoneParent(parent, run, ctx.now)) {
        await patchById(ctx.db, "subAgentRuns", run._id, { postFailed: GONE_PARENT_REASON });

        return false;
    }

    // A parent that is itself a one-shot sub-agent still going takes no nested result: landing between its steps, or after
    // a request it waits on, the post would move its thread past that request, which then could not be answered. Its run's
    // end posts it (`finishRun`). Nor does any parent that waits on a request its owner can still answer: the answer posts
    // it (`resumeClaimedRun`). This check, backing off, covers an end or an expiry that did not.
    if ((await oneShotRunGoesOn(ctx, run.parentThreadId)) || (parent !== null && (await waitsOnOpenRequest(ctx, parent, ctx.now)))) {
        await schedulePostCheck(ctx, run, heldPostDelayMs(waits), { attempt, failures, waits: waits + 1 });

        return false;
    }

    // A paused lead takes no result however long it stays paused: the post waits, without spending its attempts. Ahead of the
    // wait's own check below, which would count a paused reply as live and spend one at every look.
    if (await isThreadHeld(ctx, run.parentThreadId)) {
        await schedulePostCheck(ctx, run, heldPostDelayMs(waits), { attempt, failures, waits: waits + 1 });

        return false;
    }

    // A wait returned this result to a reply (`waits.ts`): it is delivered only if that reply comes to a good end.
    if (run.resultTakenBy !== undefined) {
        const reply = await takingReplyOutcome(ctx, run.parentThreadId, run.resultTakenBy);

        if (reply === "live") {
            await schedulePostCheck(ctx, run, postRetryDelayMs(attempt), { attempt: attempt + 1, failures });

            return false;
        }

        if (reply === "kept") {
            // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
            await patchById(ctx.db, "subAgentRuns", run._id, { resultTakenAt: Date.now() });

            return false;
        }
    }

    // An agent's turn on a computer goes on for hours, far past what the attempts below are counted for: it spends none of them. Its end has the result
    // looked at (`acp/lib/finish.ts#endHostTurn`); the checks are for an end that did not.
    const hostTurn = parent?.runner === "host" ? await newestHostTurn(ctx, parent._id) : null;

    // One that timed out may be taken up again, as by a laptop that wakes. Not waited for longer than {@link TAKEN_UP_WAIT_MS}: the computer may be gone.
    if (hostTurn !== null && (isLiveStream(hostTurn) || (mayBeTakenUp(hostTurn, ctx.now) && ctx.now < hostTurn.expiresAt + TAKEN_UP_WAIT_MS))) {
        if (hostTurn.hostHoldsResults !== true) {
            await ctx.db.patch("persistentStreams", hostTurn._id, { hostHoldsResults: true });
        }

        // After a timeout the next turn can be a short one, which nothing marks unless it is seen while it runs.
        await schedulePostCheck(ctx, run, isLiveStream(hostTurn) ? Math.min(heldPostDelayMs(waits), HOST_TURN_LOOK_MS) : heldPostDelayMs(0), {
            attempt,
            failures,
            waits: waits + 1,
        });

        return false;
    }

    if (attempt < SUB_AGENT_POST_MAX_ATTEMPTS && (await isThreadStreaming(ctx, run.parentThreadId))) {
        await schedulePostCheck(ctx, run, postRetryDelayMs(attempt), { attempt: attempt + 1, failures });

        return false;
    }

    const refusal = await postToParent(
        ctx,
        run,
        buildResultMessage({
            childThreadId: run.childThreadId,
            // Only a worker run names its sender: a one-shot result reads as it always did.
            dispatchedBy: run.mode === "worker" ? run.dispatchedBy : undefined,
            error: run.error,
            hostRun: run.runner?.kind === "host",
            result: run.result,
            started: run.startedAt !== undefined,
            status: run.status as "cancelled" | "failed" | "succeeded",
            task: run.task,
        }),
    );

    if (refusal === undefined) {
        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        await patchById(ctx.db, "subAgentRuns", run._id, { resultPostedAt: Date.now() });

        return true;
    }

    if (!refusal.retry || failures + 1 >= SUB_AGENT_POST_FAILURE_MAX_ATTEMPTS) {
        await patchById(ctx.db, "subAgentRuns", run._id, { postFailed: refusal.reason });
    } else {
        await schedulePostCheck(ctx, run, postRetryDelayMs(failures), { attempt, failures: failures + 1 });
    }

    return false;
};

/**
 * The key of a resumed run's live continuation on its child thread, if one streams: the approval id it last resumed with
 * (`resumedBy`), which keys the stream its answer opened (`resumeClaimedRun`). Exact: one indexed read, however many
 * other replies are live. Only the latest resume can still stream: an earlier continuation closed its stream before the
 * run waited again.
 */
const liveContinuationOf = async (ctx: Pick<QueryCtx, "db">, run: Pick<RunDoc, "childThreadId" | "resumedBy">): Promise<string | undefined> => {
    const { childThreadId, resumedBy } = run;

    if (childThreadId === undefined || resumedBy === undefined) {
        return undefined;
    }

    // One stream per approval id: a claim happens once, and a retried answer returns the stream it opened.
    const streams = await ctx.db
        .query("persistentStreams")
        .withIndex("by_threadId_messageId", (q) => q.eq("threadId", childThreadId as Id<"threads">).eq("messageId", resumedBy))
        .collect();

    return streams.some((stream) => stream.status === "pending" || stream.status === "streaming") ? resumedBy : undefined;
};

/**
 * Ends an active run and posts its result — once: a run already ended (a
 * redelivered finish, the reaper after a late success) is left alone. Ending
 * frees the run's fan-out slot at once and starts the worker's next queued run;
 * the post may wait for the parent's stream ({@link postRunResult}). Returns
 * whether this call ended it.
 *
 * A cancelled run (the owner stopped it) is not notified: the person who
 * ended it is the one who would read the notification.
 */
export const finishRun = async (
    ctx: MutationCtx,
    runId: Id<"subAgentRuns">,
    outcome: SubAgentOutcome,
    /** Ended from inside its own live continuation (a pause it was refused): that stream closes itself, it is not stopped. */
    options: { fromOwnContinuation?: boolean } = {},
): Promise<boolean> => {
    const run = await ctx.db.get("subAgentRuns", runId);

    if (!run || !isActiveSubAgentStatus(run.status)) {
        return false;
    }

    // The run the worker's line waits on: the one going, or the head of the queue. Ending one further
    // back changes nothing, the head already has its job. Read before the patch takes it out of the line.
    const wasRunning = run.status === "running";
    const hostRun = run.runner?.kind === "host";
    const wasHead =
        run.mode === "worker" &&
        run.childThreadId !== undefined &&
        (wasRunning || nextQueuedWorkerRun(await latestWorkerRuns(ctx, run.childThreadId))?._id === run._id);
    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    const now = Date.now();
    const result = outcome.kind === "cancelled" || outcome.result === undefined ? undefined : truncateResult(outcome.result);
    const error = outcome.kind === "failed" ? outcome.error.slice(0, 1000) : undefined;

    // A host run has no loop that lingers after a stop: the turn is ended below, before anything else reads the line.
    const loopGone = hostRun && wasRunning && outcome.kind === "cancelled";

    await patchById(ctx.db, "subAgentRuns", run._id, {
        completedAt: now,
        error,
        result,
        status: outcome.kind,
        updatedAt: now,
        ...(loopGone && { loopExitedAt: now }),
    });

    // A request of this run can no longer be answered once it ended: it is denied, so no claim can run its tool or persist
    // its "always" decision afterwards. Every one-shot end, waited or not: a run that failed between recording its requests
    // and its wait leaves them otherwise open. Only this run's requests (a one-shot child thread can carry an interactive
    // chat with its own approvals), read newest first and bounded (`pendingApprovalRows`). Workers never pause. The
    // nested results the run's thread held back are posted now.
    if (run.childThreadId !== undefined && run.mode !== "worker") {
        await closeChildApprovals(ctx, run.childThreadId, run._id, now);
        await releaseHeldResults(ctx, run.childThreadId);
    }

    // A resumed run (one that waited has a `reapAt`) ended from outside (a Stop, the reaper) streams its continuation on the
    // child thread, which `shouldRunStop` halts only at its next step: its stream is stopped now, so a tool in it gets the
    // abort. Only that stream: a reply the owner started in the child meanwhile keeps going. A continuation that ends the run
    // after its stream closed (`continueAfterToolApproval`'s settle) finds nothing; one whose pause again is refused ends it
    // while recording that pause (`recordPendingToolApprovals` → `markRunAwaiting`), before its stream's final chunk, and
    // that stream is its own, which ends quietly instead of as stopped (`fromOwnContinuation`).
    if (
        !options.fromOwnContinuation &&
        wasRunning &&
        !hostRun &&
        run.mode !== "worker" &&
        run.reapAt !== undefined &&
        outcome.kind !== "succeeded" &&
        run.childThreadId !== undefined
    ) {
        const continuation = await liveContinuationOf(ctx, run);

        if (continuation !== undefined) {
            // The continuation may end before this runs: `onlyNamed` then stops nothing, not every live reply of the child.
            await ctx.scheduler.runAfter(0, internal.chat.streaming.persistent.library.stopActiveForThread, {
                messageId: continuation,
                onlyNamed: true,
                threadId: run.childThreadId,
            });
        }
    }

    // A run ended from this side (stopped, reaped) while its turn still runs: the computer is told to stop. A run ended by
    // its turn's own end finds the stream over already.
    if (hostRun && wasRunning) {
        await stopHostTurnOf(ctx, run, now);
    }

    // The child thread was marked "running" when it was linked (`linkChildThread`). A chat reply
    // the user started there meanwhile holds that status too, so it stays while one is live.
    const child = run.childThreadId ? await ctx.db.get("threads", run.childThreadId as Id<"threads">) : null;

    // Ending a worker's queued run leaves the one going alone: only the run that was going frees the thread.
    if (child?.status === "running" && (run.mode !== "worker" || wasRunning) && !(await isThreadStreaming(ctx, child._id))) {
        await patchThread(ctx.db, child._id, { status: "active", updatedAt: now });
    }

    await postRunResult(ctx, run._id, 0);

    // A stopped running run is still mid-step: its line moves on when its loop exits, not before.
    if (wasHead && (!(wasRunning && outcome.kind === "cancelled") || hostRun)) {
        await startNextWorkerRun(ctx, run.childThreadId!);
    }

    if (outcome.kind !== "cancelled") {
        await notifyQuietly(ctx, {
            dedupeKey: `sub_agent:${run._id}`,
            // A run the user typed into a worker's thread reports there; the lead never heard of it.
            link: `/chat/${postsBack(run) ? run.parentThreadId : run.childThreadId}`,
            outcome: outcome.kind === "succeeded" ? "success" : "failure",
            title: run.task.split("\n", 1)[0]!.slice(0, 200),
            type: "sub_agent",
            userId: run.userId,
            ...(error && { body: error }),
        });
    }

    return true;
};

/** A deferred {@link postRunResult}, rescheduled while the parent thread streams. */
export const postResult = internalMutation
    .input({
        attempt: v.number(),
        /** The check's token (`schedulePostCheck`): a check another one superseded since does nothing. */
        check: v.optional(v.string().max(MAX_LENGTH.id)),
        failures: v.optional(v.number()),
        runId: v.id("subAgentRuns"),
        waits: v.optional(v.number()),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        if (args.check !== undefined) {
            const run = await ctx.db.get("subAgentRuns", args.runId);

            if (run?.postCheckId !== args.check) {
                return null;
            }
        }

        await postRunResult(ctx, args.runId, args.attempt, args.failures, args.waits);

        return null;
    });

/** The child's loop is over: ends the run, or, when a Stop ended it first, lets the worker's next message go. */
export const finishRunFromLoop = async (
    ctx: MutationCtx,
    runId: Id<"subAgentRuns">,
    outcome: Exclude<SubAgentOutcome, { kind: "cancelled" }>,
): Promise<boolean> => {
    const ended = await finishRun(ctx, runId, outcome);

    if (!ended) {
        await resumeLineAfterStoppedRun(ctx, runId);
    }

    return ended;
};

export const completeRun = internalMutation
    .input({
        outcome: v.union(v.object({ error: v.string(), kind: v.literal("failed") }), v.object({ kind: v.literal("succeeded"), result: v.string() })),
        runId: v.id("subAgentRuns"),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => await finishRunFromLoop(ctx, args.runId, args.outcome));

// ─── Waiting on an approval ──────────────────────────────────────────────────

/** Approval rows read per page of a child thread's open requests. */
const APPROVAL_ROWS_SCANNED = 50;

/** Pages of a child thread's open requests read at most: far past what its runs record before the requests expire. */
const APPROVAL_PAGES_MAX = 10;

/**
 * The child thread's unanswered approval requests, as `recordPendingToolApprovals` stored them, newest first, page by
 * page up to {@link APPROVAL_PAGES_MAX} pages: the run that asks recorded its requests last, so a cut leaves out the
 * oldest. `truncated` says rows were left unread. The status is part of the index, so resolved requests never use up a
 * page, and an open one expires within `PENDING_APPROVAL_TTL_MS`.
 */
const pendingApprovalRows = async (ctx: Pick<QueryCtx, "db">, childThreadId: string): Promise<{ rows: Doc<"toolApprovalRuns">[]; truncated: boolean }> => {
    const rows: Doc<"toolApprovalRuns">[] = [];
    let cursor: string | null = null;
    let done = false;

    // Bounded: an open request expires within `PENDING_APPROVAL_TTL_MS`, and a run records a handful per step.
    for (let pages = 0; !done && pages < APPROVAL_PAGES_MAX; pages += 1) {
        const page = await ctx.db
            .query("toolApprovalRuns")
            .withIndex("by_threadId_status_createdAt", (q) => q.eq("threadId", childThreadId).eq("status", "pending"))
            .order("desc")
            .paginate({ cursor, numItems: APPROVAL_ROWS_SCANNED });

        rows.push(...page.page);
        cursor = page.continueCursor;
        done = page.isDone;
    }

    return { rows, truncated: !done };
};

/** Denies a child's unanswered approval requests and clears its waiting state: its run has ended, so nothing will answer them. */
const closeChildApprovals = async (ctx: MutationCtx, childThreadId: string, runId: Id<"subAgentRuns">, now: number): Promise<void> => {
    // Every page of the child's open requests, not only the first: a paused turn can record more than one page of them, and a
    // request left open here could still be answered with "Always allow" after its run ended.
    const { rows: open, truncated } = await pendingApprovalRows(ctx, childThreadId);
    // Rows left unread may still be open: the child keeps its waiting state then.
    let othersOpen = truncated;

    for (const row of open) {
        if (row.config.subAgentRunId === runId) {
            await denyToolApprovalRun(ctx, row._id, { now, resolvedBy: SUB_AGENT_RUN_ENDED_BY });
        } else {
            othersOpen = true;
        }
    }

    // The child waits on its owner only while some request on its thread is still open. Decided from the open rows alone, never from
    // what the child's latest turn or the caller's scope shows: by the time a run ends, its continuation has moved the turn past the
    // question it left, and a stopper without admission to the child reads none of it. A question the owner was
    // asked in the child's own chat has an open row of its own (counted in `othersOpen`), so it stays.
    if (!othersOpen) {
        await clearAwaitingInput(ctx.db, childThreadId as Id<"threads">);
    }
};

/** A reaper for `runId` that fires just past `reapAt`, the deadline it now owns. */
const scheduleReaperAt = async (ctx: Pick<MutationCtx, "scheduler">, runId: Id<"subAgentRuns">, reapAt: number, now: number): Promise<void> => {
    // A deadline already past (an older request expired during a resumed turn) reaps at once: the scheduler takes no negative delay.
    await ctx.scheduler.runAfter(Math.max(0, reapAt - now + SUB_AGENT_REAP_SLACK_MS), internal.sub_agents.functions.reapRun, { runId });
};

/**
 * Whether `threadId` is the child of a run that waits: only then does a new message there have a wait to end
 * ({@link endApprovalWaits}). One indexed read, empty for every thread that is no sub-agent's child.
 */
export const hasWaitingSubAgentRun = async (ctx: Pick<QueryCtx, "db">, threadId: string): Promise<boolean> => {
    const waiting = await ctx.db
        .query("subAgentRuns")
        .withIndex("by_childThreadId_and_status", (q) => q.eq("childThreadId", threadId).eq("status", "awaiting"))
        .first();

    return waiting !== null;
};

/**
 * Ends the one-shot runs of `childThreadId` whose wait a new message in the child moved past: none of the run's requests
 * is open on the latest turn any more, so nothing will answer them (the test `markRunAwaiting` uses). Read from the
 * waiting runs (a few: the fan-out cap) and the latest turn's open requests, so no history of pending rows is scanned.
 * Each ends as cancelled through `finishRun`, so its requests are denied, its slot is freed and its parent is told. A run
 * that waits again on a request still open (its continuation paused anew) is left waiting. Returns how many ended.
 */
export const endApprovalWaits = async (ctx: MutationCtx, childThreadId: string): Promise<number> => {
    const waiting = await ctx.db
        .query("subAgentRuns")
        .withIndex("by_childThreadId_and_status", (q) => q.eq("childThreadId", childThreadId).eq("status", "awaiting"))
        .take(CANCEL_THREAD_MAX);

    if (waiting.length === 0) {
        return 0;
    }

    const child = await ctx.db.get("threads", childThreadId as Id<"threads">);
    const open = openRequestsOfLatestTurn(await latestTurnRows(ctx, childThreadId as Id<"threads">, child?.activeLeafMessageId));
    // The runs a request still open on the latest turn belongs to: those still wait on something answerable.
    const stillWaiting = new Set<string>();

    for (const approvalId of open.keys()) {
        const row = await ctx.db
            .query("toolApprovalRuns")
            .withIndex("by_approvalId", (q) => q.eq("approvalId", approvalId))
            .first();

        if (row?.threadId === childThreadId && row.status === "pending" && row.config.subAgentRunId !== undefined) {
            stillWaiting.add(row.config.subAgentRunId);
        }
    }

    let ended = 0;

    for (const run of waiting) {
        if (run.mode !== "worker" && !stillWaiting.has(run._id) && (await finishRun(ctx, run._id, { kind: "cancelled" }))) {
            ended += 1;
        }
    }

    return ended;
};

/**
 * The send saved a message in `threadId` (`chat/http.ts`, after the save and its claim, any content type): a run waiting
 * on this child thread ends its wait ({@link endApprovalWaits}), and a result held here is released
 * ({@link releaseHeldResults}; `postRunResult` checks again, and holds it while a request is still open). Its own transaction, which
 * the send calls and does not fail on. Returns how many waits ended.
 */
export const afterOwnerMessage = internalMutation
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.number())
    .mutation(async ({ args, ctx }) => {
        const ended = (await hasWaitingSubAgentRun(ctx, args.threadId)) ? await endApprovalWaits(ctx, args.threadId) : 0;

        // Not gated on a pending request: the send itself may have just closed it (a reply to a secret request is denied by
        // `discardPausedThreadSecrets`). The release reads only ended runs bound here, and posts only unposted ones.
        await releaseHeldResults(ctx, args.threadId);

        return ended;
    });

/**
 * `running` → `awaiting`: the child stopped on an approval request recorded on its thread. The run keeps its fan-out
 * slot and posts nothing; its deadline becomes the request's own expiry. A no-op for a run that is not running (stopped
 * meanwhile), a worker's run, or one whose requests were already answered from the child's thread (that answer's
 * continuation ends the run). Returns whether it now waits. Called only from the run's own pause (its loop, its
 * continuation, or their retried write), so an end it causes never stops the run's live stream. A caller that just
 * recorded requests closes those left open when it returns false (`recordPendingToolApprovals`).
 */
export const markRunAwaiting = async (ctx: MutationCtx, runId: Id<"subAgentRuns">, resumedWith?: number): Promise<boolean> => {
    const run = await ctx.db.get("subAgentRuns", runId);

    if (!run || run.mode === "worker" || run.childThreadId === undefined) {
        return false;
    }

    // Ended while its step was recording the requests (a stop, a reap): the end closed what was open then, not what the step
    // recorded after it. Those requests are closed here, so none stays answerable and the child does not show as waiting.
    if (!isActiveSubAgentStatus(run.status)) {
        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        await closeChildApprovals(ctx, run.childThreadId, run._id, Date.now());

        return false;
    }

    // A retried write for a pause the owner has answered since: a newer resume set another deadline.
    if (run.status !== "running" || (resumedWith !== undefined && (run.reapAt ?? 0) !== resumedWith)) {
        return false;
    }

    // Only this run's own requests: an interactive request of the child's chat neither holds the run nor sets its deadline.
    const { rows: open } = await pendingApprovalRows(ctx, run.childThreadId);
    const own = open.filter((row) => row.config.subAgentRunId === run._id);

    if (own.length === 0) {
        return false;
    }

    // Only requests still on the child's latest turn can be answered: a sibling left from an earlier pause is not, and a message
    // the owner sent before the run started waiting moved past all of them, which ends the run as a message into a waiting child does.
    const pending: Doc<"toolApprovalRuns">[] = [];

    for (const row of own) {
        if (await findPendingRequestOnLatestTurn(ctx, run.childThreadId as Id<"threads">, row.approvalId)) {
            pending.push(row);
        }
    }

    if (pending.length === 0) {
        // Its end closes the run's own requests (`finishRun`). Called from the run's own pause, so its stream is not stopped.
        await finishRun(ctx, run._id, { kind: "cancelled" }, { fromOwnContinuation: true });

        return false;
    }

    // One waiting child per task or trigger: children admitted while none waited can reach an `ask` tool together. This read
    // and the write below share the transaction, so two pauses of one source serialize and only the first waits. The later
    // one ends with its request refused (its end denies the run's open requests), as an eval's child refuses an `ask` tool,
    // and its result says why. Only a first pause is checked: a run the owner already answered (`resumedBy`) keeps its right
    // to wait, so it and one newer sibling can wait at once.
    const chainProblem = run.resumedBy === undefined ? chainPauseProblem(run.chainSource, await chainHasWaitingRun(ctx, run.chainSource)) : undefined;

    if (chainProblem) {
        await finishRun(ctx, run._id, { error: chainProblem, kind: "failed" }, { fromOwnContinuation: true });

        return false;
    }

    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    const now = Date.now();
    // The wait ends when the first open request expires: a request created before admission must not hold a slot longer.
    const earliest = Math.min(...pending.map((row) => row.createdAt));
    const reapAt = earliest + PENDING_APPROVAL_TTL_MS;

    await patchById(ctx.db, "subAgentRuns", run._id, { reapAt, status: "awaiting", updatedAt: now });
    await scheduleReaperAt(ctx, run._id, reapAt, now);

    return true;
};

/**
 * `awaiting` → `running`, in the transaction that claims the owner's answer (`chat/lib/tool-approval-resume.ts`), so a
 * second answer to the same run is refused until the child waits again (`claimToolApproval`). The run gets a fresh run
 * window, with its reaper. A no-op for a run that is not waiting: stopped, failed by its reaper, or already resumed.
 */
export const resumeRunForAnswer = async (ctx: MutationCtx, runId: Id<"subAgentRuns">, approvalId: string): Promise<boolean> => {
    const run = await ctx.db.get("subAgentRuns", runId);

    if (run?.status !== "awaiting") {
        return false;
    }

    // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
    const now = Date.now();
    const reapAt = now + SUB_AGENT_STALE_MS;

    // `resumedBy` names the continuation's stream, so an end from outside can stop it (`liveContinuationOf`).
    await patchById(ctx.db, "subAgentRuns", run._id, { reapAt, resumedBy: approvalId, status: "running", updatedAt: now });
    await scheduleReaperAt(ctx, run._id, reapAt, now);

    return true;
};

/**
 * The run a continuation resumes, read when its job starts: `null` once it is no longer running (stopped or reaped since
 * the answer), else the deadline its resume set (`reapAt`), which names that resume for a later pause ({@link markRunAwaiting}).
 */
export const continuingRun = internalQuery
    .input({ runId: v.id("subAgentRuns") })
    .output(v.union(v.null(), v.number()))
    .query(async ({ args, ctx }) => {
        const run = await ctx.db.get("subAgentRuns", args.runId);

        return run?.status === "running" ? (run.reapAt ?? 0) : null;
    });

/** The text parts of a saved assistant row: what the child answered with. */
const assistantText = (row: Doc<"messages"> | null): string => {
    const message = row?.message as { content?: unknown; role?: string } | undefined;

    if (message?.role !== "assistant") {
        return "";
    }

    if (typeof message.content === "string") {
        return message.content;
    }

    return Array.isArray(message.content)
        ? (message.content as { text?: unknown; type?: string }[])
              .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
              .join("")
        : "";
};

/**
 * The end of a continuation on a sub-agent's child thread: ends the run once ({@link finishRunFromLoop}), with the
 * newest assistant text among the rows the continuation saved as its answer, so the parent hears of it. A second call,
 * or a run stopped meanwhile, is a no-op. Only the named rows count, and only those on the run's own child thread: a
 * reply the owner started in the child meanwhile, or a turn from before the approval, is never the answer.
 */
export const completeResumedRun = internalMutation
    .input({
        // The continuation's saved rows, oldest first; its last row can be a tool result (the step cap ended right after a tool ran).
        messageIds: v.optional(
            v.array(v.string().max(MAX_LENGTH.id)).check((ids) => ids.length <= COMPLETION_MESSAGE_IDS_MAX, { message: "Too many message ids" }),
        ),
        outcome: v.union(v.object({ error: v.string().max(MAX_LENGTH.short), kind: v.literal("failed") }), v.object({ kind: v.literal("succeeded") })),
        // The deadline the resume this continuation ran under set (`continuingRun`): a run that waits again, or that a
        // newer answer resumed since, is not this continuation's to end.
        resumedWith: v.optional(v.number()),
        runId: v.id("subAgentRuns"),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        if (args.resumedWith !== undefined) {
            const current = await ctx.db.get("subAgentRuns", args.runId);

            if (current?.status !== "running" || (current.reapAt ?? 0) !== args.resumedWith) {
                return false;
            }
        }

        if (args.outcome.kind === "failed") {
            return await finishRunFromLoop(ctx, args.runId, args.outcome);
        }

        const run = await ctx.db.get("subAgentRuns", args.runId);
        let text = "";
        const newestFirst = (args.messageIds ?? []).toReversed();

        for (const id of newestFirst) {
            const row = run?.childThreadId === undefined ? null : await ctx.db.get("messages", id as Id<"messages">);

            text = row && row.threadId === run?.childThreadId ? assistantText(row) : "";

            if (text !== "") {
                break;
            }
        }

        return await finishRunFromLoop(ctx, args.runId, { kind: "succeeded", result: text });
    });

/** How many of a thread's top rows {@link workerActivity} reads for the newest one saved. */
const ACTIVITY_ROWS = 25;

/**
 * When a worker run last showed progress. A headless run writes a message row per step (the pending row of the step
 * that follows), so its thread's newest row keeps this moving. A host run's thread shows nothing until the turn ends,
 * so its activity is its host events ({@link hostRunActivity}), and it may be waiting on a person, which is not being stuck.
 */
const workerActivity = async (ctx: QueryCtx, run: RunDoc, precision: "chunk" | "session"): Promise<{ at: number | undefined; waitingOnPerson: boolean }> => {
    if (run.runner?.kind === "host") {
        return await hostRunActivity(ctx, run, precision);
    }

    if (run.childThreadId === undefined) {
        return { at: undefined, waitingOnPerson: false };
    }

    // The newest SAVED row, not the highest in order: a nested run's post-back (one row each) can land mid-run above
    // the order the loop keeps saving its steps under, so the newest of the top rows is read. A loop whose newest step
    // is buried under more post-backs than this reads as quiet, and is failed only if its beats stopped landing too.
    const top = await ctx.db
        .query("messages")
        .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", run.childThreadId as Id<"threads">))
        .order("desc")
        .take(ACTIVITY_ROWS);

    return { at: top.length > 0 ? Math.max(...top.map((row) => row._creationTime)) : undefined, waitingOnPerson: false };
};

/**
 * Scheduled when a run is admitted (one-shot) or claimed (worker): fails a run that never reported,
 * which also frees its fan-out slot (and a stopped run's line). A one-shot run fails at its deadline.
 * A worker run is judged on activity ({@link workerReapDecision}): one still writing is checked again
 * when its quiet window would end, one quiet for all of it fails (and the lead hears of it as an
 * error, like any failed run it asked for), and a queued one is left to a stop or the queue.
 */
export const reapSubAgentRun = async (ctx: MutationCtx, runId: Id<"subAgentRuns">, now: number, claimedAt?: number): Promise<void> => {
    const run = await ctx.db.get("subAgentRuns", runId);

    // A reaper of an earlier claim of a worker run that was put back and claimed again: the newer claim has its own.
    if (claimedAt !== undefined && run?.startedAt !== claimedAt) {
        return;
    }

    // A run held by its lead's pause has not started: its clock starts when the pause ends (`releaseHeldRuns` queues a new reaper).
    if (run?.status === "queued" && (await isRunHeld(ctx, run))) {
        return;
    }

    // A pause ended lately and its release has not reached this run yet: its window starts from then.
    if (run?.status === "queued" && run.mode !== "worker") {
        const preferences = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", run.userId))
            .first();
        const due = preferences?.pauseEndedAt === undefined ? 0 : preferences.pauseEndedAt + SUB_AGENT_STALE_MS;

        if (now < due) {
            await ctx.scheduler.runAfter(due - now, internal.sub_agents.functions.reapRun, { runId });

            return;
        }
    }

    if (run?.mode !== "worker") {
        // A run that waited on an approval owns a later deadline, with a reaper of its own scheduled for it.
        if (run && !oneShotReapDue(run, now)) {
            return;
        }

        await finishRunFromLoop(ctx, runId, {
            error: run?.status === "awaiting" ? SUB_AGENT_APPROVAL_EXPIRED_MESSAGE : "The sub-agent did not finish in time.",
            kind: "failed",
        });

        return;
    }

    const activity = await workerActivity(ctx, run, "chunk");
    const decision = workerReapDecision({ lastActivityAt: activity.at, now, run, waitingOnPerson: activity.waitingOnPerson });

    if (decision.kind === "later") {
        await ctx.scheduler.runAfter(decision.delayMs, internal.sub_agents.functions.reapRun, { claimedAt, runId });
    } else if (decision.kind === "fail") {
        await finishRunFromLoop(ctx, runId, { error: WORKER_STALE_MESSAGE, kind: "failed" });
    }
};

/** The loop's heartbeat, once a minute from `execute.ts`. Only a live loop beats; a beat after its end writes nothing. */
export const beatSubAgentRun = async (ctx: MutationCtx, runId: Id<"subAgentRuns">, now: number): Promise<void> => {
    const run = await ctx.db.get("subAgentRuns", runId);

    if (run && isLoopLive(run)) {
        await patchById(ctx.db, "subAgentRuns", run._id, { beatAt: now });
    }
};

export const beatRun = internalMutation
    .input({ runId: v.id("subAgentRuns") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await beatSubAgentRun(ctx, args.runId, ctx.now);

        return null;
    });

/**
 * Scheduled at a cloud run's claim ({@link claimRun}), and again while its loop beats: a loop that stopped beating died
 * with its worker ({@link beatWatchDecision}). A running run then fails as interrupted, which frees its fan-out slot and
 * tells the lead at once instead of at the reaper's deadline; a worker run stopped while running lets the worker's next
 * message go. Tied to the claim, like the worker reaper.
 */
export const watchSubAgentRunBeat = async (ctx: MutationCtx, runId: Id<"subAgentRuns">, claimedAt: number, now: number): Promise<void> => {
    const run = await ctx.db.get("subAgentRuns", runId);

    // A run that waited on an approval is owned by its reaper's deadline (`reapAt`): its continuation does not beat, so the
    // watch would read the silence as a dead worker and fail a run that is still answering.
    if (!run || run.startedAt !== claimedAt || run.reapAt !== undefined) {
        return;
    }

    const activity = await workerActivity(ctx, run, "chunk");
    const decision = beatWatchDecision({ lastActivityAt: activity.at, now, run });

    if (decision.kind === "later") {
        // A look that gave up would leave the run unwatched: nothing else restarts the chain.
        await runAfterWithRetry(ctx.scheduler, decision.delayMs, internal.sub_agents.functions.watchRunBeat, { claimedAt, runId }, RUN_WATCH_RETRY);
    } else if (decision.kind === "dead") {
        await finishRunFromLoop(ctx, run._id, { error: INTERRUPTED_RUN_MESSAGE, kind: "failed" });
    }
};

export const watchRunBeat = internalMutation
    .input({ claimedAt: v.number(), runId: v.id("subAgentRuns") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await watchSubAgentRunBeat(ctx, args.runId, args.claimedAt, ctx.now);

        return null;
    });

export const reapRun = internalMutation
    .input({ claimedAt: v.optional(v.number()), runId: v.id("subAgentRuns") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await reapSubAgentRun(ctx, args.runId, ctx.now, args.claimedAt);

        return null;
    });

/** Overdue waiting runs reaped per pass; a full pass schedules the next at once (an idle shard is swept only daily). */
const OVERDUE_WAITS_REAPED = 20;

/**
 * Housekeeping backstop (`shardSweeps()`): a waiting run whose own reaper was lost is reaped once its deadline (`reapAt`,
 * the request's expiry) passed, so it never holds its parent's slot for good.
 */
export const reapOverdueWaits = internalMutation
    .input({})
    .output(v.number())
    .mutation(async ({ ctx }) => {
        const overdue = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_status_and_reapAt", (q) => q.eq("status", "awaiting").gt("reapAt", 0).lt("reapAt", ctx.now))
            .take(OVERDUE_WAITS_REAPED);

        for (const run of overdue) {
            await reapSubAgentRun(ctx, run._id, ctx.now);
        }

        if (overdue.length === OVERDUE_WAITS_REAPED) {
            // Named, not defaulted: the next pass must stay on this owner's shard.
            await runAfterOnShard(ctx.scheduler, 0, internal.sub_agents.functions.reapOverdueWaits, {}, currentShard() ?? ROOT_SHARD_KEY);
        }

        return overdue.length;
    });

/**
 * Whether the child's loop must stop: the run is no longer `running` — the
 * owner cancelled it, the reaper failed it, or it is gone.
 */
export const runShouldStop = async (ctx: Pick<MutationCtx | QueryCtx, "db">, runId: Id<"subAgentRuns">): Promise<boolean> => {
    const run = await ctx.db.get("subAgentRuns", runId);

    return !run || run.status !== "running";
};

/** {@link runShouldStop}, read by the child between steps (`execute.ts`). */
export const shouldRunStop = internalQuery
    .input({ runId: v.id("subAgentRuns") })
    .output(v.boolean())
    .query(async ({ args, ctx }) => await runShouldStop(ctx, args.runId));

/**
 * Cancels one run through {@link finishRun}, whatever it is doing: a queued run
 * is never claimed (`claimQueuedRun` refuses it), a running one stops at its
 * next step boundary (`shouldRunStop`). Returns whether this call ended it; an
 * ended run is a no-op, so a second cancel changes and posts nothing.
 */
export const cancelSubAgentRun = async (ctx: MutationCtx, runId: Id<"subAgentRuns">): Promise<boolean> => await finishRun(ctx, runId, { kind: "cancelled" });

/**
 * Cancels the messages queued behind a worker's current run, newest first so ending the head does not start the one
 * behind it just to cancel that too. For a worker whose thread is going away: a hard delete does not mark the thread
 * deleted before it ends the host turn, and the line must not start a message on it.
 */
export const cancelQueuedWorkerRuns = async (ctx: MutationCtx, threadId: string): Promise<void> => {
    const runs = await latestWorkerRuns(ctx, threadId);
    const queued = runs.filter((run) => run.status === "queued");

    for (const run of queued) {
        await cancelSubAgentRun(ctx, run._id);
    }
};

/** Runs read per stop; the fan-out cap keeps real ones to a handful, the bound is for a runaway. */
const CANCEL_THREAD_MAX = 20;

/** The queued, running and waiting runs a thread delegated, `CANCEL_THREAD_MAX` at most per status. */
const activeRunsOf = async (ctx: MutationCtx, parentThreadId: string): Promise<RunDoc[]> => {
    const runs: RunDoc[] = [];

    for (const status of ["queued", "running", "awaiting"] as const) {
        runs.push(
            ...(await ctx.db
                .query("subAgentRuns")
                .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", parentThreadId).eq("status", status))
                .take(CANCEL_THREAD_MAX)),
        );
    }

    return runs;
};

/**
 * Everything a thread delegated that is still going, and below those what they delegated (depth is
 * capped): what a stop of that thread must take down, or the sub-agents keep billing and post back
 * into a thread nobody waits on. Not what a person typed into a worker's own thread (those carry a
 * client id): only a Stop there ends them.
 */
const delegatedTree = async (ctx: MutationCtx, threadId: string, options: { withTyped?: boolean } = {}): Promise<RunDoc[]> => {
    const targets: RunDoc[] = [];
    // A Stop leaves the messages the user typed into a worker alone; a delete (`withTyped`) takes them too.
    const notTyped = (run: RunDoc) => options.withTyped === true || run.mode !== "worker" || run.clientId === undefined;
    const topLevel = await activeRunsOf(ctx, threadId);
    let level = topLevel.filter((run) => notTyped(run));

    while (level.length > 0 && targets.length < CANCEL_THREAD_MAX) {
        targets.push(...level);

        const below = await Promise.all(level.flatMap((run) => (run.childThreadId ? [activeRunsOf(ctx, run.childThreadId)] : [])));

        level = below.flat().filter((run) => notTyped(run));
    }

    return targets;
};

/** Cancels the caller's own runs among `targets`; returns how many this call ended. */
const cancelRuns = async (ctx: MutationCtx, targets: ReadonlyArray<RunDoc>, userId: string): Promise<number> => {
    let cancelled = 0;

    for (const run of targets) {
        if (run.userId === userId && (await cancelSubAgentRun(ctx, run._id))) {
            cancelled += 1;
        }
    }

    return cancelled;
};

/** Statuses whose runs a deleted thread's results are marked for: active ones first, few by the fan-out cap. */
const GONE_MARK_STATUSES = ["queued", "running", "awaiting", "succeeded", "failed", "cancelled"] as const;

/** Runs read per page, and at most per call, when a deleted thread's results are marked; past them a continuation goes on. */
const GONE_MARK_PAGE = 50;
const GONE_MARK_READ_MAX = 200;

/**
 * Marks every unposted result bound for `threadId` gone (`postFailed`), page by page through each status. Bounded per
 * call by the runs it reads ({@link GONE_MARK_READ_MAX}; a status with none costs nothing), past which it goes on in
 * {@link markDeletedThreadResults} from where it stopped. The active statuses come first, so the runs the delete ends
 * are marked in the delete's own transaction.
 */
const markResultsGone = async (ctx: MutationCtx, threadId: string, from: { cursor: string | null; status: number }): Promise<void> => {
    let { cursor, status } = from;
    let read = 0;

    while (status < GONE_MARK_STATUSES.length) {
        if (read >= GONE_MARK_READ_MAX) {
            await ctx.scheduler.runAfter(0, internal.sub_agents.functions.markDeletedThreadResults, { cursor, status, threadId });

            return;
        }

        const page = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", threadId).eq("status", GONE_MARK_STATUSES[status]!))
            .paginate({ cursor, numItems: GONE_MARK_PAGE });

        read += page.page.length;

        for (const run of page.page) {
            if (run.resultPostedAt === undefined && run.resultTakenAt === undefined && run.postFailed === undefined) {
                await patchById(ctx.db, "subAgentRuns", run._id, { postFailed: GONE_PARENT_REASON });
            }
        }

        cursor = page.isDone ? null : page.continueCursor;
        status += page.isDone ? 1 : 0;
    }
};

/** The rest of a deleted thread's results, past what one call marks ({@link markResultsGone}). */
export const markDeletedThreadResults = internalMutation
    .input({ cursor: v.union(v.string(), v.null()), status: v.number(), threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await markResultsGone(ctx, args.threadId, { cursor: args.cursor, status: args.status });

        return null;
    });

/** Delegated runs of a deleted thread ended per call; past them a continuation goes on. */
const DELETED_DELEGATED_CANCEL_MAX = 100;

/**
 * Ends the runs a deleted thread delegated that are still active, {@link DELETED_DELEGATED_CANCEL_MAX} per call, with a
 * continuation ({@link cancelDeletedThreadDelegated}) while more remain. A continuation is scheduled only after a pass that
 * ended a run, so one that cannot end anything stops instead of looping.
 */
const cancelDelegatedOfDeletedThread = async (ctx: MutationCtx, threadId: string): Promise<void> => {
    let budget = DELETED_DELEGATED_CANCEL_MAX;
    let ended = 0;
    let more = false;

    for (const status of ["queued", "awaiting", "running"] as const) {
        if (budget === 0) {
            more = true;

            break;
        }

        const runs = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", threadId).eq("status", status))
            .take(budget + 1);

        more ||= runs.length > budget;

        for (const run of runs.slice(0, budget)) {
            budget -= 1;
            ended += (await cancelSubAgentRun(ctx, run._id)) ? 1 : 0;
        }
    }

    if (more && ended > 0) {
        await ctx.scheduler.runAfter(0, internal.sub_agents.functions.cancelDeletedThreadDelegated, { threadId });
    }
};

/** The rest of a deleted thread's delegated runs, past what one call ends ({@link cancelDelegatedOfDeletedThread}). */
export const cancelDeletedThreadDelegated = internalMutation
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await cancelDelegatedOfDeletedThread(ctx, args.threadId);

        return null;
    });

/**
 * Cancels the queued runs of a deleted (worker) thread, newest first, so ending the head last starts nothing after it. A
 * worker's queue has no cap: past {@link DELETED_QUEUE_CANCEL_MAX} per call, {@link cancelDeletedThreadQueue} goes on.
 */
const cancelQueueOfDeletedThread = async (ctx: MutationCtx, threadId: string): Promise<void> => {
    const queued = await ctx.db
        .query("subAgentRuns")
        .withIndex("by_childThreadId_and_status", (q) => q.eq("childThreadId", threadId).eq("status", "queued"))
        .order("desc")
        .take(DELETED_QUEUE_CANCEL_MAX + 1);

    for (const run of queued.slice(0, DELETED_QUEUE_CANCEL_MAX)) {
        await cancelSubAgentRun(ctx, run._id);
    }

    if (queued.length > DELETED_QUEUE_CANCEL_MAX) {
        await ctx.scheduler.runAfter(0, internal.sub_agents.functions.cancelDeletedThreadQueue, { threadId });
    }
};

/** The rest of a deleted thread's queue, past what one call cancels ({@link cancelQueueOfDeletedThread}). */
export const cancelDeletedThreadQueue = internalMutation
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await cancelQueueOfDeletedThread(ctx, args.threadId);

        return null;
    });

/**
 * A thread is being hard-deleted: the runs it is the child of end as cancelled, and so do the runs it delegated, as a
 * Stop would end them. A waiting run's request goes with the thread, so nothing would answer it: left alone, the run
 * would hold its fan-out slot until its reaper. The thread's own queued worker runs go first, so ending the one going
 * does not start the next on a thread that is going away. Every end goes through `finishRun`, which also stops a
 * resumed run's live continuation.
 */
export const endSubAgentRunsOfDeletedThread = async (ctx: MutationCtx, threadId: string, userId: string | undefined): Promise<void> => {
    // A result bound for this thread has nowhere to go: one posted behind the delete's cursor would outlive it. Marked
    // first, so neither the ends below (and the results they release) nor a retry already scheduled posts here.
    await markResultsGone(ctx, threadId, { cursor: null, status: 0 });

    await cancelQueueOfDeletedThread(ctx, threadId);

    for (const status of ["awaiting", "running"] as const) {
        const runs = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_childThreadId_and_status", (q) => q.eq("childThreadId", threadId).eq("status", status))
            .take(CANCEL_THREAD_MAX);

        for (const run of runs) {
            await finishRun(ctx, run._id, { kind: "cancelled" });
        }
    }

    // Only an owned thread delegates (`delegateToSubAgent` admits runs for the parent's owner alone). Unlike a Stop, the
    // runs the user typed into a worker go too: their lead and the thread their results go to are gone, and they spend.
    if (userId !== undefined) {
        await cancelRuns(ctx, await delegatedTree(ctx, threadId, { withTyped: true }), userId);
    }

    // The tree reads one page per status: the rest of what the thread delegated ends in bounded batches.
    await cancelDelegatedOfDeletedThread(ctx, threadId);
};

/**
 * What stopping `threadId` cancels, for the chat Stop paths. A sub-agent's own
 * thread, while its run is active, cancels only that run — not siblings, not the
 * sub-agents it started itself. Any other thread cancels every queued or running run it delegated and, below those,
 * what they delegated (depth is capped), so a stopped parent does not leave the cost running. Only the caller's own
 * runs count: a collaborator's Stop on someone's thread never reaches them.
 * Returns how many runs this call ended.
 */
export const cancelSubAgentRunsForStop = async (ctx: MutationCtx, threadId: string, userId: string): Promise<number> => {
    // A worker's thread holds many runs and may have messages queued: a Stop means the one going.
    const own = workerCurrentRun(await latestWorkerRuns(ctx, threadId)) ?? null;

    // Once its own run has ended, the thread is an ordinary one again: a reply the
    // user got there may have delegated runs of its own.
    return await cancelRuns(ctx, own ? [own] : await delegatedTree(ctx, threadId), userId);
};

// ─── Public ──────────────────────────────────────────────────────────────────

const vRunView = v.object({
    _id: v.id("subAgentRuns"),
    childThreadId: v.union(v.string(), v.null()),
    completedAt: v.union(v.number(), v.null()),
    createdAt: v.number(),
    depth: v.number(),
    error: v.union(v.string(), v.null()),
    result: v.union(v.string(), v.null()),
    status: vSubAgentRunStatus,
    task: v.string(),
});

/** The run a `delegateToSubAgent` call started — the tool part knows only its call id. The caller's own runs only. */
export const getRunByToolCall = authQuery
    .input({ toolCallId: v.string().check((value) => value.length > 0 && value.length <= 256, { message: "Invalid tool call id" }) })
    .output(v.union(vRunView, v.null()))
    .query(async ({ args, ctx }) => {
        const run = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_user_and_toolCallId", (q) => q.eq("userId", ctx.user.userId).eq("toolCallId", args.toolCallId))
            .first();

        if (!run) {
            return null;
        }

        return {
            _id: run._id,
            childThreadId: run.childThreadId ?? null,
            completedAt: run.completedAt ?? null,
            createdAt: run.createdAt,
            depth: run.depth,
            error: run.error ?? null,
            result: run.result ?? null,
            status: run.status,
            task: run.task,
        };
    });

/** Waiting runs read per parent conversation: at most `SUB_AGENT_MAX_CONCURRENT` go at once, so this is far past real. */
const AWAITING_RUNS_READ = 10;

/** Requests listed per parent conversation at most, across its waiting sub-agents. */
const SUB_AGENT_APPROVALS_LISTED_MAX = 10;

/** Characters of a request's tool input sent to the card: approving runs the whole call, and the card says how much is cut. */
const SUB_AGENT_APPROVAL_INPUT_MAX = 4000;

/** The first `max` UTF-16 units of `text`, one fewer when the cut would split a surrogate pair. */
const cutAt = (text: string, max: number): string => {
    const cut = text.slice(0, max);
    const last = cut.codePointAt(cut.length - 1);

    return last !== undefined && text.length > max && last >= 0xd8_00 && last <= 0xdb_ff ? cut.slice(0, -1) : cut;
};

/**
 * What a child's `askUser` call asks, whole: the call is bounded by its own schema (at most four questions of 1,000 characters with
 * six choices of 200 each), so nothing is cut, unlike a tool's input. The card shows it as plain text.
 */
const vSubAgentQuestion = v.object({
    choices: v.optional(v.array(v.string())),
    question: v.optional(v.string()),
    questions: v.optional(v.array(v.object({ choices: v.optional(v.array(v.string())), multiSelect: v.optional(v.boolean()), question: v.string() }))),
});

type SubAgentQuestion = Infer<typeof vSubAgentQuestion>;

const stringsOf = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;

const asRecord = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});

/** The question of a saved `askUser` call, field by field, so nothing the model added beside the schema reaches the card. */
const questionView = (input: unknown): SubAgentQuestion => {
    const raw = asRecord(input);
    const choices = stringsOf(raw["choices"]);
    const questions = Array.isArray(raw["questions"])
        ? raw["questions"].flatMap((entry: unknown) => {
              const asked = asRecord(entry);
              const askedChoices = stringsOf(asked["choices"]);

              return typeof asked["question"] === "string"
                  ? [
                        {
                            ...(askedChoices && { choices: askedChoices }),
                            ...(asked["multiSelect"] === true && { multiSelect: true }),
                            question: asked["question"],
                        },
                    ]
                  : [];
          })
        : [];

    return {
        ...(choices && { choices }),
        ...(typeof raw["question"] === "string" && { question: raw["question"] }),
        ...(questions.length > 0 && { questions }),
    };
};

const vSubAgentApproval = v.object({
    // The tool is never allowed for good (`isAlwaysAllowRefused`): the card offers no "Always allow".
    alwaysRefused: v.boolean(),
    approvalId: v.string(),
    childThreadId: v.id("threads"),
    /** The whole input, before the cut, holds a hidden character nothing explains: the card warns whether or not the part it shows does. */
    hidesText: v.boolean(),
    input: v.string(),
    omittedCharacters: v.number(),
    /** The run's OTHER requests open beside this one (at least that many): an answer resumes the run, which closes them unanswered. */
    othersOpen: v.number(),
    /** Set for a child's own question (the built-in `askUser`, never an MCP tool of that name): answered by `answerAskUser`, not as an approval. */
    question: v.union(v.null(), vSubAgentQuestion),
    runId: v.id("subAgentRuns"),
    server: v.union(v.string(), v.null()),
    skillSlug: v.union(v.string(), v.null()),
    toolName: v.union(v.string(), v.null()),
});

type SubAgentApproval = Infer<typeof vSubAgentApproval>;

/** What the parent's card shows of one open request: the tool input is cut, and the card says by how much. */
const approvalView = (run: RunDoc, row: Doc<"toolApprovalRuns">, request: PendingToolRequest): SubAgentApproval => {
    // A question carries no tool input to approve: the whole question is the card, uncut, and no label stamps the built-in.
    if (isQuestionRequest(request)) {
        return {
            // A question takes no permission, so there is no "always allow" to refuse.
            alwaysRefused: false,
            approvalId: row.approvalId,
            childThreadId: row.threadId as Id<"threads">,
            hidesText: false,
            input: "",
            omittedCharacters: 0,
            othersOpen: 0,
            question: questionView(request.input),
            runId: run._id,
            server: null,
            skillSlug: run.skillSlug ?? null,
            toolName: ASK_USER_TOOL_NAME,
        };
    }

    let input = "";

    if (typeof request.input === "string") {
        input = request.input;
    } else if (request.input !== undefined && request.input !== null) {
        input = JSON.stringify(request.input, null, 2);
    }

    const shown = cutAt(input, SUB_AGENT_APPROVAL_INPUT_MAX);

    return {
        alwaysRefused: isAlwaysAllowRefused((request.toolName && row.config.toolPermissionKeys?.[request.toolName]) || ""),
        approvalId: row.approvalId,
        childThreadId: row.threadId as Id<"threads">,
        // Judged on the whole input: a character after the cut is approved with the call all the same.
        hidesText: inputHidesText(request.input, request.toolName ?? undefined),
        input: shown,
        // Characters as the card counts them: code points, not UTF-16 units.
        omittedCharacters: [...input].length - [...shown].length,
        othersOpen: 0,
        question: null,
        runId: run._id,
        // The labels the pause stamped on the call (MCP, connector or device), as the chat's own card shows them.
        server: request.label?.server ?? null,
        skillSlug: run.skillSlug ?? null,
        toolName: request.label?.tool ?? request.toolName,
    };
};

/**
 * Up to `room` open requests of one waiting run, and whether the cap dropped one (`cut`: the card says more wait in the
 * child's thread); none for a child that is not the caller's or is locked. Reads the child, its latest turn once
 * (through a reader keyed on the child alone; it returns at most `LATEST_MESSAGE_WINDOW` rows) and, by id, the approval
 * row of each open request on that turn until one passes past the cap.
 */
const openRequestsOfRun = async (ctx: QueryCtx, run: RunDoc, userId: string, room: number): Promise<{ cut: boolean; requests: SubAgentApproval[] }> => {
    if (run.userId !== userId || run.childThreadId === undefined) {
        return { cut: false, requests: [] };
    }

    const child = await ctx.db.get("threads", run.childThreadId as Id<"threads">);

    if (!child || child.deleted === true || child.userId !== userId || isThreadLocked(child)) {
        return { cut: false, requests: [] };
    }

    // Proven the caller's own above: its rows (and a grantee's replies in it) are theirs to read through it.
    admitOwnedThread(ctx, child, userId);

    // Only the requests still open on the child's latest turn: the ones an answer is checked against.
    const open = openRequestsOfLatestTurn(await latestTurnRows(admittedThreadMessages(ctx, child._id), child._id, child.activeLeafMessageId));
    const requests: SubAgentApproval[] = [];

    // Filtered first, then capped: a row left out takes no slot, and `cut` means a listable request was dropped.
    for (const [approvalId, request] of open) {
        const row = await ctx.db
            .query("toolApprovalRuns")
            .withIndex("by_approvalId", (q) => q.eq("approvalId", approvalId))
            .first();

        if (row?.threadId !== child._id || row.status !== "pending" || row.userId !== userId || row.config.subAgentRunId !== run._id) {
            continue;
        }

        if (requests.length >= room) {
            return { cut: true, requests: withOthersOpen(requests, true) };
        }

        requests.push(approvalView(run, row, request));
    }

    return { cut: false, requests: withOthersOpen(requests, false) };
};

/** Each request of one run's pause told how many others of the pause are open beside it; `cut`: at least one more was left out. */
const withOthersOpen = (requests: SubAgentApproval[], cut: boolean): SubAgentApproval[] =>
    requests.map((request) => {
        return { ...request, othersOpen: requests.length - 1 + (cut ? 1 : 0) };
    });

/**
 * The open approval requests of the sub-agents waiting in a conversation, for the cards in that (parent) conversation.
 * Bounded: at most `AWAITING_RUNS_READ` runs, each costing its child, one latest-turn read and one approval row by id
 * per open request on that turn (the requests of one assistant message); ten requests
 * listed in all, with the runs the cap cut short in `cut`. Its owner only: a stranger's parent answers NOT_FOUND, a locked parent asks for its unlock proof, and a locked child's
 * requests stay out (its owner unlocks the child to answer). The answer goes through `respondToToolApproval` on the
 * child thread, so the claim there decides it.
 */
export const listSubAgentApprovals = authQuery
    .input({ parentThreadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.object({ cut: v.array(v.id("subAgentRuns")), requests: v.array(vSubAgentApproval) }))
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const parent = await requireOwnedThread(ctx, args.parentThreadId, userId, args.unlockProof);

        if (parent.deleted === true) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        const runs = await ctx.db
            .query("subAgentRuns")
            .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", parent._id).eq("status", "awaiting"))
            .take(AWAITING_RUNS_READ);
        const requests: SubAgentApproval[] = [];
        // Runs whose requests the cap left out: their cards point to the child's thread.
        const cut: Id<"subAgentRuns">[] = [];

        for (const run of runs) {
            const listed = await openRequestsOfRun(ctx, run, userId, SUB_AGENT_APPROVALS_LISTED_MAX - requests.length);

            requests.push(...listed.requests);

            if (listed.cut) {
                cut.push(run._id);
            }
        }

        return { cut, requests };
    });

/**
 * Cancels a run for the owner of its parent thread ({@link cancelSubAgentRun}): anyone
 * else, and a run that does not exist, answers NOT_FOUND so ids cannot be
 * probed. Returns whether this call ended the run.
 */
export const cancelOwnedSubAgentRun = async (ctx: MutationCtx, runId: Id<"subAgentRuns">, userId: string): Promise<boolean> => {
    const run = await ctx.db.get("subAgentRuns", runId);
    const parent = run ? await ctx.db.get("threads", run.parentThreadId as Id<"threads">) : null;

    if (!run || !parent || parent.userId !== userId || run.userId !== userId) {
        throw new LunoraError("NOT_FOUND", "Run not found");
    }

    return await cancelSubAgentRun(ctx, run._id);
};

/**
 * Stops one sub-agent run, from its card. Ends the run at once (its slot is
 * free, the parent gets the post-back); a running child finishes the step it
 * is in, which is billed, and runs no more. Cancelling an ended run is a no-op.
 */
export const cancelRun = authMutation
    .use(rateLimit("chat/update"))
    .input({ runId: v.id("subAgentRuns") })
    .output(v.object({ cancelled: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const cancelled = await cancelOwnedSubAgentRun(ctx, args.runId, ctx.user.userId);

        ctx.log.event("sub_agents.cancel_run", { cancelled });

        return { cancelled };
    });

// ─── Workers: person-facing procedures ───────────────────────────────────────

const vWorkerReceipt = v.object({ runId: v.id("subAgentRuns"), state: vSubAgentRunStatus, workerId: v.string() });

const WORKER_REFUSAL_CODES = {
    archived: "CONFLICT",
    forbidden: "FORBIDDEN",
    limit: "TOO_MANY_REQUESTS",
    not_found: "NOT_FOUND",
    other: "BAD_REQUEST",
} as const;

const dispatchOrThrow = async (ctx: MutationCtx, args: WorkerRunArgs): Promise<WorkerReceipt> => {
    const dispatched = await dispatchWorkerRun(ctx, args);

    if ("error" in dispatched) {
        throw new LunoraError(WORKER_REFUSAL_CODES[dispatched.kind], dispatched.error);
    }

    return dispatched;
};

/**
 * A person creates a worker under one of their own threads, with its first task. Same caps and
 * rate limit as a lead's delegation; no lead run vouches for the tools, so the allowlist stands as
 * asked and every run still builds only what the user's own permissions allow a headless run.
 */
export const createWorker = authMutation
    .use(rateLimit("chat/update"))
    .input({
        clientId: v.string().max(WORKER_CLIENT_ID_MAX),
        // Run the worker on a coding agent on one of the caller's computers instead of in the cloud.
        host: v.optional(vHostRunnerRequest),
        leadThreadId: v.id("threads"),
        model: v.optional(v.string().max(200)),
        name: v.string().max(WORKER_NAME_MAX),
        skill: v.optional(v.string().max(SUB_AGENT_SKILL_SLUG_MAX)),
        task: v.string().max(SUB_AGENT_TASK_MAX),
        toolAllowlist: v.optional(v.array(v.string().max(128)).max(SUB_AGENT_MAX_TOOLS)),
        /** A locked chat's passcode proof, which every write to it needs. */
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(vWorkerReceipt)
    .mutation(async ({ args, ctx }) => {
        // The same gate as every other write to the chat: a locked lead needs its proof before a worker starts under it.
        throwUnlessGranted(
            await threadGateOutcome(ctx, { level: "write", threadId: args.leadThreadId, unlockProof: args.unlockProof, userId: ctx.user.userId }),
        );

        const lead = await ctx.db.get("threads", args.leadThreadId);
        const receipt = await dispatchOrThrow(ctx, {
            clientId: args.clientId,
            dispatchedBy: "user",
            ...(args.host && { runner: { ...args.host, kind: "host" as const } }),
            ...(ctx.user.impersonatedBy && { impersonated: true }),
            ...(lead?.model !== undefined && { parentModel: lead.model }),
            ...(args.model !== undefined && { model: args.model }),
            name: args.name,
            // The member's verified active organization, the last fallback after the lead's stored one: a lead with none
            // (a bot, comparison or temporary chat) must not leave the worker uncapped.
            ...(ctx.user.activeOrganization?.id && { organizationId: ctx.user.activeOrganization.id }),
            parentThreadId: args.leadThreadId,
            ...(args.skill !== undefined && { skillSlug: args.skill }),
            task: args.task,
            ...(args.toolAllowlist !== undefined && { toolAllowlist: args.toolAllowlist }),
            userId: ctx.user.userId,
        });

        // The worker's report reaches the lead chat and every chat above it, quoting the task: a task from an admin acting as the owner or an
        // extension's grant, or one quoting someone else (`>` lines), is not the owner's words there.
        if (carriesQuotedLines(args.task) || (await callerSessionNotOwn(ctx))) {
            await markOthersWords(ctx, args.leadThreadId, ctx.now);
            await markLeadChain(ctx, args.leadThreadId, ctx.now);
        }

        ctx.log.event("sub_agents.create_worker", {
            hasSkill: args.skill !== undefined,
            runner: args.host ? "host" : "cloud",
            state: receipt.state,
            toolCount: args.toolAllowlist?.length ?? null,
        });

        return receipt;
    });

/**
 * The user types into a worker's thread. One message starts one run: the `clientId` dedupes a retry
 * or a redelivery, which returns the first run's receipt. An archived worker refuses; a stranger's
 * id is NOT_FOUND, as an id that does not exist is.
 */
export const dispatchToWorker = authMutation
    .use(rateLimit("chat/update"))
    .input({
        clientId: v.string().max(WORKER_CLIENT_ID_MAX),
        message: v.string().max(SUB_AGENT_TASK_MAX),
        /** Nothing but what the person typed is in the message (`acp/lib/send-turn.ts`). */
        own: v.optional(v.boolean()),
        workerId: v.id("threads"),
    })
    .output(vWorkerReceipt)
    .mutation(async ({ args, ctx }) => {
        const origin = await workerOrigin(ctx, args.workerId);

        if (!origin || origin.userId !== ctx.user.userId) {
            throw new LunoraError("NOT_FOUND", "Worker not found.");
        }

        const isNotOwn = await callerSessionNotOwn(ctx);
        const receipt = await dispatchOrThrow(ctx, {
            childThreadId: args.workerId,
            clientId: args.clientId,
            dispatchedBy: "user",
            ...(args.own === true && !isNotOwn && { ownWords: true }),
            ...(ctx.user.impersonatedBy && { impersonated: true }),
            // As in `createWorker`: the last fallback after the worker's and the lead's stored organizations.
            ...(ctx.user.activeOrganization?.id && { organizationId: ctx.user.activeOrganization.id }),
            parentThreadId: origin.parentThreadId,
            task: args.message,
            userId: ctx.user.userId,
        });

        // The worker's report reaches every chat above it: a message from an admin acting as the owner or an extension's grant, or one quoting
        // someone else (`>` lines, which arrive unmarked), is not the owner's words there.
        if (carriesQuotedLines(args.message) || isNotOwn) {
            // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
            await markLeadChain(ctx, args.workerId, Date.now());
        }

        ctx.log.event("sub_agents.dispatch_to_worker", { runner: origin.runner?.kind ?? "cloud", state: receipt.state });

        return receipt;
    });

/**
 * Whether `workerId` is a worker of this user's that runs on a computer. The tools ask it before a call runs, to make
 * a message to such a worker need a person's approval whatever the tool's mode says.
 */
export const isHostWorker = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id), workerId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const origin = await workerOrigin(ctx, args.workerId);

        return origin?.userId === args.userId && origin.runner?.kind === "host";
    });

/**
 * Sets which sources may dispatch to a lead's workers, for the lead's owner. `hostDispatch` is always
 * `ask`: the schema admits no other value. `outside_agent` is for cloud workers only (checked at each
 * dispatch). Takes effect on the next dispatch; runs already queued keep what they were admitted under.
 */
export const setWorkerPolicy = authMutation
    .use(rateLimit("chat/update"))
    .input({
        allowedSources: v.array(vDispatchSource).max(DISPATCH_SOURCES.length),
        leadThreadId: v.id("threads"),
        maxDispatchesPerHour: v.optional(
            v
                .number()
                .min(1)
                .max(WORKER_POLICY_MAX_PER_HOUR)
                .check((value) => Number.isSafeInteger(value), { message: "Must be a whole number" }),
        ),
        /** A locked chat's passcode proof, which every write to it needs. */
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const lead = await ctx.db.get("threads", args.leadThreadId);

        if (!lead || lead.deleted || lead.userId !== ctx.user.userId) {
            throw new LunoraError("NOT_FOUND", "Conversation not found.");
        }

        // A locked lead's policy is part of its content: the same write gate as every other change to it.
        throwUnlessGranted(await threadGateOutcome(ctx, { level: "write", threadId: lead._id, unlockProof: args.unlockProof, userId: ctx.user.userId }));

        const policy: Infer<typeof vWorkerPolicy> = {
            allowedSources: [...new Set(args.allowedSources)],
            hostDispatch: "ask",
            ...(args.maxDispatchesPerHour !== undefined && { maxDispatchesPerHour: args.maxDispatchesPerHour }),
        };

        await patchThread(ctx.db, lead._id, { workerPolicy: policy });

        ctx.log.event("sub_agents.set_worker_policy", {
            allowedSources: policy.allowedSources.length,
            capped: policy.maxDispatchesPerHour !== undefined,
        });

        return null;
    });

/**
 * Stops a worker for its owner. `current` ends the one run the person meant — `runId`, the run their
 * view showed — and only while it is still live: a run that finished meanwhile is not replaced by the
 * one behind it, which the person never saw. `all_queued` ends the running run and every queued run
 * behind it — newest first, so ending the head does not start the one behind it just to cancel that
 * too. A run ended while queued was never charged. A run stopped while running finishes its step, and
 * the next message waits for that loop to exit (`resumeLineAfterStoppedRun`); what that run delegated
 * to sub-agents is ended with it (`delegatedTree`). The `clientId` dedupes a retried click. Returns
 * how many runs this call ended.
 */
export const stopWorker = authMutation
    .use(rateLimit("chat/update"))
    .input({
        clientId: v.string().max(WORKER_CLIENT_ID_MAX),
        // The run the stop is meant for: required with `current`, ignored by `all_queued`.
        runId: v.optional(v.id("subAgentRuns")),
        scope: v.union(v.literal("current"), v.literal("all_queued")),
        workerId: v.id("threads"),
    })
    .output(v.object({ cancelled: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const origin = await workerOrigin(ctx, args.workerId);

        if (!origin || origin.userId !== ctx.user.userId) {
            throw new LunoraError("NOT_FOUND", "Worker not found.");
        }

        if (args.scope === "current" && args.runId === undefined) {
            throw new LunoraError("BAD_REQUEST", "Say which run to stop.");
        }

        if (
            args.clientId.length === 0 ||
            !(await claimOnce(ctx, WORKER_STOP_SCOPE, `${args.workerId}:${args.clientId}`, WORKER_DISPATCH_CLAIM_TTL_MS, ctx.user.userId))
        ) {
            ctx.log.event("sub_agents.stop_worker", { cancelled: 0, repeated: true, scope: args.scope, targets: 0 });

            return { cancelled: 0 };
        }

        const recent = await latestWorkerRuns(ctx, args.workerId);
        // Newest queued run first: ending the head earlier would start the one behind it just to cancel that too.
        const targets =
            args.scope === "all_queued"
                ? [...recent.filter((run) => run.status === "queued"), ...recent.filter((run) => run.status === "running")]
                : recent.filter((run) => run._id === args.runId && isActiveSubAgentStatus(run.status));

        let cancelled = 0;

        for (const run of targets) {
            const wasRunning = run.status === "running";

            if (await cancelSubAgentRun(ctx, run._id)) {
                cancelled += 1;

                if (wasRunning) {
                    await cancelRuns(ctx, await delegatedTree(ctx, args.workerId), ctx.user.userId);
                }
            }
        }

        ctx.log.event("sub_agents.stop_worker", { cancelled, scope: args.scope, targets: targets.length });

        return { cancelled };
    });

const vRunDelivery = v.union(v.literal("failed"), v.literal("none"), v.literal("pending"), v.literal("posted"));

const vWorkerRunView = v.object({
    createdAt: v.number(),
    // Whether the lead received this run's result: posted, still waiting, given up, or never owed.
    delivery: vRunDelivery,
    // Who sent it; null on a run from before that was recorded.
    dispatchedBy: v.union(vDispatchSource, v.null()),
    runId: v.id("subAgentRuns"),
    state: vSubAgentRunStatus,
    task: v.string(),
});

/** Runs a worker view lists, newest first. */
const WORKER_RUNS_SHOWN = 5;

const vFollowUp = v.union(v.literal("none"), v.literal("queue"), v.literal("steer"), v.literal("steer-restart"));

const vWorkerView = v.object({
    activeRunId: v.union(v.id("subAgentRuns"), v.null()),
    archived: v.boolean(),
    // How a message sent while a run is going is handled, from the runner's capabilities.
    followUp: vFollowUp,
    // When the running run last wrote into the thread, null when none is running: the client shows
    // "No progress" once `quietAfterMs` has passed since, as a live query does not re-run with the clock.
    lastActivityAt: v.union(v.number(), v.null()),
    lastRunAt: v.number(),
    lastRunStatus: vSubAgentRunStatus,
    leadThreadId: v.string(),
    name: v.string(),
    // Why the latest run's result never reached the lead, once the post gave up; null when it did or was never owed.
    postFailed: v.union(v.string(), v.null()),
    // Queued runs waiting behind the one going (or for it to be claimed), for the Stop choice.
    queuedRuns: v.number(),
    quietAfterMs: v.number(),
    // The latest runs, each with its own state and delivery: one run's result never holds up another's.
    runs: v.array(vWorkerRunView),
    state: v.union(v.literal("idle"), v.literal("queued"), v.literal("running")),
    // A run was stopped and its loop has not exited: it still writes, and the queue waits for it.
    stopping: v.boolean(),
    workerId: v.string(),
});

/** A worker's name is its thread title, which a locked chat does not show. */
const workerName = (thread: Doc<"threads">, run: RunDoc): string =>
    isThreadLocked(thread) ? LOCKED_THREAD_TITLE : (thread.title ?? cutText(run.task.split("\n", 1)[0]!, WORKER_NAME_MAX));

/** What a worker is doing, from its active run if it has one. A stopped run still unwinding is `stopping` (see {@link progressFields}), not a state. */
const workerState = (working: RunDoc | undefined): "idle" | "queued" | "running" => {
    if (!working) {
        return "idle";
    }

    return working.status === "running" ? "running" : "queued";
};

/** The progress and run-list fields of a worker view: activity only for a running run, so an idle or queued worker's list never re-runs on a message. */
const progressFields = async (
    ctx: QueryCtx,
    group: ReadonlyArray<RunDoc>,
    working: RunDoc | undefined,
    locked: boolean,
): Promise<{ lastActivityAt: number | null; queuedRuns: number; quietAfterMs: number; runs: Infer<typeof vWorkerRunView>[]; stopping: boolean }> => {
    const activity = working?.status === "running" ? await workerActivity(ctx, working, "session") : undefined;

    return {
        // No quiet notice while the agent waits on a person's answer: that is not being stuck.
        lastActivityAt: working?.status === "running" && !activity?.waitingOnPerson ? Math.max(working.startedAt ?? 0, activity?.at ?? 0) : null,
        queuedRuns: group.filter((run) => run.status === "queued").length,
        quietAfterMs: SUB_WORKER_QUIET_MS,
        // A locked chat shows none of its content: the run list (task, times, delivery, source) is withheld whole.
        runs: (locked ? [] : group.slice(0, WORKER_RUNS_SHOWN)).map((run) => {
            return {
                createdAt: run.createdAt,
                delivery: runDelivery(run),
                dispatchedBy: run.dispatchedBy ?? null,
                runId: run._id,
                state: run.status,
                task: run.task.split("\n", 1)[0]!.slice(0, 160),
            };
        }),
        stopping: group.some((run) => run.status === "cancelled" && isWorkerLoopLive(run)),
    };
};

/** Workers shown under one lead, most recently dispatched first. */
const WORKER_LIST_MAX = 20;

/** The workers of one of the caller's threads: name, whether archived, whether working. */
export const listWorkers = authQuery
    .input({ leadThreadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.array(vWorkerView))
    .query(async ({ args, ctx }) => {
        // A locked lead shows nothing of its workers (their titles are its content) until it is unlocked.
        if ((await threadGateOutcome(ctx, { level: "read", threadId: args.leadThreadId, unlockProof: args.unlockProof, userId: ctx.user.userId })) !== "ok") {
            return [];
        }

        const runs: RunDoc[] = [];

        for (const status of SUB_AGENT_RUN_STATUSES) {
            runs.push(
                ...(await ctx.db
                    .query("subAgentRuns")
                    .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", args.leadThreadId).eq("status", status))
                    // Newest first: the oldest runs of a long-lived lead are not the ones whose state the list shows.
                    .order("desc")
                    .take(SUB_AGENT_LIFETIME_SCAN)),
            );
        }

        // Each worker's runs, newest first: its state and delivery status read from all of them, as `getWorker` does.
        const byWorker = new Map<string, RunDoc[]>();
        const newestFirst = runs.toSorted((a, b) => b.createdAt - a.createdAt);

        for (const run of newestFirst) {
            if (run.mode !== "worker" || run.userId !== ctx.user.userId || run.childThreadId === undefined) {
                continue;
            }

            byWorker.set(run.childThreadId, [...(byWorker.get(run.childThreadId) ?? []), run]);
        }

        const newest = [...byWorker.values()].toSorted((a, b) => b[0]!.createdAt - a[0]!.createdAt).slice(0, WORKER_LIST_MAX);
        const views: Infer<typeof vWorkerView>[] = [];

        for (const group of newest) {
            const run = group[0]!;
            const thread = await ctx.db.get("threads", run.childThreadId as Id<"threads">);

            if (!thread || thread.deleted || thread.userId !== ctx.user.userId) {
                continue;
            }

            const working = workerCurrentRun(group);

            views.push({
                activeRunId: working?._id ?? null,
                archived: thread.status === "archived",
                followUp: workerFollowUp(run.runner),
                ...(await progressFields(ctx, group, working, isThreadLocked(thread))),
                lastRunAt: run.createdAt,
                lastRunStatus: run.status,
                leadThreadId: run.parentThreadId,
                name: workerName(thread, run),
                postFailed: workerPostFailure(group),
                state: workerState(working),
                workerId: run.childThreadId!,
            });
        }

        return views;
    });

/** One worker's thread, for the composer in it: its lead, whether it is archived, whether a run is live. Null for any other thread. */
export const getWorker = authQuery
    .input({ workerId: v.id("threads") })
    .output(v.union(vWorkerView, v.null()))
    .query(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.workerId);
        const origin = thread ? await workerOrigin(ctx, args.workerId) : null;

        if (!thread || thread.deleted || thread.userId !== ctx.user.userId || !origin || origin.userId !== ctx.user.userId) {
            return null;
        }

        const recent = await latestWorkerRuns(ctx, args.workerId);
        const latest = recent[0]!;
        const working = workerCurrentRun(recent);

        return {
            activeRunId: working?._id ?? null,
            archived: thread.status === "archived",
            followUp: workerFollowUp(origin.runner),
            ...(await progressFields(ctx, recent, working, isThreadLocked(thread))),
            lastRunAt: latest.createdAt,
            lastRunStatus: latest.status,
            leadThreadId: origin.parentThreadId,
            name: workerName(thread, origin),
            postFailed: workerPostFailure(recent),
            state: workerState(working),
            workerId: args.workerId,
        };
    });

const vActiveWorkerRun = v.object({
    createdAt: v.number(),
    leadThreadId: v.string(),
    name: v.string(),
    runId: v.id("subAgentRuns"),
    startedAt: v.union(v.number(), v.null()),
    status: v.union(v.literal("queued"), v.literal("running")),
    workerId: v.string(),
});

/** Live worker runs read per status; the fan-out cap keeps real ones to a handful. */
const ACTIVE_WORKER_RUNS_MAX = 50;

/** The caller's live worker runs, for a rail that shows what is working right now. */
export const listActiveWorkerRuns = authQuery
    .input({})
    .output(v.array(vActiveWorkerRun))
    .query(async ({ ctx }) => {
        const views: Infer<typeof vActiveWorkerRun>[] = [];

        for (const status of ["running", "queued"] as const) {
            const runs = await ctx.db
                .query("subAgentRuns")
                .withIndex("by_user_and_status", (q) => q.eq("userId", ctx.user.userId).eq("status", status))
                .order("desc")
                .take(ACTIVE_WORKER_RUNS_MAX);

            for (const run of runs) {
                if (run.mode !== "worker" || run.childThreadId === undefined) {
                    continue;
                }

                const thread = await ctx.db.get("threads", run.childThreadId as Id<"threads">);

                views.push({
                    createdAt: run.createdAt,
                    leadThreadId: run.parentThreadId,
                    name: thread && !thread.deleted ? workerName(thread, run) : cutText(run.task.split("\n", 1)[0]!, WORKER_NAME_MAX),
                    runId: run._id,
                    startedAt: run.startedAt ?? null,
                    status,
                    workerId: run.childThreadId,
                });
            }
        }

        return views;
    });

const vThreadRunView = v.object({
    // Null until the run's child thread is created (a queued run has none yet).
    childThreadId: v.union(v.string(), v.null()),
    createdAt: v.number(),
    depth: v.number(),
    name: v.string(),
    parentThreadId: v.string(),
    runId: v.id("subAgentRuns"),
    state: vSubAgentRunStatus,
});

/**
 * Rows read per status for the thread itself, where a worker's runs share the index with the one-shot runs and are
 * dropped after the read, and for a child, which rarely has workers. Then how many runs each level shows and how many
 * children are read for the second level.
 */
const THREAD_RUNS_PER_STATUS = 40;
const THREAD_RUNS_NESTED_PER_STATUS = 10;
const THREAD_RUNS_FIRST_LEVEL_MAX = 20;
const THREAD_RUNS_NESTED_PARENTS_MAX = 8;
const THREAD_RUNS_NESTED_MAX = 10;

const LIVE_RUN_STATUSES: ReadonlySet<string> = new Set(["awaiting", "queued", "running"]);

/**
 * The one-shot sub-agent runs a thread started, and the runs those children started in turn (depth 2 is the cap), for the
 * panel in the thread. Workers are left out: their own list shows them. A locked thread shows nothing, and a locked
 * child's own runs are not read.
 */
export const listThreadSubAgentRuns = authQuery
    .input({ threadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.array(vThreadRunView))
    .query(async ({ args, ctx }) => {
        if ((await threadGateOutcome(ctx, { level: "read", threadId: args.threadId, unlockProof: args.unlockProof, userId: ctx.user.userId })) !== "ok") {
            return [];
        }

        // A chat in the trash shows nothing, as its own read does: the gate lets its owner through.
        const lead = await ctx.db.get("threads", args.threadId);

        if (!lead || lead.deleted) {
            return [];
        }

        // A run still going or waiting comes first, so the cut never drops the one the owner may have to answer.
        const readRuns = async (parentThreadId: string, perStatus: number, max: number): Promise<RunDoc[]> => {
            const found = await Promise.all(
                SUB_AGENT_RUN_STATUSES.map(
                    async (status) =>
                        await ctx.db
                            .query("subAgentRuns")
                            .withIndex("by_parentThreadId_and_status", (q) => q.eq("parentThreadId", parentThreadId).eq("status", status))
                            .order("desc")
                            .take(perStatus),
                ),
            );

            return found
                .flat()
                .filter((run) => run.mode !== "worker" && run.userId === ctx.user.userId)
                .toSorted((a, b) => Number(LIVE_RUN_STATUSES.has(b.status)) - Number(LIVE_RUN_STATUSES.has(a.status)) || b.createdAt - a.createdAt)
                .slice(0, max);
        };

        const threadOf = async (run: RunDoc): Promise<Doc<"threads"> | null> => {
            if (run.childThreadId === undefined) {
                return null;
            }

            const thread = await ctx.db.get("threads", run.childThreadId as Id<"threads">);

            return thread && !thread.deleted && thread.userId === ctx.user.userId ? thread : null;
        };

        const withThread = async (runs: RunDoc[]): Promise<{ run: RunDoc; thread: Doc<"threads"> | null }[]> =>
            await Promise.all(
                runs.map(async (run) => {
                    return { run, thread: await threadOf(run) };
                }),
            );

        const entries = await withThread(await readRuns(args.threadId, THREAD_RUNS_PER_STATUS, THREAD_RUNS_FIRST_LEVEL_MAX));
        // The runs the children started: a locked or missing child is not read, and only the first few children (live runs first) are.
        const openChildren = entries
            .flatMap(({ thread }) => (thread !== null && !isThreadLocked(thread) ? [thread] : []))
            .slice(0, THREAD_RUNS_NESTED_PARENTS_MAX);
        const nested = await Promise.all(
            openChildren.map(async (child) => await withThread(await readRuns(child._id, THREAD_RUNS_NESTED_PER_STATUS, THREAD_RUNS_NESTED_MAX))),
        );

        // The first line with text in it: a task that opens with a blank line would otherwise come out nameless, which the panel reads as a gone chat.
        const headline = (run: RunDoc): string => cutText(run.task.trim().split("\n", 1)[0]!.trim(), WORKER_NAME_MAX);

        const nameOf = (run: RunDoc, thread: Doc<"threads"> | null): string => {
            if (thread === null) {
                // A run that never had a child yet is named by its task; one whose child is gone shows no name, as that task is the gone chat's content.
                return run.childThreadId === undefined ? headline(run) : "";
            }

            // A title saved blank names nothing a link or a Stop button could be read by, so the task's first line stands in.
            return !isThreadLocked(thread) && !thread.title?.trim() ? headline(run) : workerName(thread, run);
        };

        // A run still going whose child is gone stays listed, nameless and without a link, so it can still be stopped; a finished one is left out.
        return [...entries, ...nested.flat()]
            .filter(({ run, thread }) => run.childThreadId === undefined || thread !== null || LIVE_RUN_STATUSES.has(run.status))
            .map(({ run, thread }) => {
                return {
                    childThreadId: thread === null ? null : thread._id,
                    createdAt: run.createdAt,
                    depth: run.depth,
                    name: nameOf(run, thread),
                    parentThreadId: run.parentThreadId,
                    runId: run._id,
                    state: run.status,
                };
            });
    });

export { isWorkerThread } from "./worker-thread";
