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
 * | `EVAL_ACP_COMPARE` | `baselineId,featureId`: also run rule 6 between two arms (a dry run compares its own two) |
 * | `EVAL_ACP_PROMPT_TIMEOUT_MS` | how long one prompt may run, default 10 minutes |
 */
import { readFileSync } from "node:fs";

import type { BaselineFile } from "./baseline";
import { buildBaseline, writeBaseline } from "./baseline";
import { dryArms } from "./dry-run";
import { liveArm, parseLiveAgents } from "./live";
import type { EvalArm, RunBudget, RunRecord } from "./runner";
import { EvalStopError, plannedRuns, runEval } from "./runner";
import type { EvalTask } from "./tasks";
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
    arms: EvalArm[];
    budget: RunBudget;
    comparison: { baseline: string; feature: string } | undefined;
    refuseInvalid: boolean;
    requireCost: boolean;
}

/** A dry run has defaults for everything; a live one spends money, so it takes nothing for granted: its agents and both budgets are named. */
const resolveMode = (env: NodeJS.ProcessEnv): ModeSettings => {
    const mode = env.EVAL_ACP_MODE ?? "dry";
    const maxRuns = numberOf(env, "EVAL_ACP_MAX_RUNS");
    const maxCostUsd = numberOf(env, "EVAL_ACP_MAX_COST_USD");

    if (mode === "dry") {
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

    if (maxRuns === undefined || maxCostUsd === undefined || env.EVAL_ACP_AGENTS === undefined) {
        throw new Error("a live run needs EVAL_ACP_AGENTS, EVAL_ACP_MAX_RUNS and EVAL_ACP_MAX_COST_USD: it spends money, so the budgets are yours to name");
    }

    const arms = parseLiveAgents(readFileSync(env.EVAL_ACP_AGENTS, "utf8")).map((agent) => liveArm(agent, env));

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

const summaryLines = (file: BaselineFile): string[] =>
    file.sets.map((set) => {
        const shown = (metric: (typeof set)["turns"]): string =>
            `noise ${metric.runNoise.toFixed(3)}, smallest detectable ${metric.smallestDetectableReduction === null ? "none up to 60%" : `${(metric.smallestDetectableReduction * 100).toFixed(0)}%`}`;

        return `${set.agent} ${set.set} (${String(set.tasks)} tasks): turns ${shown(set.turns)}; tokens ${shown(set.tokens)}`;
    });

export const evalCommand = async (
    env: NodeJS.ProcessEnv,
    log: (line: string) => void = () => {},
    probe?: ToolProbe,
    platform: NodeJS.Platform = process.platform,
): Promise<CommandResult> => {
    // The desktop starts no coding agent on Windows yet (`acpSupported`), so every run there would fail to start: say so before the first one.
    if (platform === "win32") {
        throw new Error(
            "the eval's agent runs are not supported on Windows yet: only its checks run there (`eval:acp:verify`), until the first-party agent's Windows start is wired into the runner",
        );
    }

    const mode = env.EVAL_ACP_MODE ?? "dry";
    const settings = resolveMode(env);
    const comparison = comparisonNamed(env, settings.arms) ?? settings.comparison;
    const all = loadTasks();
    const problems = validateTasks(all);

    if (problems.length > 0) {
        throw new Error(`the task set is not as the plan requires: ${problems.join("; ")}`);
    }

    const tasks = selectTasks(all, env.EVAL_ACP_TASKS);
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
        requireCost: settings.requireCost,
        runs,
        seed: numberOf(env, "EVAL_ACP_SEED") ?? 1,
        tasks,
    };

    log(`${mode} run: ${String(plannedRuns(config))} runs (${String(tasks.length)} tasks x ${String(settings.arms.length)} arms x ${String(runs)} runs)`);

    const finish = (records: ReadonlyArray<RunRecord>, stoppedBecause?: string): CommandResult => {
        const file = buildBaseline({
            comparison,
            complete: stoppedBecause === undefined,
            mode: mode === "live" ? "live" : "dry",
            records,
            runsPerTask: runs,
            stoppedBecause,
            tasks,
        });
        const path = records.length === 0 ? undefined : writeBaseline(file, env.EVAL_ACP_OUT);

        return { file, path };
    };

    try {
        const result = finish(await runEval(config));

        log(`wrote ${result.path ?? "nothing"}`);

        for (const line of [...summaryLines(result.file), ...result.file.problems.map((problem) => `note: ${problem}`)]) {
            log(line);
        }

        // A live baseline that is not one (a missing cost, a variance nobody measured, a partial set) is paid for, so it is kept, and refused.
        if (settings.refuseInvalid && result.file.problems.length > 0) {
            throw new Error(`the baseline in ${result.path ?? "nowhere"} is not a valid baseline: ${result.file.problems.join("; ")}`);
        }

        return result;
    } catch (error) {
        if (error instanceof EvalStopError) {
            const { path } = finish(error.records, `${error.reason}: ${error.message}`);

            throw new Error(`STOPPED (${error.reason}): ${error.message}${path === undefined ? "" : `. The runs so far are in ${path}`}`, { cause: error });
        }

        throw error;
    }
};
