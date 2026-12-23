/**
 * The statistics every eval result is read with (plan 046, "Rules that shape every slice", rule 6): one for a reduction of turns or tokens, and, for S3a
 * alone, one for a success difference. Pure and seeded: the same runs and the same seed always give the same answer.
 *
 * - Success is the mean over all task-runs; "no lower" means at most 5 points below the baseline. It is judged on the WHOLE
 *   task set for every slice (S2, S3a, S4a, S4b and S6), whatever tasks the slice's own bar is judged on (`SUCCESS_JUDGED_ON` in policy.ts).
 * - Turns (or tokens): per task, the median over its runs in each arm; the paired ratio of the feature arm to the baseline
 *   arm per task; the median of those ratios is the result, with an 80% bootstrap interval over tasks. The reduction is
 *   one minus that median. A part is kept when success is no lower, the reduction meets the bar, and the interval's upper
 *   end is below 1 (so a feature that does nothing cannot pass).
 * - The set limits what a bar can detect: {@link smallestDetectableReduction} simulates the keep rule above on the measured
 *   noise of the set, and {@link effectiveBar} takes the larger of the proposal and that value. The bars themselves and the
 *   sets they are judged on are policy (policy.ts); this module is the arithmetic.
 * - S3a is the one slice whose bar is on success, with its own statistic ({@link decideSuccessGain}): per long-session task the paired
 *   success difference, the mean over tasks, an 80% bootstrap interval of that mean over tasks; kept when success on the whole set is no
 *   lower, the mean meets the bar and the interval's lower end is above 0. {@link smallestDetectableGain} is its detectability.
 */

/** The metrics the eval measures per run, in the order a file lists them. */
export const METRICS = ["turns", "tokens"] as const;

export type Metric = (typeof METRICS)[number];

/** One run of one task, reduced to what the statistic reads. */
export interface RunSample {
    /** The agent's loop guard ended a turn of the run (arm `s6`). */
    loopStopped?: true;
    success: boolean;
    taskId: string;
    tokens: number;
    turns: number;
}

export const mean = (values: ReadonlyArray<number>): number => {
    if (values.length === 0) {
        throw new Error("the mean of no values");
    }

    return values.reduce((total, value) => total + value, 0) / values.length;
};

/** The middle value; the mean of the two middle values for an even count. */
export const median = (values: ReadonlyArray<number>): number => {
    if (values.length === 0) {
        throw new Error("the median of no values");
    }

    const sorted = values.toSorted((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);

    return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** The `q` quantile (0 to 1) of values already sorted ascending, by linear interpolation. */
export const quantileOfSorted = (sorted: ReadonlyArray<number>, q: number): number => {
    if (sorted.length === 0) {
        throw new Error("the quantile of no values");
    }

    const position = Math.min(Math.max(q, 0), 1) * (sorted.length - 1);
    const below = Math.floor(position);
    const above = Math.ceil(position);

    return sorted[below] + (sorted[above] - sorted[below]) * (position - below);
};

const MODULUS = 2_147_483_647;

/**
 * A seeded generator of numbers in (0, 1): the Park-Miller generator (multiplier 48271 modulo 2^31 - 1), arithmetic only (its
 * products stay below 2^53, so they are exact). The first few draws are skipped so that neighbouring seeds do not start alike.
 */
export const seededRandom = (seed: number): (() => number) => {
    let state = (Math.abs(Math.trunc(seed)) % (MODULUS - 1)) + 1;
    const step = (): number => {
        state = (state * 48_271) % MODULUS;

        return state / MODULUS;
    };

    for (let skipped = 0; skipped < 8; skipped += 1) {
        step();
    }

    return step;
};

/** A standard normal draw from two uniform ones (Box-Muller). */
export const normal = (random: () => number): number => {
    const u = Math.max(random(), Number.MIN_VALUE);

    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
};

/** The mean of success over all task-runs of the given samples. */
export const successMean = (samples: ReadonlyArray<RunSample>): number => mean(samples.map((sample) => (sample.success ? 1 : 0)));

/** Success is no lower when the feature is not more than `points` (a fraction) below the baseline. */
export const successNoLower = (baseline: ReadonlyArray<RunSample>, feature: ReadonlyArray<RunSample>, points: number): boolean =>
    successMean(feature) >= successMean(baseline) - points - 1e-9;

const groupByTask = (samples: ReadonlyArray<RunSample>): Map<string, RunSample[]> => {
    const groups = new Map<string, RunSample[]>();

    for (const sample of samples) {
        const group = groups.get(sample.taskId);

        if (group === undefined) {
            groups.set(sample.taskId, [sample]);
        } else {
            group.push(sample);
        }
    }

    return groups;
};

/** Per task, the median of the metric over that task's runs. */
export const perTaskMedians = (samples: ReadonlyArray<RunSample>, metric: Metric): Map<string, number> => {
    const medians = new Map<string, number>();

    for (const [taskId, group] of groupByTask(samples)) {
        medians.set(taskId, median(group.map((sample) => sample[metric])));
    }

    return medians;
};

/** Per task, the success rate over that task's runs, by task id (so the order never changes what is computed from it). */
export const perTaskSuccessRates = (samples: ReadonlyArray<RunSample>): Map<string, number> => {
    const rates = new Map<string, number>();
    const groups = [...groupByTask(samples)].toSorted(([a], [b]) => a.localeCompare(b));

    for (const [taskId, group] of groups) {
        rates.set(taskId, successMean(group));
    }

    return rates;
};

export interface PairedRatios {
    ratios: { ratio: number; taskId: string }[];
    /** Tasks left out: missing from one arm, or a baseline median of zero (no ratio exists). */
    skipped: string[];
}

/** Per task, the feature arm's median over the baseline arm's median. */
export const pairedRatios = (baseline: ReadonlyArray<RunSample>, feature: ReadonlyArray<RunSample>, metric: Metric): PairedRatios => {
    const base = perTaskMedians(baseline, metric);
    const featured = perTaskMedians(feature, metric);
    const ratios: PairedRatios["ratios"] = [];
    const skipped: string[] = [];

    const ordered = [...base].toSorted(([a], [b]) => a.localeCompare(b));

    for (const [taskId, baseMedian] of ordered) {
        const featureMedian = featured.get(taskId);

        if (featureMedian === undefined || baseMedian <= 0) {
            skipped.push(taskId);
            continue;
        }

        ratios.push({ ratio: featureMedian / baseMedian, taskId });
    }

    return { ratios, skipped };
};

export interface Interval {
    high: number;
    low: number;
}

export interface BootstrapOptions {
    /** Width of the interval; the plan's is 0.8, so the ends are the 10th and 90th percentiles. */
    confidence?: number;
    resamples?: number;
    seed?: number;
}

/** A bootstrap interval of `statistic`, resampling TASKS (not runs) with replacement: the 10th and 90th percentiles of the resampled statistic. */
const bootstrapInterval = (values: ReadonlyArray<number>, statistic: (draw: ReadonlyArray<number>) => number, options: BootstrapOptions = {}): Interval => {
    const { confidence = 0.8, resamples = 2000, seed = 1 } = options;

    if (values.length === 0) {
        throw new Error("a bootstrap of no values");
    }

    const random = seededRandom(seed);
    const results: number[] = [];

    for (let round = 0; round < resamples; round += 1) {
        const draw: number[] = [];

        for (let index = 0; index < values.length; index += 1) {
            draw.push(values[Math.floor(random() * values.length)]);
        }

        results.push(statistic(draw));
    }

    results.sort((a, b) => a - b);

    const tail = (1 - confidence) / 2;

    return { high: quantileOfSorted(results, 1 - tail), low: quantileOfSorted(results, tail) };
};

/** A bootstrap interval of the median, resampling TASKS (not runs) with replacement. */
export const bootstrapMedianInterval = (values: ReadonlyArray<number>, options: BootstrapOptions = {}): Interval => bootstrapInterval(values, median, options);

/** A bootstrap interval of the mean, resampling TASKS (not runs) with replacement. */
export const bootstrapMeanInterval = (values: ReadonlyArray<number>, options: BootstrapOptions = {}): Interval => bootstrapInterval(values, mean, options);

export interface RatioSummary {
    interval: Interval;
    medianRatio: number;
    /** One minus the median ratio. */
    reduction: number;
    skipped: string[];
    tasks: number;
}

/** Turns or tokens as a REPORTED metric (S3a has no bar on them): the median paired ratio, its 80% interval and the reduction. `undefined` when no task pairs. */
export const summarizeRatio = (baseline: ReadonlyArray<RunSample>, feature: ReadonlyArray<RunSample>, metric: Metric, options: BootstrapOptions = {}): RatioSummary | undefined => {
    const { ratios, skipped } = pairedRatios(baseline, feature, metric);

    if (ratios.length === 0) {
        return undefined;
    }

    const values = ratios.map((entry) => entry.ratio);
    const medianRatio = median(values);

    return { interval: bootstrapMedianInterval(values, options), medianRatio, reduction: 1 - medianRatio, skipped, tasks: ratios.length };
};

export interface DecisionInput extends BootstrapOptions {
    /** The reduction the part must reach. Use {@link effectiveBar}: the larger of the proposal and what the set can detect. */
    bar: number;
    baseline: ReadonlyArray<RunSample>;
    feature: ReadonlyArray<RunSample>;
    metric: Metric;
    /** How far below the baseline success may be, as a fraction, and still count as no lower. */
    noLowerPoints: number;
    /** The runs success is judged on: the whole set, though `baseline` and `feature` are the tasks the bar is judged on. */
    successOver: { baseline: ReadonlyArray<RunSample>; feature: ReadonlyArray<RunSample> };
}

export interface Decision {
    bar: number;
    baselineSuccess: number;
    featureSuccess: number;
    interval: Interval;
    /** True when the part is kept: success no lower, the reduction meets the bar, and the interval's upper end is below 1. */
    kept: boolean;
    medianRatio: number;
    meetsBar: boolean;
    metric: Metric;
    /** One minus the median ratio. */
    reduction: number;
    skipped: string[];
    successNoLower: boolean;
    tasks: number;
    upperBelowOne: boolean;
}

/** Whether the observed median ratio is a reduction of at least `bar`. */
const meetsBar = (medianRatio: number, bar: number): boolean => 1 - medianRatio >= bar - 1e-9;

/** The keep test on what a comparison measured, apart from success: the reduction meets the bar AND the interval's upper end is below 1. */
export const keeps = (measured: { medianRatio: number; upper: number }, bar: number): boolean => meetsBar(measured.medianRatio, bar) && measured.upper < 1;

/** Keep or reject: rule 6, for one set of tasks and one metric. */
export const decide = (input: DecisionInput): Decision => {
    const summary = summarizeRatio(input.baseline, input.feature, input.metric, input);

    if (summary === undefined) {
        throw new Error("no task has a ratio: the arms share no task with a non-zero baseline");
    }

    const { interval, medianRatio } = summary;
    const judgedOn = input.successOver;
    const noLower = successNoLower(judgedOn.baseline, judgedOn.feature, input.noLowerPoints);

    return {
        bar: input.bar,
        baselineSuccess: successMean(judgedOn.baseline),
        featureSuccess: successMean(judgedOn.feature),
        interval,
        kept: noLower && keeps({ medianRatio, upper: interval.high }, input.bar),
        medianRatio,
        meetsBar: meetsBar(medianRatio, input.bar),
        metric: input.metric,
        reduction: summary.reduction,
        skipped: summary.skipped,
        successNoLower: noLower,
        tasks: summary.tasks,
        upperBelowOne: interval.high < 1,
    };
};

// ─── Variance and the smallest reduction a set can detect ─────────────────

const logOf = (value: number): number => Math.log(Math.max(value, 1));

const sd = (values: ReadonlyArray<number>): number => {
    if (values.length < 2) {
        return 0;
    }

    const centre = mean(values);

    return Math.sqrt(values.reduce((total, value) => total + (value - centre) ** 2, 0) / (values.length - 1));
};

/** The standard deviation of ln(value) over the values: the spread of one task's runs on the log scale the noise is measured on. */
export const logSd = (values: ReadonlyArray<number>): number => sd(values.map((value) => logOf(value)));

/** Mean number of runs per task. */
export const runsPerTaskOf = (samples: ReadonlyArray<RunSample>): number => samples.length / Math.max(groupByTask(samples).size, 1);

export interface Variance {
    /** False when no task has two runs: the noise is unmeasured, which is not the same as zero. */
    measured: boolean;
    /** The pooled within-task standard deviation of ln(metric): the run-to-run noise. */
    runNoise: number;
    /** Mean number of runs per task. */
    runsPerTask: number;
    tasks: number;
    /** The standard deviation across tasks of ln(per-task median): how unlike the tasks are. */
    taskSpread: number;
}

/** The run-to-run variance of a metric over a set, on the log scale the plan's own simulation used. */
export const varianceOf = (samples: ReadonlyArray<RunSample>, metric: Metric): Variance => {
    const groups = groupByTask(samples);
    let squares = 0;
    let freedom = 0;

    for (const group of groups.values()) {
        if (group.length < 2) {
            continue;
        }

        const logs = group.map((sample) => logOf(sample[metric]));
        const centre = mean(logs);

        squares += logs.reduce((total, value) => total + (value - centre) ** 2, 0);
        freedom += logs.length - 1;
    }

    const medians = Array.from(perTaskMedians(samples, metric).values(), (value) => logOf(value));

    return {
        measured: freedom > 0,
        runNoise: freedom === 0 ? 0 : Math.sqrt(squares / freedom),
        runsPerTask: runsPerTaskOf(samples),
        tasks: groups.size,
        taskSpread: sd(medians),
    };
};

export interface DetectParams {
    confidence: number;
    /** The share of simulated experiments in which a true reduction must be kept for it to count as detectable. */
    power: number;
    resamples: number;
    seed: number;
    simulations: number;
}

export const DEFAULT_DETECT_PARAMS: DetectParams = { confidence: 0.8, power: 0.8, resamples: 100, seed: 7, simulations: 200 };

/** The true reductions searched, from 1% to 60% in steps of one point. */
const GRID_STEP = 0.01;
const GRID_END = 0.6;

export interface DetectInput {
    /** The reduction the part must reach (the proposed bar); the keep rule is applied to it. */
    bar: number;
    /** The log-scale run noise of the set, from {@link varianceOf}. */
    runNoise: number;
    /** Runs per task in each arm. */
    runs: number;
    tasks: number;
    /** The spread of the tasks' own levels, from {@link varianceOf}. */
    taskSpread: number;
}

/** What one simulated experiment measured with no true reduction: the median paired ratio and the bootstrap interval's upper end. */
interface Experiment {
    medianRatio: number;
    upper: number;
}

/**
 * Simulated experiments with NO true reduction, seeded. Each draws every task's level from the measured task spread and every run
 * of both arms from the measured run noise (log-normal), takes each arm's per-task median, pairs them, and measures what `decide`
 * measures: the median ratio and the bootstrap interval ({@link bootstrapMedianInterval}).
 *
 * A TRUE reduction d scales every paired ratio by (1 - d), and with it the median and the interval's upper end (the resampled
 * indices do not depend on the values), so one experiment answers for every d: see {@link keptShare}.
 */
const experimentsOf = (input: DetectInput, params: DetectParams): Experiment[] => {
    const random = seededRandom(params.seed);

    return Array.from({ length: params.simulations }, (_, simulation) => {
        const ratios = Array.from({ length: input.tasks }, () => {
            const level = input.taskSpread * normal(random);
            const arm = (): number => median(Array.from({ length: input.runs }, () => Math.exp(level + input.runNoise * normal(random))));
            const base = arm();

            return arm() / base;
        });
        const interval = bootstrapMedianInterval(ratios, { confidence: params.confidence, resamples: params.resamples, seed: params.seed + 1 + simulation });

        return { medianRatio: median(ratios), upper: interval.high };
    });
};

/** The share of the experiments the keep rule keeps when the TRUE reduction is `reduction` (0 is a feature that does nothing). */
const keptShare = (experiments: ReadonlyArray<Experiment>, bar: number, reduction: number): number => {
    const scale = 1 - reduction;

    return (
        experiments.filter((experiment) => keeps({ medianRatio: scale * experiment.medianRatio, upper: scale * experiment.upper }, bar)).length /
        experiments.length
    );
};

/** How often the plan's keep rule keeps a part whose TRUE reduction is `reduction`, on a set with this noise. */
export const keptRate = (input: DetectInput, reduction: number, params: DetectParams = DEFAULT_DETECT_PARAMS): number =>
    keptShare(experimentsOf(input, params), input.bar, reduction);

/**
 * The smallest TRUE reduction of the metric (searched from 1% to 60% in steps of a point) that the plan's own keep rule keeps in
 * at least `power` of simulated experiments, or `null` when none does: the set cannot detect it. The rule is the one `decide`
 * applies (the observed median paired-ratio reduction meets `bar` AND the 80% bootstrap interval's upper end is below 1), through
 * the same `keeps` and `bootstrapMedianInterval`; see {@link experimentsOf} for the seeded simulation from the run noise and task
 * spread S0 measured for the set.
 *
 * The power is against the PROPOSED bar. The plan raises the bar to this value when it is larger (see {@link effectiveBar}), and
 * at a raised bar a true effect of exactly the bar is kept only about half the time (the observed reduction falls short of it
 * half the time): a feature needs a true effect clearly above a raised bar to be kept reliably.
 */
export const smallestDetectableReduction = (input: DetectInput, params: DetectParams = DEFAULT_DETECT_PARAMS): number | null => {
    if (input.tasks < 1 || input.runs < 1) {
        return null;
    }

    const experiments = experimentsOf(input, params);

    for (let step = 1; step * GRID_STEP <= GRID_END + 1e-9; step += 1) {
        const reduction = Math.round(step * GRID_STEP * 100) / 100;

        if (keptShare(experiments, input.bar, reduction) >= params.power) {
            return reduction;
        }
    }

    return null;
};

/** The bar to use: the larger of the proposal and what the set can detect, fixed before any feature is run. `null` when the set cannot detect. */
export const effectiveBar = (proposed: number, detectable: number | null): number | null => (detectable === null ? null : Math.max(proposed, detectable));

// ─── S3a's statistic: the paired success difference on the long-session tasks ──────────────────────────────

export interface TaskGain {
    /** The baseline arm's success rate on this task, over its own runs. */
    baseline: number;
    /** Feature minus baseline. */
    difference: number;
    feature: number;
    taskId: string;
}

export interface PairedGains {
    gains: TaskGain[];
    /** Tasks left out: one of the arms has no run of them, so there is nothing to pair. */
    skipped: string[];
}

/**
 * Per task, the feature arm's success rate minus the baseline arm's, each over that arm's own runs of the task (five in the plan; fewer where a
 * run never started). A task one arm has no run of is left out and listed: a task is paired with itself, never with the other tasks' average.
 */
export const pairedSuccessDifferences = (baseline: ReadonlyArray<RunSample>, feature: ReadonlyArray<RunSample>): PairedGains => {
    const base = perTaskSuccessRates(baseline);
    const featured = perTaskSuccessRates(feature);
    const ids = [...new Set([...base.keys(), ...featured.keys()])].toSorted((a, b) => a.localeCompare(b));
    const gains: TaskGain[] = [];
    const skipped: string[] = [];

    for (const taskId of ids) {
        const baseRate = base.get(taskId);
        const featureRate = featured.get(taskId);

        if (baseRate === undefined || featureRate === undefined) {
            skipped.push(taskId);
            continue;
        }

        gains.push({ baseline: baseRate, difference: featureRate - baseRate, feature: featureRate, taskId });
    }

    return { gains, skipped };
};

/** The mean difference meets the bar (as a fraction, with float slack). */
const gainMeetsBar = (difference: number, bar: number): boolean => difference >= bar - 1e-9;

/** The interval's lower end is above 0: the part cannot be one that does nothing. */
const gainLowerAboveZero = (low: number): boolean => low > 1e-9;

/** The keep test on what S3a's comparison measured, apart from "no lower": the mean difference meets the bar AND the interval's lower end is above 0. */
export const keepsGain = (measured: { difference: number; low: number }, bar: number): boolean => gainMeetsBar(measured.difference, bar) && gainLowerAboveZero(measured.low);

export interface GainDecisionInput extends BootstrapOptions {
    /** The success difference the part must reach, as a fraction (0.2 is 20 points): the larger of the proposal and what the set can detect ({@link effectiveBar}). */
    bar: number;
    /** The long-session tasks' runs of each arm. */
    baseline: ReadonlyArray<RunSample>;
    feature: ReadonlyArray<RunSample>;
    /** How far below the baseline whole-set success may be, as a fraction, and still count as no lower. */
    noLowerPoints: number;
    /** The whole set's runs, where "success no lower" is judged. */
    successOver: { baseline: ReadonlyArray<RunSample>; feature: ReadonlyArray<RunSample> };
}

export interface GainDecision {
    bar: number;
    baselineSuccess: number;
    /** The mean over tasks of the per-task paired difference. */
    difference: number;
    featureSuccess: number;
    interval: Interval;
    kept: boolean;
    /** The interval's lower end is above 0. */
    lowerAboveZero: boolean;
    meetsBar: boolean;
    perTask: TaskGain[];
    skipped: string[];
    successNoLower: boolean;
    tasks: number;
}

/**
 * Keep or reject S3a (rule 6's one success bar on a subset): the paired success difference per task over its runs, the mean over tasks, an 80%
 * bootstrap interval of that mean over tasks; kept when success on the whole set is no lower, the difference meets the bar AND the interval's lower
 * end is above 0, so a part that does nothing cannot pass. Directional on so few tasks: always shown with its interval.
 */
export const decideSuccessGain = (input: GainDecisionInput): GainDecision => {
    const { gains, skipped } = pairedSuccessDifferences(input.baseline, input.feature);

    if (gains.length === 0) {
        throw new Error("no task has runs in both arms: nothing to pair");
    }

    const differences = gains.map((entry) => entry.difference);
    const difference = mean(differences);
    const interval = bootstrapMeanInterval(differences, input);
    const noLower = successNoLower(input.successOver.baseline, input.successOver.feature, input.noLowerPoints);

    return {
        bar: input.bar,
        baselineSuccess: successMean(input.successOver.baseline),
        difference,
        featureSuccess: successMean(input.successOver.feature),
        interval,
        kept: noLower && keepsGain({ difference, low: interval.low }, input.bar),
        lowerAboveZero: gainLowerAboveZero(interval.low),
        meetsBar: gainMeetsBar(difference, input.bar),
        perTask: gains,
        skipped,
        successNoLower: noLower,
        tasks: gains.length,
    };
};

// ─── The smallest success difference these tasks detect ────────────────────────────────────────────────────

export interface GainDetectInput {
    /** The success difference the part must reach (the proposed bar, 0.2); the keep rule is applied to it. */
    bar: number;
    /** The baseline arm's measured success rate per task: the only thing read of the baseline, so the bar is fixed before any feature runs. */
    baselineRates: ReadonlyArray<number>;
    /** Runs per task in each arm. */
    runs: number;
}

/** The true differences searched, from 1 point to 100 in steps of one. */
const GAIN_STEP = 0.01;

interface GainDraws {
    /** Per simulation, per task: one uniform per run for each arm. The feature's are thresholded at the baseline rate plus the true difference. */
    baseline: number[][][];
    feature: number[][][];
}

/**
 * Seeded draws shared by every true difference tried, so a larger true difference never keeps LESS often (the feature arm's successes only grow as the
 * threshold rises, the baseline's do not move): the search below is monotone, not noisy.
 */
const gainDraws = (input: GainDetectInput, params: DetectParams): GainDraws => {
    const random = seededRandom(params.seed);
    const arm = (): number[][][] => Array.from({ length: params.simulations }, () => input.baselineRates.map(() => Array.from({ length: input.runs }, () => random())));
    const baseline = arm();
    const feature = arm();

    return { baseline, feature };
};

/** The share of simulated experiments the keep rule keeps when every task's TRUE success rises by `gain`, a rate clipped at 1 (a task the baseline never fails cannot gain). */
const gainKeptShare = (input: GainDetectInput, draws: GainDraws, params: DetectParams, gain: number): number => {
    let kept = 0;

    for (let simulation = 0; simulation < params.simulations; simulation += 1) {
        const differences = input.baselineRates.map((rate, task) => {
            const successes = (uniforms: ReadonlyArray<number>, threshold: number): number => uniforms.filter((value) => value < threshold).length;
            const base = successes(draws.baseline[simulation][task], rate);
            const featured = successes(draws.feature[simulation][task], Math.min(1, rate + gain));

            return (featured - base) / input.runs;
        });
        const interval = bootstrapMeanInterval(differences, { confidence: params.confidence, resamples: params.resamples, seed: params.seed + 1 + simulation });

        if (keepsGain({ difference: mean(differences), low: interval.low }, input.bar)) {
            kept += 1;
        }
    }

    return kept / params.simulations;
};

/** The mean over tasks of what a nominal rise of `gain` really adds once a rate cannot pass 1: the unit the bar is in (the observed mean difference). */
export const realisedGain = (baselineRates: ReadonlyArray<number>, gain: number): number => mean(baselineRates.map((rate) => Math.min(1, rate + gain) - rate));

/** How often the keep rule keeps a part whose TRUE success rises by a nominal `gain` on every task (clipped at 1), on tasks with these baseline rates. */
export const gainKeptRate = (input: GainDetectInput, gain: number, params: DetectParams = DEFAULT_DETECT_PARAMS): number =>
    gainKeptShare(input, gainDraws(input, params), params, gain);

/**
 * The smallest TRUE success difference that S3a's own keep rule keeps in at least `power` of simulated experiments, or `null` when none does (the
 * baseline already succeeds on every task: there is no room to gain). The rise is searched from 1 to 100 points in steps of a point; what is RETURNED is
 * the mean over tasks of what that rise really adds ({@link realisedGain}), because a rate cannot pass 1 and the bar is held to the observed MEAN
 * difference: with rates all alike the two are the same number, with mixed rates the mean is the smaller. Rule 6's definition, for this statistic: each task's baseline runs are Bernoulli at the rate the baseline MEASURED, the feature's at that rate plus the true difference
 * (clipped at 1), each arm with the runs the baseline had, then the observed mean paired difference must meet the PROPOSED bar and the 80% bootstrap
 * interval's lower end must be above 0, through the same `keepsGain` and `bootstrapMeanInterval` that {@link decideSuccessGain} uses.
 *
 * As for a reduction, the power is against the PROPOSED bar, so the answer is never below it by much, and the plan raises the bar to this value when
 * it is larger: a raised bar keeps a feature of exactly that size only about half the time.
 */
export const smallestDetectableGain = (input: GainDetectInput, params: DetectParams = DEFAULT_DETECT_PARAMS): number | null => {
    if (input.baselineRates.length === 0 || input.runs < 1) {
        return null;
    }

    const draws = gainDraws(input, params);

    for (let step = 1; step * GAIN_STEP <= 1 + 1e-9; step += 1) {
        const gain = Math.round(step * GAIN_STEP * 100) / 100;

        if (gainKeptShare(input, draws, params, gain) >= params.power) {
            return realisedGain(input.baselineRates, gain);
        }
    }

    return null;
};
