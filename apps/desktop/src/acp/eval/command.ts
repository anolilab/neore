/**
 * What `pnpm --filter @neore/desktop eval:acp` does, read from environment variables (`scripts/eval-acp.mjs` runs it).
 * The default is the dry run: the fake agent, no cost, no network. A live run spends money, so it takes nothing for granted:
 * it needs the agents file, a run budget and a cost budget, all named by the person who starts it.
 *
 * | variable | meaning |
 * | --- | --- |
 * | `EVAL_ACP_MODE` | `dry` (default) or `live` |
 * | `EVAL_ACP_RUNS` | runs per task per arm, default 5 (rule 6) |
 * | `EVAL_ACP_TASKS` | comma list of task ids, set names (`s3a`, `shared`, ...) or tags; default every task |
 * | `EVAL_ACP_OUT` | folder for the file; default `evals/coding/baselines` (live) or the temp folder (dry) |
 * | `EVAL_ACP_SEED` | base seed, default 1 |
 * | `EVAL_ACP_AGENTS` | live: the JSON file of agents (`live.ts`) |
 * | `EVAL_ACP_MAX_RUNS`, `EVAL_ACP_MAX_COST_USD` | live: the budgets, required; dry: `MAX_RUNS` defaults to 5000 |
 * | `EVAL_ACP_RUN_MAX_COST_USD` | live: the most one run may cost, in dollars; a run past it is cancelled, marked `costCapped` and judged by its check (read from the exact cost when the route names a `cachePrice`) |
 * | `EVAL_ACP_COMPARE` | `baselineId,featureId`: also run rule 6 between two arms (a dry run compares its own two) |
 * | `EVAL_ACP_PROMPT_TIMEOUT_MS` | how long one prompt may run, default 10 minutes |
 * | `EVAL_ACP_AGENT_KIND` | dry: `first-party` runs Neore's own agent (`neore-host agent`) through the core's spawn plan against a scripted model, instead of the fake agent |
 * | `EVAL_ACP_ARM` | dry first-party run (see `EVAL_ACP_AGENT_KIND`): an arm (`s2`, `s3a`, `s4a` or `s4b`, `arms.ts`) to run beside the agent without it, and compared with it by rule 6 (`s3a`: by its own success statistic). The tasks tagged `s3a` run the 60-call long session against a small window. A live run names arms in its agents file |
 * | `EVAL_ACP_POLYGLOT` | a fetched copy of the polyglot benchmark (`evals/coding/polyglot/`): its exercises, converted at run time, replace the first-party tasks; `EVAL_ACP_TASKS` still narrows them |
 * | `EVAL_ACP_POLYGLOT_LANGUAGES`, `_LIMIT`, `_SEED` | with `EVAL_ACP_POLYGLOT`: a comma list of `go,python,rust`; a stratified slice of that many exercises (20 is the smoke test); which ones the slice draws, default 1 |
 * | `EVAL_ACP_REAL_TRACK` | the harder tracks of plan 050, a comma list of `a` (pinned pull requests), `b` (long sessions) and `c` (first-party fixtures): their tasks replace the first-party set; `EVAL_ACP_TASKS` still narrows them |
 * | `EVAL_ACP_REAL` | with track `a` or `b`: the folder `evals/coding/real/build.mjs` wrote (their repositories are fetched and built there, never committed) |
 * | `EVAL_ACP_SCRIPTED_COMMAND` | dry first-party run: the one shell command the scripted model runs instead of its harmless one (`head-to-head/host-tools.sh` probes the tools of the agent's own sandboxed shell with it) |
 * | `EVAL_ACP_WINDOW` | live: the context window in tokens that the first-party agent is told of (`NEORE_AGENT_CONTEXT`); the third-party agents get the same window from the launcher's `--window` |
 * | `EVAL_ACP_TAG_RUNS` | live: `1` gives each first-party run its own tag at the metering proxy (the route's address plus `__` and the working copy's name) |
 * | `EVAL_ACP_PROXY_LOG` | live: the metering proxy's log file: a run that reaches the prompt limit reports no cost, and its cost is read from this file (a run with no line in it is a cost gap and stops the eval) |
 * | `EVAL_CHECK_IMAGE` | the Docker image the checks of tracks `a` and `b` run their build and tests in, with no network (`head-to-head/Dockerfile.check`) |
 * | `EVAL_ACP_HOST_BUNDLE` | the folder with `neore-host` and its `manifest.json` (default `NEORE_HOST_BUNDLE`, then `apps/desktop/host-bundle`) |
 * | `EVAL_ACP_NETWORK` | the first-party agent's shell network tier: `off` (default), `dependencies` or `on` |
 * | `EVAL_ACP_ALLOW_UNCONFINED` | `1`: where this machine has no shell sandbox, run the first-party agent's commands unconfined anyway ("Require sandbox" off). The file records it |
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { agentSupported } from "../agent-platform";
import type { ArmName } from "./arms";
import { ARM_NAMES, describeArm, isArmName } from "./arms";
import type { BaselineFile } from "./baseline";
import { buildBaseline, defaultOutputFolder, writeBaseline } from "./baseline";
import { armIdOf, dryArmPair, dryArms, dryFirstPartyArm } from "./dry-run";
import type { CoreLoader, FirstPartySettings } from "./first-party";
import { hostBundleFrom, isNetworkTier, NETWORK_TIERS } from "./first-party";
import { armOf, parseLiveAgents } from "./live";
import type { PolyglotLoaded } from "./polyglot";
import { loadPolyglot, passCounts } from "./polyglot";
import { recoverFromProxyLog } from "./proxy-log";
import type { RealLoaded, RealTrack } from "./real";
import { isRealTrack, loadReal, REAL_TRACKS } from "./real";
import type { AgentFacts, EvalArm, EvalConfig, RunBudget, RunRecord } from "./runner";
import { EvalStopError, plannedRuns, runEval } from "./runner";
import type { BenchmarkInfo, EvalTask } from "./tasks";
import { loadTasks, validateTasks } from "./tasks";
import type { ToolProbe } from "./workspace";
import { toolProblems } from "./workspace";

export interface CommandResult {
    file: BaselineFile;
    path: string | undefined;
}

const numberOf = (env: NodeJS.ProcessEnv, name: string): number | undefined => {
    const raw = env[name];

    if (raw === undefined || raw === "") {
        return undefined;
    }

    const value = Number(raw);

    if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`${name} must be a positive number`);
    }

    return value;
};

/** Task ids, set names and tags: a task is in when it matches any entry. */
export const selectTasks = (tasks: ReadonlyArray<EvalTask>, selection: string | undefined): EvalTask[] => {
    if (selection === undefined || selection.trim() === "") {
        return [...tasks];
    }

    const wanted = selection
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
    const chosen = tasks.filter((task) => wanted.some((entry) => task.id === entry || task.tags.includes(entry)));
    const unknown = wanted.filter((entry) => tasks.every((task) => !(task.id === entry || task.tags.includes(entry))));

    if (unknown.length > 0) {
        throw new Error(`no task, set or tag named ${unknown.join(", ")}`);
    }

    return chosen;
};

/** What a mode decides: its arms, its budget, whether a missing cost stops it, and whether an invalid baseline fails it. */
interface ModeSettings {
    /** The arm the run compares with the agent as it is, when it was asked to. */
    arm?: ArmName;
    arms: EvalArm[];
    budget: RunBudget;
    comparison: { baseline: string; feature: string } | undefined;
    refuseInvalid: boolean;
    requireCost: boolean;
}

/** What the person chose for Neore's own agent: where its host bundle is, its network tier, and whether it may run unconfined where there is no sandbox. */
const firstPartySettings = (env: NodeJS.ProcessEnv, loadCore: CoreLoader | undefined, platform: NodeJS.Platform): FirstPartySettings => {
    const network = env.EVAL_ACP_NETWORK ?? "off";

    if (!isNetworkTier(network)) {
        throw new Error(`EVAL_ACP_NETWORK is ${NETWORK_TIERS.join(", ")}`);
    }

    const hostBundle = hostBundleFrom(env);

    const windowTokens = numberOf(env, "EVAL_ACP_WINDOW");

    return {
        allowUnconfined: env.EVAL_ACP_ALLOW_UNCONFINED === "1",
        ...(hostBundle !== undefined && { hostBundle }),
        ...(loadCore !== undefined && { loadCore }),
        network,
        platform,
        ...(env.EVAL_ACP_TAG_RUNS === "1" && { tagRuns: true }),
        ...(windowTokens !== undefined && { windowTokens }),
    };
};

/** The arm a dry run was asked to compare, when it was asked for one: an arm is a feature of Neore's own agent, so it needs the first-party dry run. */
const armChosen = (chosen: string | undefined, kind: string | undefined): ArmName | undefined => {
    if (chosen === undefined || chosen === "") {
        return undefined;
    }

    if (kind !== "first-party") {
        throw new Error("EVAL_ACP_ARM goes with the first-party dry run (EVAL_ACP_AGENT_KIND): an arm is a feature of Neore's own agent");
    }

    if (!isArmName(chosen)) {
        throw new Error(`EVAL_ACP_ARM is ${ARM_NAMES.join(", ")}`);
    }

    return chosen;
};

/** A dry run has defaults for everything; a live one spends money, so it takes nothing for granted: its agents and both budgets are named. */
const resolveMode = (env: NodeJS.ProcessEnv, loadCore: CoreLoader | undefined, platform: NodeJS.Platform): ModeSettings => {
    const mode = env.EVAL_ACP_MODE ?? "dry";
    const maxRuns = numberOf(env, "EVAL_ACP_MAX_RUNS");
    const maxCostUsd = numberOf(env, "EVAL_ACP_MAX_COST_USD");

    if (mode === "dry") {
        const kind = env.EVAL_ACP_AGENT_KIND;
        const arm = armChosen(env.EVAL_ACP_ARM, kind);

        if (arm !== undefined) {
            // The agent as it is and with the arm on: two real agents, one scripted model each, compared by rule 6 on the arm's set.
            return {
                arm,
                arms: dryArmPair(arm, firstPartySettings(env, loadCore, platform)),
                budget: { maxCostUsd, maxRuns: maxRuns ?? 5000 },
                comparison: { baseline: "first-party", feature: armIdOf(arm) },
                refuseInvalid: false,
                requireCost: true,
            };
        }

        if (kind === "first-party") {
            // The real agent and the real start path; only the model is scripted. It requires a cost as a live run does, so the stop on a missing cost is exercised.
            return {
                arms: [dryFirstPartyArm(firstPartySettings(env, loadCore, platform))],
                budget: { maxCostUsd, maxRuns: maxRuns ?? 5000 },
                comparison: undefined,
                refuseInvalid: false,
                requireCost: true,
            };
        }

        if (kind !== undefined && kind !== "") {
            throw new Error('EVAL_ACP_AGENT_KIND is "first-party" (or left out for the fake agent)');
        }

        return {
            arms: dryArms(),
            budget: { maxCostUsd, maxRuns: maxRuns ?? 5000 },
            comparison: { baseline: "baseline", feature: "feature" },
            refuseInvalid: false,
            requireCost: false,
        };
    }

    if (mode !== "live") {
        throw new Error("EVAL_ACP_MODE is dry or live");
    }

    if (env.EVAL_ACP_ARM !== undefined && env.EVAL_ACP_ARM !== "") {
        throw new Error('EVAL_ACP_ARM is for the first-party dry run: a live run names its arms in the agents file ("arms": ["s4a"] on a first-party entry)');
    }

    if (maxRuns === undefined || maxCostUsd === undefined || env.EVAL_ACP_AGENTS === undefined) {
        throw new Error("a live run needs EVAL_ACP_AGENTS, EVAL_ACP_MAX_RUNS and EVAL_ACP_MAX_COST_USD: it spends money, so the budgets are yours to name");
    }

    const own = firstPartySettings(env, loadCore, platform);
    const arms = parseLiveAgents(readFileSync(env.EVAL_ACP_AGENTS, "utf8")).map((agent) => armOf(agent, own, env));

    return { arms, budget: { maxCostUsd, maxRuns }, comparison: undefined, refuseInvalid: true, requireCost: true };
};

/** The two arms rule 6 compares, when the person names them. */
const comparisonNamed = (env: NodeJS.ProcessEnv, arms: ReadonlyArray<EvalArm>): ModeSettings["comparison"] => {
    if (env.EVAL_ACP_COMPARE === undefined) {
        return undefined;
    }

    const [baseline, feature] = env.EVAL_ACP_COMPARE.split(",").map((entry) => entry.trim());

    if (arms.every((arm) => arm.id !== baseline) || arms.every((arm) => arm.id !== feature)) {
        throw new Error("EVAL_ACP_COMPARE names two arms of this run: baseline,feature");
    }

    return { baseline, feature };
};

/** A smallest detectable value for a summary line: a number of percent or points, or that the set detects nothing up to the limit searched. */
const detectableText = (value: number | null, limit: string, unit: string): string => (value === null ? `none up to ${limit}` : `${(value * 100).toFixed(0)}${unit}`);

const summaryLines = (file: BaselineFile): string[] =>
    file.sets.map((set) => {
        const shown = (metric: (typeof set)["turns"]): string => `noise ${metric.runNoise.toFixed(3)}, smallest detectable ${detectableText(metric.smallestDetectableReduction, "60%", "%")}`;
        const gain = set.successGain;
        const gainText = gain === undefined ? "" : `; success difference: smallest detectable ${detectableText(gain.smallestDetectableGain, "100 points", " points")}`;

        return `${set.agent} ${set.set} (${String(set.tasks)} tasks): turns ${shown(set.turns)}; tokens ${shown(set.tokens)}${gainText}`;
    });

/** What a test may replace: the core the first-party arm loads, where its lines go, the platform it believes it is on, and the tool probe. */
export interface EvalCommandOptions {
    loadCore?: CoreLoader;
    log?: (line: string) => void;
    platform?: NodeJS.Platform;
    probe?: ToolProbe;
}

export const evalCommand = async (env: NodeJS.ProcessEnv, options: EvalCommandOptions = {}): Promise<CommandResult> => {
    const { loadCore, log = () => {}, platform = process.platform, probe } = options;
    const mode = env.EVAL_ACP_MODE ?? "dry";
    const settings = resolveMode(env, loadCore, platform);

    // The desktop starts only Neore's own agent on Windows (`agentSupported`): a command from the agents file, and the fake agent, would fail to start on every run.
    if (settings.arms.some((arm) => !agentSupported({ firstParty: arm.kind === "first-party" }, platform))) {
        throw new Error(
            "the eval's agent runs are not supported on Windows yet for third-party agents and the fake agent: only Neore's own agent starts there, so use the first-party dry run (EVAL_ACP_AGENT_KIND) or a first-party entry of the agents file. The checks run on Windows (`eval:acp:verify`)",
        );
    }

    const comparison = comparisonNamed(env, settings.arms) ?? settings.comparison;
    const polyglot = polyglotFrom(env, log);
    const real = await realFrom(env, log, polyglot !== undefined);

    try {
        // The plan's counts are the first-party set's; the tasks of an outside benchmark, or of the harder tracks, are as many as the person selected.
        const all = polyglot?.tasks ?? real?.tasks ?? loadTasks();
        const problems = polyglot === undefined && real === undefined ? validateTasks(all) : [];

        if (problems.length > 0) {
            throw new Error(`the task set is not as the plan requires: ${problems.join("; ")}`);
        }

        const tasks = selectTasks(all, env.EVAL_ACP_TASKS);

        if (tasks.length === 0) {
            throw new Error("no task is selected");
        }

        const missing = toolProblems(tasks, probe);

        // Before any run is paid for: a check that cannot run would otherwise be recorded as the agent failing.
        if (missing.length > 0) {
            throw new Error(`cannot start, the checks of the selected tasks need tools this machine lacks: ${missing.join("; ")}`);
        }

        const runs = numberOf(env, "EVAL_ACP_RUNS") ?? 5;
        const config = {
            arms: settings.arms,
            budget: settings.budget,
            onRecord: (record: RunRecord, done: number, total: number) => {
                log(
                    `${String(done)}/${String(total)} ${record.arm} ${record.taskId} #${String(record.run)}: ${record.success ? "ok" : "failed"}, ${String(record.turns)} turns${record.costUsd === undefined ? "" : `, $${record.costUsd.toFixed(4)}`}`,
                );
            },
            promptTimeoutMs: numberOf(env, "EVAL_ACP_PROMPT_TIMEOUT_MS"),
            ...(env.EVAL_ACP_PROXY_LOG !== undefined && env.EVAL_ACP_PROXY_LOG !== "" && { recoverCost: recoverFromProxyLog(env.EVAL_ACP_PROXY_LOG) }),
            requireCost: settings.requireCost,
            runMaxCostUsd: numberOf(env, "EVAL_ACP_RUN_MAX_COST_USD"),
            runs,
            seed: numberOf(env, "EVAL_ACP_SEED") ?? 1,
            tasks,
            transcriptsDir: env.EVAL_ACP_TRANSCRIPTS === "" ? undefined : env.EVAL_ACP_TRANSCRIPTS,
        };

        const closeArms = async (): Promise<void> => {
            await Promise.all(settings.arms.map(async (arm) => arm.close?.()));
        };

        try {
            return await runPrepared(settings, config, { comparison, env, log, mode, runs, tasks });
        } finally {
            await closeArms();
        }
    } finally {
        polyglot?.dispose();
    }
};

/**
 * The tasks of the polyglot benchmark, when `EVAL_ACP_POLYGLOT` names a fetched copy of it (`evals/coding/polyglot/fetch.mjs`): converted at run time into a
 * folder of the system's temp folder, selected by `EVAL_ACP_POLYGLOT_LANGUAGES` (comma list of go, python, rust), `EVAL_ACP_POLYGLOT_LIMIT` (a stratified slice of
 * that many exercises) and `EVAL_ACP_POLYGLOT_SEED`; the usual `EVAL_ACP_TASKS` then narrows it further. Undefined when it is not asked for.
 */
const polyglotFrom = (env: NodeJS.ProcessEnv, log: (line: string) => void): PolyglotLoaded | undefined => {
    const folder = env.EVAL_ACP_POLYGLOT;

    if (folder === undefined || folder === "") {
        return undefined;
    }

    const languages = env.EVAL_ACP_POLYGLOT_LANGUAGES?.split(",")
        .map((name) => name.trim())
        .filter(Boolean);
    const loaded = loadPolyglot(folder, { ...(languages !== undefined && { languages }), limit: numberOf(env, "EVAL_ACP_POLYGLOT_LIMIT"), seed: numberOf(env, "EVAL_ACP_POLYGLOT_SEED") });
    const counts = Object.entries(loaded.convertible)
        .map(([language, count]) => `${language} ${String(count)}`)
        .join(", ");

    log(`polyglot: ${String(loaded.tasks.length)} exercises selected of ${String(Object.values(loaded.convertible).reduce((sum, count) => sum + count, 0))} that can be converted (${counts})`);

    for (const skip of loaded.skipped) {
        log(`polyglot: left out ${skip.id}: ${skip.reason}`);
    }

    return loaded;
};

/**
 * The tasks of the harder tracks, when `EVAL_ACP_REAL_TRACK` names them (a comma list of `a`, `b`, `c`): Track C is in the repository, Tracks A and B come from the folder
 * `EVAL_ACP_REAL` names (what `evals/coding/real/build.mjs` wrote). `EVAL_ACP_TASKS` then narrows them. Undefined when the tracks are not asked for.
 */
const realFrom = async (env: NodeJS.ProcessEnv, log: (line: string) => void, polyglot: boolean): Promise<RealLoaded | undefined> => {
    const chosen = env.EVAL_ACP_REAL_TRACK;

    if (chosen === undefined || chosen === "") {
        return undefined;
    }

    if (polyglot) {
        throw new Error("EVAL_ACP_REAL_TRACK and EVAL_ACP_POLYGLOT each replace the task set: name one");
    }

    const tracks = chosen.split(",").map((entry) => entry.trim());
    const unknown = tracks.filter((track) => !isRealTrack(track));

    if (unknown.length > 0) {
        throw new Error(`EVAL_ACP_REAL_TRACK is a comma list of ${REAL_TRACKS.join(", ")}, not ${unknown.join(", ")}`);
    }

    const loaded = await loadReal(tracks as RealTrack[], env.EVAL_ACP_REAL);

    log(`harder tracks ${tracks.join(", ")}: ${String(loaded.tasks.length)} tasks`);

    return loaded;
};

interface Prepared {
    comparison: ModeSettings["comparison"];
    env: NodeJS.ProcessEnv;
    log: (line: string) => void;
    mode: string;
    runs: number;
    tasks: EvalTask[];
}

/** An outside benchmark's own pass rate, per agent and language, on the runs that could be judged: what that benchmark itself would report. */
const passLines = (records: ReadonlyArray<RunRecord>, tasks: ReadonlyArray<EvalTask>, benchmark: BenchmarkInfo | undefined): string[] =>
    benchmark === undefined
        ? []
        : passCounts(records, tasks).map((entry) => `${benchmark.name} ${entry.arm} ${entry.language}: ${String(entry.passed)}/${String(entry.runs)} runs pass (${benchmark.pass.split(":", 1)[0] ?? ""})`);

/** One line per agent about how it starts, loud where it is not confined. */
const factLines = (facts: ReadonlyArray<AgentFacts>): string[] =>
    facts.flatMap((agent) => {
        if (agent.firstParty === undefined) {
            return [];
        }

        const { modelRoute, shell } = agent.firstParty;
        const unconfined = shell.confinement === "unconfined";
        const line = `${agent.id}: the first-party agent, model ${modelRoute}, shell ${shell.confinement}, network ${shell.networkTier}${shell.networkEnforced ? "" : " (not enforced)"}`;

        return unconfined ? [line, `WARNING ${agent.id}: no shell sandbox here (${shell.sandboxUnavailable ?? ""}): its commands run UNCONFINED on this machine, and the network tier is not enforced`] : [line];
    });

const runPrepared = async (settings: ModeSettings, config: EvalConfig, prepared: Prepared): Promise<CommandResult> => {
    const { comparison, env, log, mode, runs, tasks } = prepared;
    // Before any run is paid for: an agent that cannot start as asked (no host bundle, no sandbox) says so now.
    const described = await Promise.all(settings.arms.map(async (arm) => arm.prepare?.() ?? arm.describe?.()));
    const agents = described.filter((facts): facts is AgentFacts => facts !== undefined);

    for (const line of factLines(agents)) {
        log(line);
    }

    if (settings.arm !== undefined) {
        log(describeArm(settings.arm));
    }

    log(`${mode} run: ${String(plannedRuns(config))} runs (${String(tasks.length)} tasks x ${String(settings.arms.length)} arms x ${String(runs)} runs)`);

    const benchmark = tasks.find((task) => task.benchmark !== undefined)?.benchmark;

    const finish = (records: ReadonlyArray<RunRecord>, stoppedBecause?: string): CommandResult => {
        const file = buildBaseline({
            agents,
            ...(benchmark !== undefined && { benchmark }),
            comparison,
            complete: stoppedBecause === undefined,
            mode: mode === "live" ? "live" : "dry",
            records,
            runsPerTask: runs,
            stoppedBecause,
            tasks,
        });
        // An outside benchmark's file goes in a folder of its own: it is not a baseline of the first-party set.
        const out = env.EVAL_ACP_OUT ?? (benchmark === undefined ? undefined : path.join(defaultOutputFolder(file.mode), benchmark.name));
        const written = records.length === 0 ? undefined : writeBaseline(file, out);

        return { file, path: written };
    };

    try {
        const result = finish(await runEval(config));

        log(`wrote ${result.path ?? "nothing"}`);

        for (const line of [...summaryLines(result.file), ...passLines(result.file.records, tasks, benchmark), ...result.file.notes.map((note) => `WARNING ${note}`), ...result.file.problems.map((problem) => `note: ${problem}`)]) {
            log(line);
        }

        // A live baseline that is not one (a missing cost, a variance nobody measured, a partial set) is paid for, so it is kept, and refused.
        if (settings.refuseInvalid && result.file.problems.length > 0) {
            throw new Error(`the baseline in ${result.path ?? "nowhere"} is not a valid baseline: ${result.file.problems.join("; ")}`);
        }

        return result;
    } catch (error) {
        if (error instanceof EvalStopError) {
            const { path: partial } = finish(error.records, `${error.reason}: ${error.message}`);

            throw new Error(`STOPPED (${error.reason}): ${error.message}${partial === undefined ? "" : `. The runs so far are in ${partial}`}`, { cause: error });
        }

        throw error;
    }
};
