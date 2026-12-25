/**
 * The baseline file: a row per task and agent with its cost and variance, and for every set a bar is judged on the run-to-run
 * variance and the smallest reduction that set can detect (rule 6). A file says whether it is a dry run or a live one, and a
 * dry-run file is never mistaken for the baseline: it carries a warning, and by default it is written outside the repository.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ARMS, isArmName } from "./arms";
import { BARS, canGate, failsALongSessionThird, GATEABLE_LIMIT, NO_LOWER_POINTS, POLICY, reductionBarOf, SUCCESS_JUDGED_ON } from "./policy";
import type { AgentFacts, RunRecord } from "./runner";
import { ran, toSamples } from "./runner";
import type { Decision, DetectParams, GainDecision, Metric, RatioSummary, RunSample } from "./stats";
import {
    decide,
    decideSuccessGain,
    DEFAULT_DETECT_PARAMS,
    effectiveBar,
    logSd,
    mean,
    median,
    METRICS,
    pairedSuccessDifferences,
    perTaskSuccessRates,
    runsPerTaskOf,
    smallestDetectableGain,
    smallestDetectableReduction,
    successMean,
    successNoLower,
    summarizeRatio,
    varianceOf,
} from "./stats";
import type { BenchmarkInfo, EvalTask, SetName } from "./tasks";
import { EVALS_ROOT, REQUIRED, SET_NAMES, tasksOfSet } from "./tasks";

export type Mode = "dry" | "live";

export interface BaselineRow {
    agent: string;
    /** Median cost of a run in dollars; null when the agent reported none (never a zero). */
    costMedianUsd: number | null;
    costTotalUsd: number | null;
    /** Runs of this task by this agent that never started (its process did not come up); they are left out of every other field. */
    didNotRun: number;
    runs: number;
    successMean: number;
    tags: string[];
    taskId: string;
    tokensLogSd: number;
    tokensMedian: number;
    turnsLogSd: number;
    turnsMedian: number;
    wallMsMedian: number;
}

export interface MetricVariance {
    canGate: boolean;
    /** False when no task has two runs: the noise is unmeasured, and the set cannot be gated. */
    measured: boolean;
    runNoise: number;
    /** The smallest true reduction the plan's keep rule keeps in 80% of simulated experiments (searched up to 60%); null when none, or when the noise is unmeasured. */
    smallestDetectableReduction: number | null;
    taskSpread: number;
}

/** What a slice's bar is, and which tasks it is judged on. `successJudgedOn` is the set "success no lower" is judged on: always the whole set. */
export type SetBar =
    | {
          /** The larger of the proposal and the smallest detectable reduction; null when the set cannot detect. */
          effectiveTokens: number | null;
          effectiveTurns: number | null;
          gateableTokens: boolean;
          gateableTurns: boolean;
          judgedOn: SetName;
          kind: "reduction";
          proposed: number;
          successJudgedOn: typeof SUCCESS_JUDGED_ON;
      }
      | {
          /** The larger of the proposed points and the smallest success difference the set can detect (`successGain`, on the set); null when it cannot detect. */
          effectivePoints: number | null;
          gateable: boolean;
          judgedOn: SetName;
          kind: "success-gain";
          proposedPoints: number;
          successJudgedOn: typeof SUCCESS_JUDGED_ON;
      };

/** What S0 records of the long-session set for S3a's statistic, beside the turns and tokens variance: how much success difference these tasks detect. */
export interface GainVariance {
    canGate: boolean;
    /** The runs per task in each arm the simulation gave both arms (the baseline's mean, rounded). */
    runsPerTask: number;
    /** The smallest TRUE success difference (a fraction: the mean over tasks of the rise in each rate, which cannot pass 1) that S3a's keep rule keeps in `power` of simulated experiments against the PROPOSED bar; null when none (no headroom: the baseline passes every run). */
    smallestDetectableGain: number | null;
    tasks: number;
}

export interface BaselineSet {
    agent: string;
    bar: SetBar;
    /** Share of runs that failed. A long-session set must fail at least a third of baseline runs (S0's guarantee). */
    failRate: number;
    longSessionFailsAThird?: boolean;
    runs: number;
    runsPerTask: number;
    set: SetName;
    /** S3a's set only: the smallest success difference these tasks detect (rule 6's definition, for S3a's statistic). */
    successGain?: GainVariance;
    successMean: number;
    tasks: number;
    tokens: MetricVariance;
    turns: MetricVariance;
}

export interface Comparison {
    baseline: string;
    /** `gateable` is false when the set cannot detect its bar: the numbers are shown for the owner to decide, and `kept` is not a gate. */
    decisions: (Decision & { gateable: boolean })[];
    feature: string;
    /** Set where the feature's bar is not the verdict (an arm's `judgedAs`, `arms.ts`): how the comparison is judged instead; `kept` on it means nothing. */
    judgedAs?: string;
    /** Runs of this set in which the agent's loop guard ended a turn (arm `s6`), for each agent: whether it stopped a run that succeeds without it can be read here. */
    loopStopped: { baseline: number; feature: number };
    /** S3a's turns and tokens: REPORTED on the long-session tasks (the bar is on success), never gated. */
    reported?: (RatioSummary & { metric: Metric })[];
    set: SetName;
    /** S3a's own statistic on the long-session tasks (`decideSuccessGain`), with whether this file lets it be judged at all. Absent when no long-session task has runs in both arms (`successGainUnavailable`). */
    successGain?: SuccessGainResult;
    /** Why `successGain` is absent: the arms share no long-session task, so there is nothing to pair. */
    successGainUnavailable?: string;
    /** The set "success no lower" is judged on, for this and every other comparison. */
    successJudgedOn: typeof SUCCESS_JUDGED_ON;
    wholeSetSuccessNoLower: boolean;
}

export interface SuccessGainResult extends GainDecision {
    /** False when the set cannot detect the bar: the numbers are shown for the owner to decide, and `kept` is not a gate. */
    gateable: boolean;

    /**
     * Why this file cannot judge the bar, in words; empty when it can. Any reason makes the verdict `cannot-be-judged` and leaves every number (`kept`,
     * `difference`, `interval`, `bar`) in the file: an incomplete file, success on the whole set not measured, tasks unpaired or fewer than the set holds, a baseline that fails fewer than a
     * third of the long-session runs (S0's guarantee), a set that detects nothing or cannot gate.
     */
    reasons: string[];
    verdict: "cannot-be-judged" | "kept" | "rejected";
}

/** An agent the file knows only by its id (a caller that did not say how it was started). */
export type AgentFactsOf = AgentFacts | { id: string; kind: "unspecified"; label: string };

export interface BaselineFile {
    /** How each agent was started: its kind and, for Neore's own, the model route, the shell sandbox and the network tier. Never a key. */
    agents: AgentFactsOf[];
    /** Set when the tasks are an outside benchmark's (`polyglot.ts`): its name and what its pass means. Such a file is judged by its own task count, not the plan's 36. */
    benchmark?: BenchmarkInfo;
    comparisons: Comparison[];
    complete: boolean;
    createdAt: string;
    definitions: Record<string, string>;
    detect: DetectParams & { method: string };
    mode: Mode;
    /** What a reader must not miss: a first-party agent that ran with its commands unconfined, for one. */
    notes: string[];
    /** The operating system the checks ran on (`process.platform`). */
    platform: NodeJS.Platform;
    /** The bars, the set each is judged on, the success rule and the gateable limit this file was made under (`policy.ts`). */
    policy: typeof POLICY;
    /** What is wrong with the file as a baseline (`validateBaseline`); empty when it is one. A live run fails on any. */
    problems: string[];
    records: RunRecord[];
    rows: BaselineRow[];
    runsPerTask: number;
    schema: 2;
    sets: BaselineSet[];
    stoppedBecause?: string;
    taskCount: number;
    totals: { agent: string; costUsd: number | null; runs: number; wallMs: number }[];
    /** Runs that never started (their agent did not come up). They are left out of every statistic, and the file is not complete. */
    unstartedRuns: number;
    warning?: string;
}

export const DEFINITIONS: Record<string, string> = {
    cost: "The agent's last reported cumulative cost for the session, in dollars. Null when it reported none: never a zero.",
    detect: "The smallest TRUE reduction of turns (or tokens), searched from 1% to 60% in steps of a point, that the plan's own keep rule keeps in at least `power` of simulated experiments: the observed median paired-ratio reduction meets the PROPOSED bar AND the 80% bootstrap interval's upper end is below 1. Simulated, seeded, from the run noise and task spread measured for the set. null: no reduction up to 60% reaches the power (or the noise is unmeasured), so the set cannot gate the feature. The plan then raises the bar to this value when it is larger, and at a raised bar a feature whose true effect is exactly the bar is kept only about half the time: it needs a true effect clearly above the raised bar to be kept reliably.",
    runNoise: "Pooled within-task standard deviation of ln(metric) over a task's runs.",
    statistic:
        "Plan 046 rule 6: per task the median over runs, the paired ratio feature/baseline, the median ratio with an 80% bootstrap interval over tasks, kept when success is no lower (within 5 points, on the whole set), the reduction meets the bar and the interval's upper end is below 1. Runs that never started are left out. S3a's bar is on success, not a reduction: see `successGain`.",
    successGain:
        "S3a's statistic (plan 046, S3a): per long-session task the feature arm's success rate minus the baseline arm's, over each arm's own runs; the mean over tasks; an 80% bootstrap interval of that mean over tasks (seeded). kept: success on the whole set is no lower, the mean meets the bar and the interval's lower end is above 0. Directional on so few tasks. verdict cannot-be-judged (with `reasons`, every number still in the file): the file is incomplete, a long-session task is unpaired or fewer than four are paired, the baseline fails fewer than a third of the long-session runs, the tasks detect no success difference (or none up to the gateable limit of 50 points), or success on the whole set was not measured (fewer tasks are paired in both arms than the set holds, as in a run of only the long-session tasks). smallestDetectableGain: the smallest TRUE success difference (the mean over tasks of the rise in each task's true rate, which cannot pass 1; the rise is searched to 100 points) that this keep rule keeps in at least `power` of simulated experiments against the PROPOSED bar, with each task's baseline rate and the run count as measured; null when no difference does. The bar is the larger of the proposal and that value.",
    taskSpread: "Standard deviation across tasks of ln(per-task median).",
    tokens: "The sum of the context size (`usage_update.used`) over the agent's usage updates.",
    turns: "The proxy for model calls: tool calls plus one answering call per prompt.",
};

const costsOf = (records: ReadonlyArray<RunRecord>): number[] => records.flatMap((record) => (record.costUsd === undefined ? [] : [record.costUsd]));

const sum = (values: ReadonlyArray<number>): number => values.reduce((total, value) => total + value, 0);

const agentsOf = (records: ReadonlyArray<RunRecord>): string[] => [...new Set(records.map((record) => record.arm))];

const rowOf = (agent: string, task: EvalTask, records: ReadonlyArray<RunRecord>): BaselineRow[] => {
    const all = records.filter((record) => record.arm === agent && record.taskId === task.id);
    const runs = all.filter((record) => ran(record));
    const costs = costsOf(runs);

    if (runs.length === 0) {
        return [];
    }

    return [
        {
            agent,
            costMedianUsd: costs.length === 0 ? null : median(costs),
            costTotalUsd: costs.length === 0 ? null : sum(costs),
            didNotRun: all.length - runs.length,
            runs: runs.length,
            successMean: mean(runs.map((record) => (record.success ? 1 : 0))),
            tags: task.tags,
            taskId: task.id,
            tokensLogSd: logSd(runs.map((record) => record.tokens)),
            tokensMedian: median(runs.map((record) => record.tokens)),
            turnsLogSd: logSd(runs.map((record) => record.turns)),
            turnsMedian: median(runs.map((record) => record.turns)),
            wallMsMedian: median(runs.map((record) => record.wallMs)),
        },
    ];
};

export const rowsOf = (records: ReadonlyArray<RunRecord>, tasks: ReadonlyArray<EvalTask>): BaselineRow[] =>
    agentsOf(records).flatMap((agent) => tasks.flatMap((task) => rowOf(agent, task, records)));

const metricVariance = (samples: ReadonlyArray<RunSample>, metric: Metric, detect: DetectParams, bar: number): MetricVariance => {
    const variance = varianceOf(samples, metric);
    // Unmeasured noise is not zero noise: with no task run twice, nothing is known, so nothing is detectable.
    const detectable = variance.measured
        ? smallestDetectableReduction(
              { bar, runNoise: variance.runNoise, runs: Math.max(Math.round(variance.runsPerTask), 1), tasks: variance.tasks, taskSpread: variance.taskSpread },
              detect,
          )
        : null;

    return {
        canGate: canGate(detectable),
        measured: variance.measured,
        runNoise: variance.runNoise,
        smallestDetectableReduction: detectable,
        taskSpread: variance.taskSpread,
    };
};

/** S3a's detectability: each task's measured baseline success rate and the run count, simulated through S3a's own keep rule (`smallestDetectableGain`). */
const gainVariance = (samples: ReadonlyArray<RunSample>, detect: DetectParams, bar: number): GainVariance => {
    const rates = Array.from(perTaskSuccessRates(samples), ([, rate]) => rate);
    const runsPerTask = Math.max(Math.round(runsPerTaskOf(samples)), 1);
    const detectable = smallestDetectableGain({ bar, baselineRates: rates, runs: runsPerTask }, detect);

    return { canGate: canGate(detectable), runsPerTask, smallestDetectableGain: detectable, tasks: rates.length };
};

const barOf = (set: SetName, turns: MetricVariance, tokens: MetricVariance, gain: GainVariance | undefined): SetBar => {
    const proposed = BARS[set];

    if (proposed.kind === "success-gain") {
        return {
            effectivePoints: effectiveBar(proposed.value, gain?.smallestDetectableGain ?? null),
            gateable: gain?.canGate ?? false,
            judgedOn: set,
            kind: "success-gain",
            proposedPoints: proposed.value,
            successJudgedOn: SUCCESS_JUDGED_ON,
        };
    }

    return {
        effectiveTokens: effectiveBar(proposed.value, tokens.smallestDetectableReduction),
        effectiveTurns: effectiveBar(proposed.value, turns.smallestDetectableReduction),
        gateableTokens: tokens.canGate,
        gateableTurns: turns.canGate,
        judgedOn: set,
        kind: "reduction",
        proposed: proposed.value,
        successJudgedOn: SUCCESS_JUDGED_ON,
    };
};

const setOf = (agent: string, set: SetName, records: ReadonlyArray<RunRecord>, tasks: ReadonlyArray<EvalTask>, detect: DetectParams): BaselineSet[] => {
    const ids = new Set(tasksOfSet(tasks, set).map((task) => task.id));
    const mine = records.filter((record) => record.arm === agent && ids.has(record.taskId) && ran(record));

    if (mine.length === 0) {
        return [];
    }

    const samples = toSamples(mine);
    const turns = metricVariance(samples, "turns", detect, reductionBarOf(set));
    const tokens = metricVariance(samples, "tokens", detect, reductionBarOf(set));
    const failRate = 1 - successMean(samples);
    const proposed = BARS[set];
    // Only the set judged on success needs it: the proposal is the bar the simulation holds the statistic to.
    const gain = proposed.kind === "success-gain" ? gainVariance(samples, detect, proposed.value) : undefined;

    return [
        {
            agent,
            bar: barOf(set, turns, tokens, gain),
            failRate,
            ...(set === "s3a" && { longSessionFailsAThird: failsALongSessionThird(failRate) }),
            runs: mine.length,
            runsPerTask: runsPerTaskOf(samples),
            set,
            successMean: successMean(samples),
            ...(gain !== undefined && { successGain: gain }),
            tasks: ids.size,
            tokens,
            turns,
        },
    ];
};

export const setsOf = (records: ReadonlyArray<RunRecord>, tasks: ReadonlyArray<EvalTask>, detect: DetectParams = DEFAULT_DETECT_PARAMS): BaselineSet[] =>
    agentsOf(records).flatMap((agent) => SET_NAMES.flatMap((set) => setOf(agent, set, records, tasks, detect)));

interface Arms {
    baseline: ReadonlyArray<RunSample>;
    baselineId: string;
    feature: ReadonlyArray<RunSample>;
    /** The arms (`arms.ts`) the feature agent was started with. */
    featureArms: ReadonlyArray<string>;
    featureId: string;
}

/** S3a's turns and tokens on the long-session tasks: reported with their intervals, never gated. A metric no task pairs on is left out. */
const reportedOf = (base: ReadonlyArray<RunSample>, featured: ReadonlyArray<RunSample>): NonNullable<Comparison["reported"]> =>
    METRICS.flatMap((metric) => {
        const summary = summarizeRatio(base, featured, metric);

        return summary === undefined ? [] : [{ metric, ...summary }];
    });

const points = (fraction: number): string => `${(fraction * 100).toFixed(0)} points`;

/** What keeps this file from judging S3a's bar (empty when nothing does); see {@link SuccessGainResult.reasons}. */
const reasonsOf = (
    bar: Extract<SetBar, { kind: "success-gain" }>,
    base: ReadonlyArray<RunSample>,
    decision: GainDecision,
    context: { complete: boolean; wholeSetPaired: number },
): string[] => {
    const { complete, wholeSetPaired } = context;
    const reasons: string[] = [];
    const baselineFailRate = 1 - successMean(base);

    if (!complete) {
        reasons.push("the file is incomplete: the run stopped before every run was made");
    }

    // "Success no lower" is judged on the WHOLE set (rule 6): a run that pairs fewer tasks than the set holds (one of only the long-session tasks, for one)
    // has not measured it, whatever `successNoLower` reads on the tasks that did pair.
    if (wholeSetPaired < REQUIRED.total) {
        reasons.push(
            `success on the whole set was not measured: ${String(wholeSetPaired)} of the ${String(REQUIRED.total)} tasks of the set are paired in both arms (the long-session tasks are only ${String(decision.tasks)} of them)`,
        );
    }

    if (decision.skipped.length > 0) {
        reasons.push(`${String(decision.skipped.length)} long-session task(s) are unpaired, one arm has no run of them: ${decision.skipped.join(", ")}`);
    }

    if (decision.tasks < REQUIRED.perTag) {
        reasons.push(`only ${String(decision.tasks)} long-session task(s) are paired, the plan holds at least ${String(REQUIRED.perTag)}`);
    }

    if (!failsALongSessionThird(baselineFailRate)) {
        reasons.push(`the baseline fails ${(baselineFailRate * 100).toFixed(0)}% of the long-session runs, fewer than a third: the bar cannot be judged until S0's live baseline shows it`);
    }

    if (bar.effectivePoints === null) {
        reasons.push(
            baselineFailRate === 0
                ? "the baseline passes every long-session run, so there is no room to gain: no success difference can be detected on these tasks"
                : `these tasks detect no success difference up to ${points(1)}`,
        );
    } else if (!bar.gateable) {
        reasons.push(`these tasks cannot detect a success difference below ${points(GATEABLE_LIMIT)} (the smallest they detect is ${points(bar.effectivePoints)}): the owner decides with the numbers shown`);
    }

    return reasons;
};

/**
 * S3a's statistic for the long-session tasks (`base`, `featured`), with success "no lower" read on the whole set (`arms`). The bar is the larger of
 * the proposal and what S0's simulation says these tasks detect, fixed from the baseline's own runs. The verdict is `cannot-be-judged`, with the
 * reasons and every number kept, whenever the file cannot judge it (`reasonsOf`). `undefined` when no task pairs.
 */
const successGainOf = (
    bar: Extract<SetBar, { kind: "success-gain" }>,
    base: ReadonlyArray<RunSample>,
    featured: ReadonlyArray<RunSample>,
    arms: Arms,
    complete: boolean,
): SuccessGainResult | undefined => {
    if (pairedSuccessDifferences(base, featured).gains.length === 0) {
        return undefined;
    }

    const decision = decideSuccessGain({
        bar: bar.effectivePoints ?? bar.proposedPoints,
        baseline: base,
        feature: featured,
        noLowerPoints: NO_LOWER_POINTS,
        successOver: { baseline: arms.baseline, feature: arms.feature },
    });
    const reasons = reasonsOf(bar, base, decision, { complete, wholeSetPaired: pairedSuccessDifferences(arms.baseline, arms.feature).gains.length });
    const judged = decision.kept ? "kept" : "rejected";

    return { ...decision, gateable: bar.gateable, reasons, verdict: reasons.length === 0 ? judged : "cannot-be-judged" };
};

const judgedAsOf = (featureArms: ReadonlyArray<string>, set: SetName): { judgedAs?: string } => {
    const judgedAs = featureArms.flatMap((name) => (isArmName(name) && ARMS[name].set === set ? [ARMS[name].judgedAs] : [])).find((text) => text !== undefined);

    return judgedAs === undefined ? {} : { judgedAs };
};

/** One set's comparison, against the bar already worked out for the baseline arm (`setOf`): the effective bar is computed once. */
const comparisonOf = (set: SetName, bar: SetBar, ids: ReadonlySet<string>, arms: Arms, complete: boolean): Comparison[] => {
    const base = arms.baseline.filter((sample) => ids.has(sample.taskId));
    const featured = arms.feature.filter((sample) => ids.has(sample.taskId));

    if (base.length === 0 || featured.length === 0) {
        return [];
    }

    const common = {
        baseline: arms.baselineId,
        feature: arms.featureId,
        // The rule an arm of this set is judged by instead of its bar, when the feature agent has that arm on.
        ...judgedAsOf(arms.featureArms, set),
        loopStopped: { baseline: base.filter((sample) => sample.loopStopped === true).length, feature: featured.filter((sample) => sample.loopStopped === true).length },
        set,
        successJudgedOn: SUCCESS_JUDGED_ON,
        wholeSetSuccessNoLower: successNoLower(arms.baseline, arms.feature, NO_LOWER_POINTS),
    };

    if (bar.kind === "success-gain") {
        const successGain = successGainOf(bar, base, featured, arms, complete);

        return [
            {
                ...common,
                decisions: [],
                reported: reportedOf(base, featured),
                ...(successGain === undefined ? { successGainUnavailable: "no long-session task has runs in both arms, so there is nothing to pair" } : { successGain }),
            },
        ];
    }

    const decisions = METRICS.map((metric) => {
        const effective = metric === "turns" ? bar.effectiveTurns : bar.effectiveTokens;
        // Success is judged on the WHOLE set (a slice's bar is on its tagged tasks, but "success no lower" is the whole set's).
        const decision = decide({
            bar: effective ?? bar.proposed,
            baseline: base,
            feature: featured,
            metric,
            noLowerPoints: NO_LOWER_POINTS,
            successOver: { baseline: arms.baseline, feature: arms.feature },
        });

        // A set that cannot detect its bar cannot gate the feature: the numbers are shown, and the owner decides.
        return { ...decision, gateable: metric === "turns" ? bar.gateableTurns : bar.gateableTokens };
    });

    return [{ ...common, decisions }];
};

/**
 * Rule 6 for a feature arm against a baseline arm, on every set, with the bar fixed from the BASELINE's own variance. `complete` is whether the file
 * holds every run that was planned: S3a's verdict is `cannot-be-judged` on one that does not.
 */
export const compareArms = (
    records: ReadonlyArray<RunRecord>,
    tasks: ReadonlyArray<EvalTask>,
    baseline: string,
    feature: string,
    detect: DetectParams = DEFAULT_DETECT_PARAMS,
    complete = true,
    featureArms: ReadonlyArray<string> = [],
): Comparison[] => {
    const arms: Arms = {
        baseline: toSamples(records.filter((record) => record.arm === baseline)),
        baselineId: baseline,
        feature: toSamples(records.filter((record) => record.arm === feature)),
        featureArms,
        featureId: feature,
    };
    const bars = new Map(
        setsOf(
            records.filter((record) => record.arm === baseline),
            tasks,
            detect,
        ).map((set) => [set.set, set.bar]),
    );

    return SET_NAMES.flatMap((set) => {
        const bar = bars.get(set);

        return bar === undefined ? [] : comparisonOf(set, bar, new Set(tasksOfSet(tasks, set).map((task) => task.id)), arms, complete);
    });
};

export interface BuildInput {
    /** How each agent was started (`EvalArm.describe`); an agent left out is recorded as `unspecified`. */
    agents?: ReadonlyArray<AgentFacts>;
    /** The outside benchmark the tasks come from, when they do (`BaselineFile.benchmark`). */
    benchmark?: BenchmarkInfo;
    comparison?: { baseline: string; feature: string };
    complete?: boolean;
    detect?: DetectParams;
    mode: Mode;
    now?: Date;
    records: ReadonlyArray<RunRecord>;
    runsPerTask: number;
    stoppedBecause?: string;
    tasks: ReadonlyArray<EvalTask>;
}

const isPositive = (value: number | null): boolean => value !== null && Number.isFinite(value) && value > 0;

const problemsOfRows = (rows: ReadonlyArray<BaselineRow>): string[] => {
    const problems: string[] = [];

    for (const row of rows) {
        const where = `${row.agent} ${row.taskId}`;

        for (const field of ["tokensMedian", "turnsMedian", "wallMsMedian"] as const) {
            if (!isPositive(row[field])) {
                problems.push(`${where}: ${field} is ${String(row[field])}`);
            }
        }

        // A task's runs can all be alike (a log-sd of 0 is possible), but never negative or not a number.
        for (const field of ["tokensLogSd", "turnsLogSd", "successMean"] as const) {
            if (!Number.isFinite(row[field]) || row[field] < 0) {
                problems.push(`${where}: ${field} is ${String(row[field])}`);
            }
        }

        if (row.costMedianUsd === null || row.costTotalUsd === null) {
            problems.push(`${where}: no cost was reported`);
        } else if (!isPositive(row.costMedianUsd) || !isPositive(row.costTotalUsd)) {
            problems.push(`${where}: the cost is ${String(row.costMedianUsd)}`);
        }
    }

    return problems;
};

/** S3a's detectability must be present where the set carries one: measured, and a finite number of points up to 100 or null. */
const problemsOfGain = (set: BaselineSet): string[] => {
    if (set.successGain === undefined) {
        return [];
    }

    const where = `${set.agent} ${set.set} success`;
    const detectable = set.successGain.smallestDetectableGain;
    const problems: string[] = [];

    if (detectable !== null && (!isPositive(detectable) || detectable > 1)) {
        problems.push(`${where}: the smallest detectable success difference is ${String(detectable)}`);
    }

    return problems;
};

const problemsOfSets = (sets: ReadonlyArray<BaselineSet>): string[] => {
    const problems: string[] = [];

    for (const set of sets) {
        for (const [name, metric] of [
            ["turns", set.turns],
            ["tokens", set.tokens],
        ] as const) {
            const where = `${set.agent} ${set.set} ${name}`;

            if (!metric.measured) {
                problems.push(`${where}: the run-to-run variance is unmeasured (no task was run twice)`);
            } else if (!isPositive(metric.runNoise)) {
                problems.push(`${where}: the run-to-run noise is ${String(metric.runNoise)}`);
            }

            if (!Number.isFinite(metric.taskSpread) || metric.taskSpread < 0) {
                problems.push(`${where}: the task spread is ${String(metric.taskSpread)}`);
            }

            const detectable = metric.smallestDetectableReduction;

            if (detectable !== null && (!isPositive(detectable) || detectable > 0.6)) {
                problems.push(`${where}: the smallest detectable reduction is ${String(detectable)}`);
            }
        }

        problems.push(...problemsOfGain(set));
    }

    return problems;
};

/**
 * What is wrong with a file as a baseline: empty when it is one. The variance fields must be present, finite and positive PER SET
 * (a single task's five runs can legitimately be alike); every row needs a reported cost; nothing may have stopped the run or left
 * a run unstarted; and the whole set must have run. A live run writes its file either way, then fails on any problem.
 */
export const validateBaseline = (file: Omit<BaselineFile, "problems">): string[] => {
    const problems: string[] = [];

    if (!file.complete) {
        problems.push(`the file is incomplete${file.stoppedBecause === undefined ? "" : `: ${file.stoppedBecause}`}`);
    }

    if (file.unstartedRuns > 0) {
        problems.push(`${String(file.unstartedRuns)} runs never started and are left out of every statistic`);
    }

    // The plan's 36 are the first-party set; a slice of an outside benchmark is as large as the person chose.
    if (file.benchmark === undefined && file.taskCount < REQUIRED.total) {
        problems.push(`only ${String(file.taskCount)} of the ${String(REQUIRED.total)} tasks were run`);
    }

    if (file.rows.length === 0 || file.sets.length === 0) {
        problems.push("there are no rows or no sets");
    }

    return [...problems, ...problemsOfRows(file.rows), ...problemsOfSets(file.sets)];
};

const agentFactsOf = (input: BuildInput): AgentFactsOf[] => [
    ...agentsOf(input.records).map((id): AgentFactsOf => input.agents?.find((agent) => agent.id === id) ?? { id, kind: "unspecified", label: id }),
    ...(input.agents ?? []).filter((agent) => input.records.every((record) => record.arm !== agent.id)),
];

/** A note per agent whose runs reported a cost the agent itself calls approximate (`neore/costApproximate`: cached tokens priced at the input rate). */
const approximateCostNotes = (records: ReadonlyArray<RunRecord>): string[] =>
    agentsOf(records).flatMap((agent) => {
        const count = records.filter((record) => record.arm === agent && record.costApproximate === true).length;

        return count === 0
            ? []
            : [`${agent}: the cost of ${String(count)} run(s) is approximate: the agent priced cached tokens at the input rate (no NEORE_AGENT_CACHE_PRICE), so a cost comparison with a run that cached nothing is not exact`];
    });

const notesOf = (agents: ReadonlyArray<AgentFactsOf>): string[] =>
    agents.flatMap((agent) =>
        "firstParty" in agent && agent.firstParty?.shell.confinement === "unconfined"
            ? [
                  `${agent.id}: the first-party agent ran with its commands UNCONFINED: this machine has no shell sandbox (${agent.firstParty.shell.sandboxUnavailable ?? "no reason given"}) and "Require sandbox" was off for the run, so its network tier (${agent.firstParty.shell.networkTier}) was not enforced`,
              ]
            : [],
    );

/** What a dry-run file says of its numbers, by what produced them: the fake agent, or the real first-party agent against a scripted model. */
const dryWarning = (agents: ReadonlyArray<AgentFactsOf>): string => {
    const real = agents.some((agent) => agent.kind === "first-party");
    const fake = real ? agents.some((agent) => agent.kind !== "first-party") : true;
    const made = [fake && "the fake agent", real && "the real first-party agent against a scripted model"].filter(Boolean).join(" and ");

    return `DRY RUN: ${made} produced these numbers. They show the pipeline${real ? " and the start path" : ""} work${real ? "" : "s"}; they say nothing about any agent or model.`;
};

/** The arms the named agent was started with (none for an agent that is not Neore's own). */
const armsOf = (agents: ReadonlyArray<AgentFactsOf>, id: string): string[] => {
    const agent = agents.find((entry) => entry.id === id);

    return agent !== undefined && "firstParty" in agent ? (agent.firstParty?.arms ?? []) : [];
};

export const buildBaseline = (input: BuildInput): BaselineFile => {
    const detect = input.detect ?? DEFAULT_DETECT_PARAMS;
    const unstartedRuns = input.records.filter((record) => !ran(record)).length;
    const complete = (input.complete ?? true) && unstartedRuns === 0;
    const agents = agentFactsOf(input);
    const file: Omit<BaselineFile, "problems"> = {
        agents,
        ...(input.benchmark !== undefined && { benchmark: input.benchmark }),
        comparisons: input.comparison === undefined ? [] : compareArms(input.records, input.tasks, input.comparison.baseline, input.comparison.feature, detect, complete, armsOf(agents, input.comparison.feature)),
        complete,
        createdAt: (input.now ?? new Date()).toISOString(),
        definitions: DEFINITIONS,
        detect: {
            ...detect,
            method:
                "the plan's keep rule simulated with seeded draws, the smallest true effect on a grid kept in `power` of the experiments: for a reduction of turns or tokens, log-normal task levels and run noise as measured; for S3a's success difference, Bernoulli runs at each task's measured baseline rate (`successGain`)",
        },
        mode: input.mode,
        notes: [...notesOf(agents), ...approximateCostNotes(input.records)],
        platform: process.platform,
        policy: POLICY,
        records: [...input.records],
        rows: rowsOf(input.records, input.tasks),
        runsPerTask: input.runsPerTask,
        schema: 2,
        sets: setsOf(input.records, input.tasks, detect),
        taskCount: input.tasks.length,
        totals: agentsOf(input.records).map((agent) => {
            const mine = input.records.filter((record) => record.arm === agent);
            const costs = costsOf(mine);

            return { agent, costUsd: costs.length === 0 ? null : sum(costs), runs: mine.length, wallMs: sum(mine.map((record) => record.wallMs)) };
        }),
        unstartedRuns,
        ...(input.stoppedBecause !== undefined && { stoppedBecause: input.stoppedBecause }),
        ...(input.mode === "dry" && { warning: dryWarning(agents) }),
    };

    return { ...file, problems: validateBaseline(file) };
};

/** Where a file goes by default: a live baseline beside the fixtures, a dry run in the system's temp folder. */
export const defaultOutputFolder = (mode: Mode): string => (mode === "live" ? path.join(EVALS_ROOT, "baselines") : path.join(tmpdir(), "neore-eval-dry"));

/** Writes the file and returns its path. */
export const writeBaseline = (file: BaselineFile, directory: string = defaultOutputFolder(file.mode)): string => {
    mkdirSync(directory, { recursive: true });

    const stamp = file.createdAt.replaceAll(/[:.]/gu, "-");
    const target = path.join(directory, `baseline-${file.mode}-${stamp}${file.complete ? "" : "-partial"}.json`);

    writeFileSync(target, `${JSON.stringify(file, null, 2)}\n`);

    return target;
};
