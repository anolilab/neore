/**
 * Sub-agents — the pure rules: caps, tool allowlists, the child's prompt, the
 * model it runs on and the message its result becomes. No I/O, so every rule
 * is unit-tested directly (`logic.test.ts`).
 */
import type { FollowUpControl } from "@neore/ai/capabilities";
import { CLOUD_HEADLESS_CAPABILITIES, followUpControl } from "@neore/ai/capabilities";
import type { StopCondition, ToolSet } from "ai";

import { HOST_TEXT_MARK } from "../acp/lib/reply";
import { RUN_STALE_MS, RUN_WATCH_MS } from "../chat/lib/interrupted-run";
import { CHECK_LIMITS_TOOL_NAME } from "../chat/lib/limits-output";

/**
 * How deep delegation may nest. A user's own thread is depth 0; its sub-agent
 * runs at 1, and that sub-agent's own sub-agent at 2 — the last level allowed.
 */
export const SUB_AGENT_MAX_DEPTH = 2;

/** Every status a run can have, for a read that walks `by_parentThreadId_and_status`. */
export const SUB_AGENT_RUN_STATUSES = ["queued", "running", "awaiting", "succeeded", "failed", "cancelled"] as const;

/** Whether a run at `depth` may still delegate — below the cap. */
export const canNest = (depth: number): boolean => depth < SUB_AGENT_MAX_DEPTH;

/** The delegate tool's name (`chat/tools/delegate-to-sub-agent.ts`), kept here so this module stays import-free. */
export const SUB_AGENT_TOOL_NAME = "delegateToSubAgent";

/** The lead's wait for its sub-agents (`chat/tools/wait-for-sub-agents.ts`). */
export const WAIT_FOR_SUB_AGENTS_TOOL_NAME = "waitForSubAgents";
/** Run ids one wait takes: the fan-out cap, and a few ended ones beside it. */
export const WAIT_FOR_SUB_AGENTS_MAX_RUNS = 10;
export const WAIT_FOR_SUB_AGENTS_MIN_SECONDS = 10;
export const WAIT_FOR_SUB_AGENTS_DEFAULT_SECONDS = 2 * 60;
export const WAIT_FOR_SUB_AGENTS_MAX_SECONDS = 3 * 60;
/** All waits of one run end this long after it built its tools: a wait holds a queue invocation others need. */
export const WAIT_FOR_SUB_AGENTS_BUDGET_MS = 4 * 60_000;
/** Replies waiting at once, all users together: a quarter of the jobs queue's consumers (`wait-slots.ts`). */
export const WAIT_FOR_SUB_AGENTS_MAX_WAITING = 5;
export const WAIT_FOR_SUB_AGENTS_POLL_MS = 2000;

/** The tool a lead uses to message a worker it started; the delegation consent covers it. */
export const MESSAGE_WORKER_TOOL_NAME = "messageWorker";

/** Sub-agents one thread may have queued or running at once. */
export const SUB_AGENT_MAX_CONCURRENT = 3;

/**
 * Sub-agents one sub-agent RUN may start over its whole life, finished ones
 * included. A run is headless and carries the delegate tool's inherited
 * approval, so the concurrency cap alone let it start them back to back for
 * all of its steps — one "Approve" draining the hourly and daily budgets. A
 * user's own thread is not capped this way; each of its turns asks anew.
 */
export const SUB_AGENT_MAX_PER_RUN = 5;

/**
 * What a cloud run gets that a coding agent on the person's computer asked for: a worker, or the runs of a task it set up. They read the public web and
 * nothing of the person's (who the person is stays out of their prompts too: `leadOnComputer`, `tasks.fromComputer`): such an agent reads files anyone may have written, and it has none of their cloud chat's tools itself. A list only narrows, so a
 * tool the person set to Off or Ask stays out of a run nobody is at.
 */
export const PUBLIC_LOOKUP_TOOLS = ["academicSearch", "codeSearch", "dateTime", "retrieve", "webSearch"] as const;

export const SUB_AGENT_TASK_MAX = 8000;

export const SUB_AGENT_SKILL_SLUG_MAX = 100;

/** Tool names an allowlist may carry. */
export const SUB_AGENT_MAX_TOOLS = 30;

/** Characters of a worker's name, which is its thread title. */
export const WORKER_NAME_MAX = 80;

/** Characters of the id a client sends to dedupe one dispatch. */
export const WORKER_CLIENT_ID_MAX = 128;

/** Characters of the child's answer kept on the row and posted back. */
export const SUB_AGENT_RESULT_MAX = 12_000;

/**
 * When a run that never reported is failed by its reaper: longer than any
 * 25-step Deep Work run (the task reaper uses the same bound), plus the time a
 * queued job may wait for a consumer.
 */
export const SUB_AGENT_STALE_MS = 75 * 60_000;

/**
 * How late a reaper is scheduled past the deadline it owns, so it never finds its own deadline a millisecond in the
 * future and does nothing (`oneShotReapDue`).
 */
export const SUB_AGENT_REAP_SLACK_MS = 1000;

/** What a one-shot run ends with when its approval request was never answered. */
export const SUB_AGENT_APPROVAL_EXPIRED_MESSAGE = "The sub-agent's request (an approval or a question) was not answered in time.";

/** The newest rows of a continuation handed to its run's end (`completeResumedRun`), searched for its answer. */
export const COMPLETION_MESSAGE_IDS_MAX = 50;

/**
 * Whether a one-shot run's reaper may end it now. A run that waited on an approval carries its own deadline
 * (`reapAt`), and an earlier reaper (the admission's, or one from before a resume) finds it not yet due. Without one,
 * the reaper scheduled at admission ends it, as it always did. A run released from its lead's pause (`releasedAt`) is due a
 * full window after the release, so the admission's reaper leaves it alone.
 */
export const oneShotReapDue = (run: { reapAt?: number; releasedAt?: number }, now: number): boolean => {
    if (run.reapAt !== undefined) {
        return now >= run.reapAt;
    }

    return run.releasedAt === undefined || now >= run.releasedAt + SUB_AGENT_STALE_MS;
};

/**
 * How long a running worker may go without a new message in its thread before the thread shows
 * "No progress" with a Stop control. It must stay below {@link SUB_AGENT_STALE_MS}. Provisional: set
 * from the longest quiet gaps a real run shows, which are not measured yet.
 */
export const SUB_WORKER_QUIET_MS = 20 * 60_000;

/**
 * While the parent thread is still streaming, the result post waits — a row
 * inserted mid-run would land between the parent's own steps. It re-checks
 * with a growing delay and posts regardless once the waits add up past the
 * longest a stream may live (30 minutes, then the timeout cron ends it).
 */
export const SUB_AGENT_POST_MAX_ATTEMPTS = 40;

/** Delay before re-check `attempt` (0-based): 2s doubling, capped at one minute. */
export const postRetryDelayMs = (attempt: number): number => Math.min(2000 * 2 ** attempt, 60_000);

/**
 * Re-checks of a parent thread that cannot take the post (deleted, not the run's owner's, locked)
 * before the run is given up on as `postFailed`. With {@link postRetryDelayMs} that is a few minutes,
 * long enough to ride out a lock the user lifts straight away.
 */
export const SUB_AGENT_POST_FAILURE_MAX_ATTEMPTS = 8;

/** The name the posted-back result carries in the parent thread. */
export const SUB_AGENT_NAME = "Sub-agent";

const TOOL_NAME_RE = /^[\w.:-]{1,128}$/;

export type SubAgentStatus = "awaiting" | "cancelled" | "failed" | "queued" | "running" | "succeeded";

/**
 * Whether an ended run posts its result to the lead. A worker run the user typed (or created) has no
 * delegating tool call behind it, so the lead never asked for an answer and hears nothing.
 */
export const postsBack = (run: { mode?: "run" | "worker"; toolCallId?: string }): boolean => run.mode !== "worker" || run.toolCallId !== undefined;

const ACTIVE_STATUSES: ReadonlySet<SubAgentStatus> = new Set(["awaiting", "queued", "running"]);

/** A waiting child (`awaiting`) still holds its fan-out slot, and a Stop or the reaper can still end it. */
export const isActiveSubAgentStatus = (status: SubAgentStatus): boolean => ACTIVE_STATUSES.has(status);

/**
 * Why a new sub-agent may not start under a parent at `parentDepth` that
 * already has `activeChildren` queued or running (and, for a parent that is
 * itself a sub-agent, `totalChildren` started ever), or `undefined` when it may.
 */
export const subAgentCapProblem = (input: { activeChildren: number; parentDepth: number; totalChildren?: number }): string | undefined => {
    if (input.parentDepth + 1 > SUB_AGENT_MAX_DEPTH) {
        return `Sub-agents can nest at most ${String(SUB_AGENT_MAX_DEPTH)} levels deep. Do this part of the work yourself.`;
    }

    if (input.parentDepth > 0 && (input.totalChildren ?? 0) >= SUB_AGENT_MAX_PER_RUN) {
        return `A sub-agent can start at most ${String(SUB_AGENT_MAX_PER_RUN)} sub-agents of its own. Do the rest of the work yourself.`;
    }

    if (input.activeChildren >= SUB_AGENT_MAX_CONCURRENT) {
        return `At most ${String(SUB_AGENT_MAX_CONCURRENT)} sub-agents can run at once in a conversation. Wait for one to finish.`;
    }

    return undefined;
};

/** How many more sub-agents {@link subAgentCapProblem} lets start one after the other from here, none of them ending. */
export const subAgentRoom = (input: { activeChildren: number; parentDepth: number; totalChildren?: number }): number => {
    let room = 0;

    while (subAgentCapProblem({ ...input, activeChildren: input.activeChildren + room, totalChildren: (input.totalChildren ?? 0) + room }) === undefined) {
        room += 1;
    }

    return room;
};

/**
 * The allowlist as stored: trimmed, de-duplicated, valid names only.
 * `undefined` (no list) means the child gets its normal tool set; an empty
 * result from a non-empty list means the child runs with no tools at all.
 */
export const normalizeToolAllowlist = (tools: ReadonlyArray<string> | undefined): { error: string } | { tools: string[] | undefined } => {
    if (tools === undefined) {
        return { tools: undefined };
    }

    const names = [...new Set(tools.map((name) => name.trim()).filter(Boolean))];

    if (names.length > SUB_AGENT_MAX_TOOLS) {
        return { error: `A sub-agent's tool list can name at most ${String(SUB_AGENT_MAX_TOOLS)} tools` };
    }

    const invalid = names.find((name) => !TOOL_NAME_RE.test(name));

    if (invalid !== undefined) {
        return { error: `Invalid tool name: ${invalid.slice(0, 64)}` };
    }

    return { tools: names };
};

/**
 * What a worker is allowed to call: the requested names that the lead could call itself, or the
 * lead's set (at most {@link SUB_AGENT_MAX_TOOLS} names) when none are requested. A worker never widens its lead, so a requested name the
 * lead lacks is refused rather than dropped. `leadTools` is the lead run's effective tool names, after
 * the user's permissions; `undefined` means no lead run vouches for the request (a person creating the
 * worker), and the request stands.
 */
export const intersectWithLeadTools = (
    requested: ReadonlyArray<string> | undefined,
    leadTools: ReadonlyArray<string> | undefined,
): { error: string } | { tools: string[] | undefined } => {
    if (leadTools === undefined) {
        return { tools: requested === undefined ? undefined : [...requested] };
    }

    if (requested === undefined) {
        // Capped like a requested list, so a lead with many tools yields a worker with the first few.
        return { tools: leadTools.slice(0, SUB_AGENT_MAX_TOOLS) };
    }

    const available = new Set(leadTools);
    const missing = requested.find((name) => !available.has(name));

    return missing === undefined
        ? { tools: [...requested] }
        : { error: `A worker cannot use ${missing.slice(0, 64)}: this conversation does not have that tool.` };
};

/** Named by a list that lets a run delegate, it keeps the read of what a delegation may still spend. */
const DELEGATE_TOOL_NAMES: ReadonlyArray<string> = [SUB_AGENT_TOOL_NAME, MESSAGE_WORKER_TOOL_NAME];

/**
 * Narrows a built tool set to an allowlist. It only ever removes: a name the
 * set does not contain (off, unavailable, `ask` in a headless run) stays absent.
 * A list that names a delegate tool keeps `checkLimits` too, which reads the person's own limits and spends nothing.
 */
export const applyToolAllowlist = (tools: ToolSet, allowlist: ReadonlyArray<string> | undefined): ToolSet => {
    if (allowlist === undefined) {
        return tools;
    }

    const allowed = new Set(allowlist);

    if (DELEGATE_TOOL_NAMES.some((name) => allowed.has(name))) {
        allowed.add(CHECK_LIMITS_TOOL_NAME);
    }

    return Object.fromEntries(Object.entries(tools).filter(([name]) => allowed.has(name)));
};

export const SUB_AGENT_SYSTEM = `You are a sub-agent: another assistant delegated one task to you and is not watching while you work.
Complete the task on your own, using your tools where they help. You cannot ask anyone questions — make reasonable assumptions and state them.
Finish with a self-contained answer: the result first, then the key details, sources and any assumptions. It is posted back to the conversation that delegated the task.`;

/**
 * The system text of a one-shot run that has the `askUser` tool (`runHeadlessAgent`'s `systemWhenAsking`, chosen after the
 * allowlist: a child without the tool keeps {@link SUB_AGENT_SYSTEM}, which says it cannot ask). The owner is not watching, so
 * the run waits on the answer: asking is for a task that cannot go on without one.
 */
export const SUB_AGENT_SYSTEM_CAN_ASK = `You are a sub-agent: another assistant delegated one task to you and is not watching while you work.
Complete the task on your own, using your tools where they help. Make reasonable assumptions and state them. Only when you cannot go on without an answer that you cannot find or sensibly assume, ask the person with the askUser tool: your run then waits, possibly for a long time, and continues with their answer or without one if they dismiss the question. Ask once, with everything you need, and never ask for a password or a secret.
Finish with a self-contained answer: the result first, then the key details, sources and any assumptions. It is posted back to the conversation that delegated the task.`;

/** The system text of a worker run: the same headless loop, but the thread is the worker's and it is messaged again. */
export const WORKER_SYSTEM = `You are a worker: a long-lived agent that the user, or another assistant, messages again and again in this thread.
Messages arrive one at a time, and the thread holds everything said so far, so use it. You cannot ask anyone questions mid-run — make reasonable assumptions and state them.
Finish each message with a self-contained answer: the result first, then the key details, sources and any assumptions.`;

export const buildSubAgentPrompt = (task: string): string => `Task delegated to you:\n\n${task}`;

/**
 * The model the child runs on: the invoked skill's preferred model when it has
 * one and it is allowed, else the parent's model when allowed, else the default.
 * `isAllowed` is the task rule (`tasks/logic.ts:isTaskModelAllowed`).
 */
export const resolveSubAgentModel = (input: {
    defaultModel: string;
    isAllowed: (modelId: string) => boolean;
    parentModel?: string;
    preferredModel?: string;
}): string => {
    for (const candidate of [input.preferredModel, input.parentModel]) {
        if (candidate && input.isAllowed(candidate)) {
            return candidate;
        }
    }

    return input.defaultModel;
};

export const truncateResult = (text: string): string => (text.length > SUB_AGENT_RESULT_MAX ? `${text.slice(0, SUB_AGENT_RESULT_MAX - 1)}…` : text);

/**
 * The stop condition that ends a sub-agent's loop once `isStopRequested` says
 * so. The agent client evaluates a condition twice per step (once to decide
 * whether to open a pending message, once inside the AI SDK), so the answer is
 * read once per step count and reused — the two must agree, or a cancel landing
 * between them leaves a pending message behind.
 */
export const stopWhenRequested = (isStopRequested: () => Promise<boolean>): StopCondition<any, any> => {
    let answered: { steps: number; stop: boolean } | undefined;

    return async ({ steps }) => {
        if (answered?.steps !== steps.length) {
            answered = { steps: steps.length, stop: await isStopRequested() };
        }

        return answered.stop;
    };
};

/**
 * Whether a run's loop may still write into the worker's thread: it is running, or it was stopped
 * while running and has not exited yet (`loopExitedAt` is set when `completeRun` or the reaper sees it
 * gone). A run cancelled while queued never started a loop.
 */
export const isWorkerLoopLive = (run: { loopExitedAt?: number; startedAt?: number; status: SubAgentStatus }): boolean =>
    run.status === "running" || (run.status === "cancelled" && run.startedAt !== undefined && run.loopExitedAt === undefined);

/**
 * The run that starts next on a worker, from its runs newest first: the oldest queued one, or none
 * while a loop is live. A worker runs one message at a time, in the order they were sent
 * (`latestWorkerRuns` sorts by `createdAt`, which admission makes strictly increasing per worker).
 */
export const nextQueuedWorkerRun = <T extends { loopExitedAt?: number; startedAt?: number; status: SubAgentStatus }>(
    newestFirst: ReadonlyArray<T>,
): T | undefined => (newestFirst.some((run) => isWorkerLoopLive(run)) ? undefined : newestFirst.findLast((run) => run.status === "queued"));

/**
 * What the reaper does when it fires on a worker run. The clock is activity, not admission: a run
 * that is still writing is left alone and checked again when its quiet window would end, a run quiet
 * for the whole window is failed, and a queued one is never reaped, since its clock has not started
 * (a stop, or the queue reaching it, ends it). A run stopped while running is judged the same way:
 * its loop is gone only once it has been quiet for the window. A host run waiting on a person is checked again later and never failed for it.
 * `lastActivityAt` is the newest message in the worker's thread; `startedAt` floors it.
 */
export const workerReapDecision = (input: {
    lastActivityAt: number | undefined;
    now: number;
    run: { loopExitedAt?: number; startedAt?: number; status: SubAgentStatus };
    /** A host run whose agent waits on a person's answer: the person holds it up, so its clock does not run. */
    waitingOnPerson?: boolean;
}): { kind: "fail" } | { delayMs: number; kind: "later" } | { kind: "skip" } => {
    const { run } = input;

    if (!isWorkerLoopLive(run) || run.startedAt === undefined) {
        return { kind: "skip" };
    }

    if (input.waitingOnPerson) {
        return { delayMs: SUB_AGENT_STALE_MS, kind: "later" };
    }

    const quietFor = input.now - Math.max(run.startedAt, input.lastActivityAt ?? 0);

    return quietFor >= SUB_AGENT_STALE_MS ? { kind: "fail" } : { delayMs: SUB_AGENT_STALE_MS - quietFor, kind: "later" };
};

/** The error a worker run quiet for the whole window ends with; it reaches the lead as a failed run. */
export const WORKER_STALE_MESSAGE = `The worker made no progress for ${String(SUB_AGENT_STALE_MS / 60_000)} minutes and was stopped.`;

type LoopState = { loopExitedAt?: number; mode?: "run" | "worker"; startedAt?: number; status: SubAgentStatus };

/**
 * Whether a run's cloud loop may still be going: it is running, or, for a worker, it was stopped while running and has
 * not exited ({@link isWorkerLoopLive}). A one-shot run's loop after a stop is nobody's concern: no line waits on it.
 */
export const isLoopLive = (run: LoopState): boolean => run.status === "running" || (run.mode === "worker" && isWorkerLoopLive(run));

/**
 * What the beat watch (`functions.ts:watchRunBeat`) does with a cloud run's loop. The loop beats once a
 * minute while it lives (`execute.ts`); one that has not beaten for {@link RUN_STALE_MS} died with its
 * worker (a deploy, a crash, an evicted isolate), and a redelivery of its job is refused by the claim, so nothing
 * else would end it before {@link SUB_AGENT_STALE_MS}. A loop that is not live (ended, or a queued run) is left alone.
 */
export const beatWatchDecision = (input: {
    /** The newest row in the run's thread: a loop that still saves steps is alive, even if its beats do not land. */
    lastActivityAt?: number;
    now: number;
    run: LoopState & { beatAt?: number };
}): { kind: "dead" } | { delayMs: number; kind: "later" } | { kind: "skip" } => {
    const { run } = input;

    if (!isLoopLive(run) || run.startedAt === undefined) {
        return { kind: "skip" };
    }

    const silentFor = input.now - Math.max(run.startedAt, run.beatAt ?? 0, input.lastActivityAt ?? 0);

    return silentFor >= RUN_STALE_MS ? { kind: "dead" } : { delayMs: Math.max(RUN_STALE_MS - silentFor, RUN_WATCH_MS), kind: "later" };
};

/** The error a run whose loop died ends with; it reaches the lead as a failed run, with a link to the steps it saved. */
export const INTERRUPTED_RUN_MESSAGE =
    "The sub-agent was interrupted: the server running it stopped (a deploy or a crash) before it finished. The steps it completed are saved in its thread. Send the task again to retry.";

/** The run a worker is on, from its runs newest first: the one going, else the next in line. A Stop in its thread means this one. */
export const workerCurrentRun = <T extends { status: SubAgentStatus }>(newestFirst: ReadonlyArray<T>): T | undefined =>
    newestFirst.find((run) => run.status === "running" || run.status === "awaiting") ?? newestFirst.findLast((run) => run.status === "queued");

/**
 * Why the lead never got the worker's latest result, from its runs newest first: the newest run the
 * lead asked for decides, so a failure shows only while that run gave up posting. Null when it posted,
 * is still on its way, or the lead asked for none.
 */
export const workerPostFailure = (
    newestFirst: ReadonlyArray<{ mode?: "run" | "worker"; postFailed?: string; resultPostedAt?: number; toolCallId?: string }>,
): string | null => newestFirst.find((run) => postsBack(run))?.postFailed ?? null;

/** Who may send a dispatch: the lead agent, the user typing in a worker's thread, or what drove an unattended lead run. */
export const DISPATCH_SOURCES = ["lead", "user", "trigger", "messenger", "outside_agent"] as const;

export type DispatchSource = (typeof DISPATCH_SOURCES)[number];

/**
 * What a lead run was started by, as its tools see it: the user's own chat turn (`lead`), or an unattended
 * cause. A dispatch the lead sends carries it as `dispatchedBy`; `user` is only a person typing in a
 * worker's thread, never a lead run.
 */
export type DispatchOrigin = Exclude<DispatchSource, "user">;

/** A policy that is not set: the lead and the user. Unattended sources are opted into, never defaulted. */
export const DEFAULT_ALLOWED_SOURCES: ReadonlyArray<DispatchSource> = ["lead", "user"];

/** What a run's nested dispatches carry: the source that reached it, except that a person typing is the worker's own agent acting. */
export const originOfRun = (dispatchedBy: DispatchSource | undefined): DispatchOrigin =>
    dispatchedBy === undefined || dispatchedBy === "user" ? "lead" : dispatchedBy;

const SOURCE_LABELS: Record<DispatchSource, string> = {
    lead: "the lead agent",
    messenger: "a messenger reply",
    outside_agent: "an outside agent",
    trigger: "an unattended run",
    user: "you",
};

export const dispatchSourceLabel = (source: DispatchSource): string => SOURCE_LABELS[source];

/** The unattended runs that can start a sub-agent chain, each named on the chain's runs (`subAgentRuns.chainSource`). */
const CHAIN_SOURCE_KINDS = ["eval", "task", "trigger"] as const;

export type ChainSourceKind = (typeof CHAIN_SOURCE_KINDS)[number];

/** A chain's source as stored: the kind and the id of the task, trigger or eval run (`task:<taskId>`). */
export const chainSourceKey = (kind: ChainSourceKind, id: string): string => `${kind}:${id}`;

/** The id of the task whose chain this is (`task:<id>`), or `undefined` for a chain no task started. */
export const taskIdOfChainSource = (key: string | undefined): string | undefined => (chainSourceKind(key) === "task" ? key?.slice("task:".length) : undefined);

const chainSourceKind = (key: string | undefined): ChainSourceKind | undefined => {
    const kind = key?.slice(0, key.indexOf(":"));

    return CHAIN_SOURCE_KINDS.find((known) => known === kind);
};

/**
 * Whether a one-shot child of this chain may pause for its owner's approval. An eval measures one headless answer, so its
 * chain keeps the headless rule: an `ask` tool is refused, nothing waits.
 */
export const chainPausesForApproval = (key: string | undefined): boolean => chainSourceKind(key) !== "eval";

/**
 * Whether a one-shot child may ask its owner a QUESTION (`askUser`): only in a chain the owner's own chat turn started, at any
 * depth. A chain a task, a trigger or an eval started (`chainSource`), or one a messenger reply or an outside agent dispatched
 * (`origin` is not the lead), has nobody reading it, and a question waits for up to a week and holds its task's later rounds
 * (`chainWaitProblem`). Those children still pause on a tool the owner set to `ask`, as before. Read from the claim at the
 * start of a run and from the snapshot at a resume, so an answer never widens what the child had.
 */
export const chainMayAskQuestions = (chainSource: string | undefined, origin: DispatchOrigin | undefined): boolean =>
    chainSource === undefined && (origin ?? "lead") === "lead";

const CHAIN_SOURCE_LABELS: Record<ChainSourceKind, string> = { eval: "an eval", task: "a task", trigger: "a trigger" };

/** Who started the chain a waiting child belongs to, for its owner: its task or trigger, else what dispatched it. */
export const chainStarterLabel = (run: { chainSource?: string; dispatchedBy?: DispatchSource }): string | undefined => {
    const kind = chainSourceKind(run.chainSource);

    if (kind !== undefined) {
        return CHAIN_SOURCE_LABELS[kind];
    }

    const origin = originOfRun(run.dispatchedBy);

    return origin === "lead" ? undefined : dispatchSourceLabel(origin);
};

/**
 * Why a chain source that already has a child waiting for approval may not start another, or `undefined` when it may.
 * A task or trigger starts a fresh thread every run, so the per-thread cap never fills: one waiting child per source.
 */
export const chainWaitProblem = (key: string | undefined, waiting: boolean): string | undefined => {
    const kind = chainSourceKind(key);

    if (kind === undefined || kind === "eval" || !waiting) {
        return undefined;
    }

    return `A sub-agent this ${kind} started earlier is still waiting for the owner's approval, so this ${kind} starts no other until that one is answered or expires. Do this part of the work yourself.`;
};

/**
 * Why a child of this chain may not wait for approval, or `undefined` when it may: another child of the same task or trigger
 * already waits. Admission ({@link chainWaitProblem}) cannot see children that were all running when they were admitted, so
 * the pause checks again (`markRunAwaiting`); the child's request is refused and its run ends with this as its result.
 */
export const chainPauseProblem = (key: string | undefined, waiting: boolean): string | undefined => {
    const kind = chainSourceKind(key);

    if (kind === undefined || kind === "eval" || !waiting) {
        return undefined;
    }

    return `Another sub-agent this ${kind} started is already waiting for the owner, so this sub-agent's request to use a tool was refused and it stopped. Its ${kind} waits for one answer at a time.`;
};

/**
 * Why a dispatch from `source` may not reach a lead whose policy is `policy`, or `undefined` when it may.
 * `outside_agent` is for cloud workers only: a host worker never takes it, whatever the policy lists.
 */
export const dispatchSourceProblem = (input: {
    policy?: { allowedSources: ReadonlyArray<DispatchSource> };
    runner?: { kind: "headless" | "host" };
    source: DispatchSource;
}): string | undefined => {
    if (input.source === "outside_agent" && input.runner?.kind === "host") {
        return "A host worker takes no dispatch from an outside agent.";
    }

    const allowed = input.policy?.allowedSources ?? DEFAULT_ALLOWED_SOURCES;

    return allowed.includes(input.source) ? undefined : `This conversation does not accept worker messages from ${dispatchSourceLabel(input.source)}.`;
};

/** The most dispatches a lead's policy may allow per hour: the premium tier's rate limit (the free tier's own is lower and still applies). */
export const WORKER_POLICY_MAX_PER_HOUR = 60;

/** Whether the result of a run reached the lead: `none` when the lead never asked for one (or the run has not ended). */
export type RunDelivery = "failed" | "none" | "pending" | "posted";

/**
 * Where a run's result stands with the lead. `posted` is the receipt (`resultPostedAt`, written with the
 * message) or a wait that returned it to the lead (`resultTakenAt`); `failed` is a post that gave up; `pending` is an ended run still waiting for the lead's stream
 * or a lock to lift. A run the lead did not ask for owes nothing.
 */
export const runDelivery = (run: {
    mode?: "run" | "worker";
    postFailed?: string;
    resultPostedAt?: number;
    resultTakenAt?: number;
    status: SubAgentStatus;
    toolCallId?: string;
}): RunDelivery => {
    if (isActiveSubAgentStatus(run.status) || !postsBack(run)) {
        return "none";
    }

    if (run.resultPostedAt !== undefined || run.resultTakenAt !== undefined) {
        return "posted";
    }

    return run.postFailed === undefined ? "pending" : "failed";
};

/**
 * How a message sent to a busy worker is handled, read from what its runner can do. Cloud headless
 * workers have no stream to steer into, so theirs wait their turn; a host runner reports its own
 * capabilities (host workers come later) and reads as `none` until it does.
 */
export const workerFollowUp = (runner: { kind: "headless" | "host" } | undefined): FollowUpControl =>
    runner === undefined || runner.kind === "headless" ? followUpControl(CLOUD_HEADLESS_CAPABILITIES) : "none";

/**
 * How many children a parent has started over its life, for the depth > 1 cap. A worker counts once
 * however often it was messaged; a one-shot run, or one with no thread yet, counts itself.
 */
export const distinctChildCount = (runs: ReadonlyArray<{ _id: string; childThreadId?: string }>): number =>
    new Set(runs.map((run) => run.childThreadId ?? run._id)).size;

/** The follow-up message posted to the parent thread when a run ends. */
export const buildResultMessage = (input: {
    childThreadId?: string;
    /** Who sent the dispatch; named in the message so the lead reads where it came from. */
    dispatchedBy?: DispatchSource;
    error?: string;
    /** A run on a coding agent of the user's computer: it is never charged, and a stop cancels its turn there. */
    hostRun?: boolean;
    result?: string;
    /** Whether the run had been claimed — a cancelled one that had not ran nothing. */
    started?: boolean;
    status: "cancelled" | "failed" | "succeeded";
    task: string;
}): string => {
    const taskLine = input.task.split("\n", 1)[0]?.trim().slice(0, 160) ?? "";
    const heading = {
        cancelled: `**Sub-agent stopped:** ${taskLine}`,
        failed: `**Sub-agent failed:** ${taskLine}`,
        succeeded: `**Sub-agent finished:** ${taskLine}`,
    }[input.status];
    let body: string;

    if (input.status === "succeeded") {
        body = input.result?.trim() || "(The sub-agent returned no text.)";
    } else if (input.status === "cancelled" && !input.started) {
        body = "This sub-agent was stopped before it started, so nothing ran.";
    } else if (input.status === "cancelled") {
        body = input.hostRun
            ? "This sub-agent was stopped before it finished. Its turn on the computer was cancelled; runs on a computer are not charged. Its work so far is in its thread."
            : "This sub-agent was stopped before it finished. The step it was working on when it was stopped still ran to its end and was billed; no further steps ran. Its work so far is in its thread.";
    } else {
        body = [input.error ?? "The sub-agent stopped without a result.", input.result?.trim()].filter(Boolean).join("\n\n");
    }

    const link = input.childThreadId ? `\n\n[Open the sub-agent's thread](/chat/${input.childThreadId})` : "";
    const sentBy = input.dispatchedBy ? `\n\nSent by: ${dispatchSourceLabel(input.dispatchedBy)}` : "";

    return `${heading}\n\n${body}${link}${sentBy}`;
};

/**
 * The content of the message a run's result is posted as. A run on a computer is the agent's own text, untrusted, so it
 * carries the same mark as the reply in the worker's thread (`acp/lib/reply.ts`) and the lead's view loads none of its
 * Markdown images.
 */
export const resultContent = (text: string, hostRun: boolean) => (hostRun ? [{ providerMetadata: HOST_TEXT_MARK, text, type: "text" as const }] : text);

/** Queued runs of a deleted worker thread cancelled per call; past them a continuation goes on. */
export const DELETED_QUEUE_CANCEL_MAX = 200;
