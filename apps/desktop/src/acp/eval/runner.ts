/**
 * Runs eval tasks through the host's own ACP client (`AgentSession`, the same code that drives a hosted agent), so every arm,
 * a third-party agent or the fake one, is measured the same way.
 *
 * What a run records, and what each number means (ACP gives a third-party agent no model-call counter):
 * - `turns` is the proxy for model calls: the tool calls the agent made plus one answering call per prompt.
 * - `tokens` is the sum of the context size (`usage_update.used`) over the agent's usage updates: about the input tokens it
 *   read across its calls, when it sends one update per call. `peakContextTokens` is the largest single value.
 * - `costUsd` is the session's last reported cumulative cost, in dollars; an agent that reports none leaves it unreported.
 *   An unreported cost is never a zero: a live run STOPs on it unless `requireCost` is off. `costApproximate` is set when the agent said, in a usage
 *   update's `_meta` (`neore/costApproximate`), that it priced cached tokens at the input rate: the baseline file notes it.
 *
 * A run budget stops the eval (an {@link EvalStopError} that carries the runs so far); it never cuts a run short silently.
 */
import { appendFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import type { SessionObserver } from "../host-events";
import { isWithin } from "../path-inside";
import type { PermissionGate, PermissionOutcome, PermissionRequest } from "../permission";
import { answerableTo, describePermission } from "../permission";
import type { AgentProcess, Spawner } from "../process";
import { spawnAgent } from "../process";
import { AgentSession, turnFailureCode } from "../session";
import type { SpawnPlan } from "../types";
import type { RunSample } from "./stats";
import type { EvalTask } from "./tasks";
import { CHECK_OUTPUT_KEPT, prepareWorkdir, removeQuietly, runCheck } from "./workspace";

export interface AgentSpawn {
    /** Called once the run is over, whatever its outcome (removes what the plan made). */
    dispose: () => void;
    plan: SpawnPlan;
}

export interface SpawnContext {
    run: number;
    /** Differs per task, arm and run; the dry run's fake agent draws its noise from it. */
    seed: number;
    task: EvalTask;
    /** The working copy; the plan's `cwd`. */
    workdir: string;
}

/** What starts the agent: the scripted fake one, a command from the agents file (a third-party agent), or Neore's own agent through the core's start path. */
export type ArmKind = "command" | "fake" | "first-party";

/** What a baseline file says about one agent: how it was started and, for the first-party agent, under what shell policy and model route. Never a key. */
export interface AgentFacts {
    /** Neore's own agent only. */
    firstParty?: {
        /** The arms switched on for this run (`arms.ts`); empty is the agent as it is. */
        arms?: string[];
        /** The host (and port) of the model's address when the route names one; never its path or a login. */
        endpointHost: string | null;
        /** `provider:model`. */
        modelRoute: string;
        priceUsdPerMillion: { input: number; output: number };
        shell: {
            /** `unconfined`: this machine has no shell sandbox and the run went on anyway ("Require sandbox" off). */
            confinement: "sandboxed" | "unconfined";
            /** The tier the core was given. False when the run was unconfined: with no sandbox nothing limits the shell's network, whatever the tier says. */
            networkEnforced: boolean;
            networkTier: string;
            requireSandbox: boolean;
            /** Why this machine has no sandbox; null when it has one. */
            sandboxUnavailable: string | null;
        };
    };
    id: string;
    kind: ArmKind;
    label: string;
}

/** Tokens a provider's prompt cache took (`creation`) and served (`read`), summed over a run. */
export interface CacheTokens {
    creation: number;
    read: number;
}

/** What is being compared: a third-party agent, or one configuration of the agent under test. */
export interface EvalArm {
    /**
     * Dollars to take off a cost the agent called approximate (it priced cached tokens at the input rate), given the cache tokens of the run so far:
     * the exact cost is what the agent reported minus this. Absent: no correction is known.
     */
    cacheCorrection?: (cache: CacheTokens) => number;
    /** Runs once the eval is over, whatever its outcome: removes what the arm made for the whole eval. */
    close?: () => Promise<void> | void;
    /** What the baseline file records of this agent; for an arm with a `prepare` it is complete only once that has run. */
    describe?: () => AgentFacts;
    /** The agent's reasoning effort, set through its session option right after the session starts; a run fails if the agent does not offer it. */
    effort?: string;
    id: string;
    kind?: ArmKind;
    label?: string;
    /** Called once before the first run: starts what the arm needs, and throws when the agent cannot start as asked, before anything is paid for. */
    prepare?: () => Promise<AgentFacts>;
    spawn: (context: SpawnContext) => AgentSpawn | Promise<AgentSpawn>;
}

export interface RunRecord {
    approvals: number;
    arm: string;

    /**
     * Only on a run of a task from an outside benchmark (`task.benchmark`): whether the run passes by that benchmark's own definition. For the polyglot benchmark
     * that is the first attempt (its second attempt, the test errors fed back, is not used), so it equals `success`; it is absent when the run could not be judged.
     */
    benchmarkPass?: boolean;

    /** Cache tokens the agent reported over the run (only while it priced them at the input rate: `neore/cacheTokens`). */
    cacheTokens?: CacheTokens;
    /** Why the run could not be judged: its check could not run (a missing toolchain) or this machine failed. The agent's work was not judged. */
    checkError?: string;
    /** True when the agent said it priced cached tokens at the input rate, so the dollar cost is approximate (`neore/costApproximate` in a usage update's `_meta`). */
    costApproximate?: true;
    /** True when the run was cancelled because its cost passed `EvalConfig.runMaxCostUsd`; it is judged by its check as any other. */
    costCapped?: true;
    /** The agent's cost with the arm's cache correction applied (`EvalArm.cacheCorrection`); the budget reads it before `costUsd`. */
    costExactUsd?: number;
    /** The cost is not the agent's own report: a run that timed out reported none, and it was read from the metering proxy's log (`EvalConfig.recoverCost`). */
    costFromProxy?: true;
    /** Dollars, as the agent reported (cumulative for the session); `undefined` when it reported none or not in dollars. */
    costUsd?: number;
    /** The check's tail when it failed, or what went wrong before the check could run. */
    detail?: string;
    /** Set when the run never reached the check (the agent did not start, or died). Counts as a failure. */
    error?: string;
    /** Set when the agent's loop guard (arm `s6`) ended a turn of the run: the run is judged and counted as any other, and this says it was stopped. */
    loopStopped?: true;
    peakContextTokens: number;
    prompts: number;
    refusals: number;
    run: number;
    /** When the run's agent was started, in milliseconds since the epoch (set for a run that went through a session). */
    startedAt?: number;
    success: boolean;
    taskId: string;
    timedOut: boolean;
    tokens: number;
    toolCalls: number;
    /** The proxy for model calls: tool calls plus one answering call per prompt. */
    turns: number;
    wallMs: number;
}

export type StopReason = "agent-errors" | "budget-cost" | "budget-runs" | "internal-error" | "missing-cost";

/** The eval stopped on purpose; `records` is what finished before it, so nothing already paid for is lost. */
export class EvalStopError extends Error {
    public constructor(
        public readonly reason: StopReason,
        message: string,
        public readonly records: RunRecord[],
    ) {
        super(message);
        this.name = "EvalStopError";
    }
}

export interface RunBudget {
    /** Dollars. Checked after every run, so the run that crosses it is the last one. */
    maxCostUsd?: number;
    maxRuns: number;
}

export interface EvalConfig {
    arms: ReadonlyArray<EvalArm>;
    budget: RunBudget;
    /** Infrastructure failures in a row (an agent that does not start) before the eval stops. */
    consecutiveErrorLimit?: number;
    onRecord?: (record: RunRecord, done: number, total: number) => void;
    /** How long one prompt may take before it is cancelled and the run counts as failed. */
    promptTimeoutMs?: number;

    /**
     * The cost of a run that timed out and reported none, read from somewhere else (the metering proxy's log): `from` and `to` are the run's start and end in
     * milliseconds since the epoch. Undefined when there is no line for the run: that is a cost gap and stops the eval, as a missing cost does.
     */
    recoverCost?: (run: { arm: string; from: number; taskId: string; to: number; workdirName: string }) => number | undefined;
    /** How long to wait after a timed-out run's session is closed before reading its cost (`recoverCost`): the proxy counts a request when its answer or its client ends. */
    recoverSettleMs?: number;
    /** How a run's working copy is removed; a test replaces it with one that fails. The default removes it, with a few retries. */
    removeFolder?: (folder: string) => void;
    /** A run whose agent reports no cost stops the eval. On for a live run: S0 records the cost of every run. */
    requireCost: boolean;
    /** Dollars one run may spend: past it the session is cancelled and the run is marked `costCapped`. Read from the exact cost when the arm can correct it. */
    runMaxCostUsd?: number;
    /** Runs per task per arm (the plan's rule 6 says five). */
    runs: number;
    seed?: number;
    spawner?: Spawner;
    startupTimeoutMs?: number;
    tasks: ReadonlyArray<EvalTask>;
    /** A folder that gets one file of the agent's output frames per run. */
    transcriptsDir?: string;
}

/** How many runs the config asks for in all. */
export const plannedRuns = (config: Pick<EvalConfig, "arms" | "runs" | "tasks">): number => config.tasks.length * config.arms.length * config.runs;

export const hashOf = (text: string): number => {
    let hash = 5381;

    for (const char of text) {
        hash = (hash * 33 + (char.codePointAt(0) ?? 0)) % 4_294_967_296;
    }

    return hash;
};

export const seedOf = (base: number, taskId: string, arm: string, run: number): number => hashOf(`${String(base)}|${taskId}|${arm}|${String(run)}`);

/** The paths a permission request names for its tool call, as the agent wrote them: absolute, or relative to the working copy. */
const pathsNamedBy = (params: Record<string, unknown>): string[] => {
    const call = params.toolCall;
    const locations = typeof call === "object" && call !== null ? (call as { locations?: unknown }).locations : undefined;

    if (!Array.isArray(locations)) {
        return [];
    }

    return locations.flatMap((location: unknown) => {
        const value = typeof location === "object" && location !== null ? (location as { path?: unknown }).path : undefined;

        return typeof value === "string" && value !== "" ? [value] : [];
    });
};

/** A path with its symlinks followed as far as it exists: the real path of its nearest existing ancestor, with the rest of the name put back. */
const canonicalOf = (target: string): string => {
    let existing = path.resolve(target);
    const rest: string[] = [];

    while (!existsSync(existing) && path.dirname(existing) !== existing) {
        rest.unshift(path.basename(existing));
        existing = path.dirname(existing);
    }

    // `native` expands a Windows 8.3 short name (`RUNNER~1`), which the JavaScript walk leaves as it is: the agent names the long form.
    return path.join(realpathSync.native(existing), ...rest);
};

/**
 * Who answers the agent's permission requests during a run: it allows once, and it never picks an "always" option. A request that
 * names a path (absolute, or relative to the working copy) that is outside the working copy once its symlinks are followed is
 * refused. A request that names no path, a command for one, is allowed once: this gate is NOT a sandbox, and a live run belongs on
 * a machine where an allowed command may do harm.
 */
export const evalGate = (workdir: string): PermissionGate & { counts: { approvals: number; refusals: number } } => {
    const root = realpathSync.native(workdir);
    const counts = { approvals: 0, refusals: 0 };

    return {
        ask: async (request: PermissionRequest): Promise<PermissionOutcome> => {
            const options = answerableTo(describePermission(request));
            const outside = pathsNamedBy(request.params).some((target) => !isWithin(root, canonicalOf(path.resolve(root, target))));
            const choice = options.find((option) => option.kind === (outside ? "reject_once" : "allow_once"));

            if (choice === undefined) {
                counts.refusals += 1;

                return { outcome: "cancelled" };
            }

            counts[outside ? "refusals" : "approvals"] += 1;

            return { optionId: choice.optionId, outcome: "selected" };
        },
        cancelRequest: () => false,
        cancelSession: () => {},
        counts,
    };
};

interface TurnEnd {
    error?: string;
    reason: string;
}

/** An observer that counts what the run needs and wakes the waiter when a turn (or the session) ends. */
const recorder = () => {
    const tools = new Set<string>();
    const ownTurns = new Set<string>();
    const state = { cache: { creation: 0, read: 0 } as CacheTokens, capped: false, cost: undefined as number | undefined, costApproximate: false, peak: 0, tokens: 0 };
    let waiter: ((end: TurnEnd) => void) | undefined;
    let spendWatcher: (() => void) | undefined;
    const wake = (end: TurnEnd): void => {
        const current = waiter;

        waiter = undefined;
        current?.(end);
    };
    const observer: SessionObserver = {
        ownTurnStarted: (_sessionId, turnId) => {
            ownTurns.add(turnId);
        },
        permissionRequested: () => {},
        permissionResolved: () => {},
        sessionEnded: () => {
            wake({ error: "the agent ended the session", reason: "failed" });
        },
        sessionOpened: () => {},
        sessionState: (_sessionId, patch) => {
            const { usage } = patch;

            if (usage === undefined) {
                return;
            }

            state.tokens += usage.used;
            state.peak = Math.max(state.peak, usage.used);

            if (usage.cost !== undefined && usage.cost.currency === "USD") {
                state.cost = usage.cost.amount;
                spendWatcher?.();
            }
        },
        text: () => {},
        thought: () => {},
        tool: (_sessionId, turnId, tool) => {
            tools.add(`${turnId}:${tool.id}`);
        },
        turnEnded: (_sessionId, turnId, reason, error) => {
            // Only a prompt's end is waited for: a turn the agent began itself says nothing of the prompt that took it over.
            if (!ownTurns.has(turnId)) {
                wake({ ...(error !== undefined && { error }), reason });
            }
        },
        turnStarted: () => {},
    };

    return {
        /** Resolves on the next end of a turn; call it BEFORE sending the prompt. */
        nextEnd: (): Promise<TurnEnd> =>
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
            new Promise((resolve) => {
                waiter = resolve;
            }),
        observer,
        /** Called whenever the cost or the cache tokens of the run change. */
        onSpend: (watcher: () => void): void => {
            spendWatcher = watcher;
        },
        state,
        toolCalls: () => tools.size,
    };
};

type Recorder = ReturnType<typeof recorder>;

/** What the run has cost so far: the agent's figure with the arm's cache correction taken off; `undefined` while the agent has reported none. */
const spentOf = (seen: Recorder, arm: EvalArm): number | undefined => (seen.state.cost === undefined ? undefined : seen.state.cost - (arm.cacheCorrection?.(seen.state.cache) ?? 0));

/** The marker the agent adds to a usage update when it priced cached tokens at the input rate (`device-core/src/agent/acp/turn.rs`). */
const COST_APPROXIMATE = "neore/costApproximate";

/** The longest unfinished line kept while reading frames: a frame larger than this is the session's to refuse, not worth holding here. */
const MAX_WATCHED_LINE = 1_048_576;

/** Whether one line of the agent's output is a usage update that carries the approximate-cost marker. A line that is anything else, or not JSON, is not. */
export const isApproximateCostFrame = (line: string): boolean => {
    if (!line.includes(COST_APPROXIMATE)) {
        return false;
    }

    try {
        const frame = JSON.parse(line) as { method?: unknown; params?: { update?: Record<string, unknown> } };
        const update = frame.params?.update;
        const meta = update?.["_meta"] as Record<string, unknown> | undefined;

        return frame.method === "session/update" && update?.sessionUpdate === "usage_update" && typeof meta?.[COST_APPROXIMATE] === "string";
    } catch {
        return false;
    }
};

/** Reads the agent's output beside the session, line by line, and calls `found` for every usage update that carries the approximate-cost marker. It consumes nothing the session needs. */
export const watchApproximateCost = (agent: Pick<AgentProcess, "stdout">, found: () => void): void => {
    let held = "";

    agent.stdout.on("data", (chunk: Buffer | string) => {
        held += chunk.toString();

        const lines = held.split("\n");

        held = (lines.pop() ?? "").slice(0, MAX_WATCHED_LINE);

        if (lines.some((line) => isApproximateCostFrame(line))) {
            found();
        }
    });
};

const CACHE_TOKENS = "neore/cacheTokens";

/** The cache tokens one line of the agent's output reports, when it is a usage update that carries them (`neore/cacheTokens`); anything else gives `undefined`. */
export const cacheTokensOf = (line: string): CacheTokens | undefined => {
    if (!line.includes(CACHE_TOKENS)) {
        return undefined;
    }

    try {
        const frame = JSON.parse(line) as { method?: unknown; params?: { update?: Record<string, unknown> } };
        const update = frame.params?.update;
        const meta = update?.["_meta"] as Record<string, unknown> | undefined;
        const counts = meta?.[CACHE_TOKENS] as Partial<CacheTokens> | undefined;

        if (frame.method === "session/update" && update?.sessionUpdate === "usage_update" && typeof counts?.read === "number" && typeof counts.creation === "number") {
            return { creation: counts.creation, read: counts.read };
        }
    } catch {
        // Not a frame: it carries no cache tokens.
    }

    return undefined;
};

/** Reads the agent's output beside the session, line by line, and calls `found` with the cache tokens of every usage update that carries them. It consumes nothing the session needs. */
export const watchCacheTokens = (agent: Pick<AgentProcess, "stdout">, found: (cache: CacheTokens) => void): void => {
    let held = "";

    agent.stdout.on("data", (chunk: Buffer | string) => {
        held += chunk.toString();

        const lines = held.split("\n");

        held = (lines.pop() ?? "").slice(0, MAX_WATCHED_LINE);

        for (const line of lines) {
            const cache = cacheTokensOf(line);

            if (cache !== undefined) {
                found(cache);
            }
        }
    });
};

const sleepFor = (ms: number): { cancel: () => void; done: Promise<"timeout"> } => {
    let timer: NodeJS.Timeout | undefined;
    const done = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => {
            resolve("timeout");
        }, ms);
    });

    return {
        cancel: () => {
            clearTimeout(timer);
        },
        done,
    };
};

/** Sends one prompt and waits for its turn to end, or for the time limit. */
const awaitTurn = async (session: AgentSession, seen: Recorder, prompt: string, limitMs: number): Promise<TurnEnd | "timeout"> => {
    const ended = seen.nextEnd();
    const limit = sleepFor(limitMs);

    try {
        session.send(prompt);

        return await Promise.race([ended, limit.done]);
    } finally {
        limit.cancel();
    }
};

interface Played {
    /** The run's cost passed `EvalConfig.runMaxCostUsd`: the session was cancelled and the prompts after it were not sent. */
    costCapped?: true;
    error?: string;
    /** The agent's loop guard (arm `s6`) ended a turn of the run, as its typed reason says. */
    loopStopped?: true;
    prompts: number;
    timedOut: boolean;
}

/** Every prompt of the task, one at a time in ONE session; stops at a timeout or a failed turn. A turn the loop guard ended goes on to the next prompt. */
const playPrompts = async (session: AgentSession, seen: Recorder, task: EvalTask, limitMs: number): Promise<Played> => {
    let prompts = 0;
    let loopStopped = false;
    const done = (): Played => {
        return { prompts, timedOut: false, ...(loopStopped && { loopStopped: true as const }), ...(seen.state.capped && { costCapped: true as const }) };
    };

    for (const prompt of task.prompts) {
        prompts += 1;

        // eslint-disable-next-line no-await-in-loop -- the prompts of a task are one conversation: each waits for the last
        const outcome = await awaitTurn(session, seen, prompt, limitMs);

        // The cost cap cancelled the session: what the agent left is judged by the check, and no further prompt is sent.
        if (seen.state.capped) {
            return done();
        }

        if (outcome === "timeout") {
            session.cancel();

            return { ...done(), timedOut: true };
        }

        if (outcome.reason === "failed") {
            // The loop guard (arm `s6`) ended the turn: the agent worked and was stopped, so the run goes on with its next prompt, as a turn
            // that ran to the cap does, and is judged by its check as any other. It is not a run that could not run.
            if (session.snapshot().turns.at(-1)?.stoppedBy === "loop") {
                loopStopped = true;

                continue;
            }

            return { error: outcome.error ?? "the turn failed", prompts, timedOut: false };
        }
    }

    return done();
};

/** What the run cost and used, read from the observer and the gate once the prompts are over. */
const measured = (seen: Recorder, arm: EvalArm, gate: ReturnType<typeof evalGate>, prompts: number, started: number): Partial<RunRecord> => {
    const toolCalls = seen.toolCalls();
    const exact = arm.cacheCorrection === undefined ? undefined : spentOf(seen, arm);

    return {
        approvals: gate.counts.approvals,
        ...(seen.state.cache.read + seen.state.cache.creation > 0 && { cacheTokens: { ...seen.state.cache } }),
        ...(exact !== undefined && { costExactUsd: exact }),
        ...(seen.state.cost !== undefined && { costUsd: seen.state.cost }),
        ...(seen.state.costApproximate && { costApproximate: true as const }),
        peakContextTokens: seen.state.peak,
        refusals: gate.counts.refusals,
        tokens: seen.state.tokens,
        toolCalls,
        turns: toolCalls + prompts,
        wallMs: Math.round(performance.now() - started),
    };
};

const closeQuietly = async (session: AgentSession | undefined): Promise<void> => {
    try {
        await session?.close();
    } catch {
        // The run is over: a close that fails changes nothing that was measured.
    }
};

/** The line in which a passing check of the harder tracks says how many tests it rests on. */
const PASS_LINE = /^real check: \d+ tests passed[^\n]*$/mu;

/** The task's own check decides success; a check that could not run at all says nothing about the agent. */
const judged = (task: EvalTask, workdir: string): Pick<RunRecord, "checkError" | "detail" | "success"> => {
    const check = runCheck(task, workdir);

    if (check.infrastructure !== undefined) {
        return { checkError: check.infrastructure, detail: check.output.slice(-CHECK_OUTPUT_KEPT), success: false };
    }

    if (check.ok) {
        // A pass of the harder tracks says how many tests it rests on (`real/check.mjs` prints the line); the other checks print none.
        const rests = PASS_LINE.exec(check.output)?.[0];

        return rests === undefined ? { success: true } : { detail: rests, success: true };
    }

    return { detail: check.timedOut ? "the check timed out" : check.output.slice(-CHECK_OUTPUT_KEPT), success: false };
};

/** The agent's side of a run: one session, every prompt in order. It records a failure and never throws. */
const play = async (task: EvalTask, arm: EvalArm, run: number, config: EvalConfig, workdir: string, blank: RunRecord): Promise<RunRecord> => {
    let record = blank;
    let spawned: AgentSpawn | undefined;
    let session: AgentSession | undefined;

    try {
        spawned = await arm.spawn({ run, seed: seedOf(config.seed ?? 1, task.id, arm.id, run), task, workdir });

        const gate = evalGate(workdir);
        const seen = recorder();
        const started = performance.now();
        const startedAt = Date.now();

        const agent = (config.spawner ?? spawnAgent)(spawned.plan, arm.id);

        session = new AgentSession({
            agentKey: arm.id,
            agentLabel: arm.label ?? arm.id,
            appVersion: "eval",
            folder: workdir,
            gate,
            observer: seen.observer,
            onChange: () => {},
            process: agent,
            startupTimeoutMs: config.startupTimeoutMs ?? 60_000,
        });

        await session.start();

        if (arm.effort !== undefined) {
            await session.setOption("effort", arm.effort);
        }

        // The stricter of the run's cap and the task's: a task can ask for a lower cap, never a higher one than the person who started the eval allowed.
        const caps = [task.runMaxCostUsd, config.runMaxCostUsd].filter((cap): cap is number => cap !== undefined);
        const runMaxCostUsd = caps.length === 0 ? undefined : Math.min(...caps);
        const live = session;
        const guardCost = (): void => {
            const spent = spentOf(seen, arm);

            if (runMaxCostUsd !== undefined && spent !== undefined && spent > runMaxCostUsd && !seen.state.capped) {
                seen.state.capped = true;
                live.cancel();
            }
        };

        seen.onSpend(guardCost);
        // After the session reads its own stream (it sets its encoding and listener at start): a second reader of the same frames, for the one marker the session's observer does not carry.
        watchApproximateCost(agent, () => {
            seen.state.costApproximate = true;
        });

        if (config.transcriptsDir !== undefined) {
            // Local only: every frame the agent writes (tool calls and their results), one file per run.
            mkdirSync(config.transcriptsDir, { mode: 0o700, recursive: true });

            const transcript = path.join(config.transcriptsDir, `${arm.id}__${task.id}__${String(run)}.jsonl`);

            agent.stdout.on("data", (chunk: Buffer | string) => {
                appendFileSync(transcript, chunk, { mode: 0o600 });
            });
        }

        watchCacheTokens(agent, (cache) => {
            seen.state.cache.creation += cache.creation;
            seen.state.cache.read += cache.read;
            guardCost();
        });

        const played = await playPrompts(session, seen, task, task.promptTimeoutMs ?? config.promptTimeoutMs ?? 600_000);

        record = { ...record, ...played, ...measured(seen, arm, gate, played.prompts, started) };

        record = { ...record, startedAt };
    } catch (error) {
        record = { ...record, error: error instanceof Error ? error.message : String(error) };
    } finally {
        await closeQuietly(session);
        spawned?.dispose();
    }

    return record;
};

/**
 * One run of one task by one arm: a fresh working copy, the agent's session, then the task's own check. It never throws and always
 * removes the working copy: anything unexpected (a copy that cannot be made, a check that throws) is recorded as `checkError`, this
 * machine's failure, so that no finished run is lost to it.
 */
export const runOnce = async (task: EvalTask, arm: EvalArm, run: number, config: EvalConfig): Promise<RunRecord> => {
    let workdir: string | undefined;
    let record: RunRecord = {
        approvals: 0,
        arm: arm.id,
        peakContextTokens: 0,
        prompts: 0,
        refusals: 0,
        run,
        success: false,
        taskId: task.id,
        timedOut: false,
        tokens: 0,
        toolCalls: 0,
        turns: 0,
        wallMs: 0,
    };

    try {
        workdir = prepareWorkdir(task);
        record = await play(task, arm, run, config, workdir, record);

        // A run that reached the prompt limit is a failed run; its cost is what the proxy metered, and it is never a stop of its own. Read after the agent's session is
        // closed and a moment later, so that the request it was in the middle of has been counted, and by the run's own working copy.
        if (record.timedOut && record.costUsd === undefined && config.recoverCost !== undefined) {
            await sleepFor(config.recoverSettleMs ?? 1500).done;

            const recovered = config.recoverCost({ arm: arm.id, from: record.startedAt ?? Date.now(), taskId: task.id, to: Date.now(), workdirName: path.basename(workdir) });

            if (recovered !== undefined) {
                record = { ...record, costFromProxy: true, costUsd: recovered };
            }
        }

        if (record.error === undefined && !record.timedOut) {
            record = { ...record, ...judged(task, workdir) };
        }

        // A run of an outside benchmark's task says whether it passes by that benchmark's own definition; one that never started or could not be judged says nothing.
        if (task.benchmark !== undefined && ran(record)) {
            record = { ...record, benchmarkPass: record.success };
        }
    } catch (error) {
        record = { ...record, checkError: error instanceof Error ? error.message : String(error) };
    } finally {
        if (workdir !== undefined) {
            // A folder still in use must not replace the record this run is about to return.
            removeQuietly(workdir, config.removeFolder);
        }
    }

    return record;
};

/**
 * A run that says something about the agent's work: it took at least one prompt, and its check could run. One that never started
 * (its process did not come up) or that could not be judged (a missing toolchain) is counted and left out of the statistics.
 */
export const ran = (record: RunRecord): boolean => record.prompts > 0 && record.checkError === undefined;

/** The samples the statistics module reads: the runs that started. A run that never started would read as zero turns and a failure. */
export const toSamples = (records: ReadonlyArray<RunRecord>): RunSample[] =>
    records
        .filter((record) => ran(record))
        .map((record) => {
            return { ...(record.loopStopped === true && { loopStopped: true as const }), success: record.success, taskId: record.taskId, tokens: record.tokens, turns: record.turns };
        });

export interface Progress {
    /** Per arm: the runs in a row that could not run. The arms take turns, so a working arm must not reset a dead one's count. */
    errorsInARow: Record<string, number>;
    spent: number;
}

/**
 * A turn that ended because the conversation outgrew the model's window (`context_too_long`, the code `session.ts` words into the turn's error) is
 * the agent's OWN failure on that task, which is what S3a's arm is for: the run is recorded as failed, and it is never a sign that the agent cannot
 * run. Counted as one, three long sessions in a row would stop a baseline at exactly the failures S0 must see.
 */
export const isContextOverflow = (error: string | undefined): boolean => turnFailureCode(error) === "context_too_long";

/** What a finished run says about whether the eval may go on: errors in a row for its arm, a missing cost, or the cost budget. */
export const stopAfter = (record: RunRecord, before: Progress, config: EvalConfig, records: RunRecord[]): { progress: Progress; stop?: EvalStopError } => {
    const failed = (record.error !== undefined && !isContextOverflow(record.error)) || record.checkError !== undefined;
    const inARow = failed ? (before.errorsInARow[record.arm] ?? 0) + 1 : 0;
    const progress = { errorsInARow: { ...before.errorsInARow, [record.arm]: inARow }, spent: before.spent + (record.costExactUsd ?? record.costUsd ?? 0) };
    const { maxCostUsd } = config.budget;

    if (inARow >= (config.consecutiveErrorLimit ?? 3)) {
        return {
            progress,
            stop: new EvalStopError(
                "agent-errors",
                `${String(inARow)} runs of ${record.arm} in a row could not run (last on ${record.taskId}: ${record.error ?? record.checkError ?? ""})`,
                records,
            ),
        };
    }

    if (config.requireCost && record.error === undefined && record.costUsd === undefined) {
        return {
            progress,
            stop: new EvalStopError("missing-cost", `${record.arm} reported no cost in dollars on ${record.taskId}; S0 records the cost of every run`, records),
        };
    }

    if (maxCostUsd !== undefined && progress.spent > maxCostUsd) {
        return {
            progress,
            stop: new EvalStopError(
                "budget-cost",
                `the cost of the runs so far, $${progress.spent.toFixed(2)}, passed the budget of $${maxCostUsd.toFixed(2)}`,
                records,
            ),
        };
    }

    return { progress };
};

/** Every task, run by every arm `runs` times, task by task and run by run so the arms see the same conditions. */
export const runEval = async (config: EvalConfig): Promise<RunRecord[]> => {
    const total = plannedRuns(config);
    const records: RunRecord[] = [];

    if (total > config.budget.maxRuns) {
        throw new EvalStopError(
            "budget-runs",
            `${String(total)} runs planned (${String(config.tasks.length)} tasks x ${String(config.arms.length)} arms x ${String(config.runs)} runs), over the budget of ${String(config.budget.maxRuns)}`,
            records,
        );
    }

    let progress: Progress = { errorsInARow: {}, spent: 0 };

    const rounds = Array.from({ length: config.runs }, (_, index) => index + 1);
    const plan = config.tasks.flatMap((task) =>
        rounds.flatMap((run) =>
            config.arms.map((arm) => {
                return { arm, run, task };
            }),
        ),
    );

    try {
        for (const { arm, run, task } of plan) {
            // eslint-disable-next-line no-await-in-loop -- one run at a time: a run is a whole agent process, and the budget is judged after each
            const record = await runOnce(task, arm, run, config);

            records.push(record);
            config.onRecord?.(record, records.length, total);

            const verdict = stopAfter(record, progress, config, records);

            if (verdict.stop !== undefined) {
                throw verdict.stop;
            }

            ({ progress } = verdict);
        }
    } catch (error) {
        // Whatever goes wrong carries the runs so far, so that the caller can write them: they were paid for.
        if (error instanceof EvalStopError) {
            throw error;
        }

        throw new EvalStopError("internal-error", error instanceof Error ? error.message : String(error), records);
    }

    return records;
};
