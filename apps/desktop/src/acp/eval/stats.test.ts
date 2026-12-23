import { describe, expect, it } from "vitest";

import { canGate, NO_LOWER_POINTS } from "./policy";
import type { DecisionInput, DetectInput, RunSample } from "./stats";
import {
    bootstrapMedianInterval,
    decide,
    effectiveBar,
    keptRate,
    mean,
    median,
    normal,
    pairedRatios,
    perTaskMedians,
    quantileOfSorted,
    seededRandom,
    smallestDetectableReduction,
    successGain,
    successMean,
    successNoLower,
    varianceOf,
} from "./stats";
import { required } from "./test-support";

/** `decide` as the eval calls it: success judged on the arms it is given, unless a wider set is named. */
const decided = (input: Omit<DecisionInput, "noLowerPoints" | "successOver"> & { successOver?: DecisionInput["successOver"] }) =>
    decide({ noLowerPoints: NO_LOWER_POINTS, successOver: { baseline: input.baseline, feature: input.feature }, ...input });

const sample = (taskId: string, turns: number, success = true, tokens = turns * 100): RunSample => {
    return { success, taskId, tokens, turns };
};

/** `n` tasks, five runs each; `turnsOf(task, run)` gives the turns of a run. */
const arm = (n: number, turnsOf: (task: number, run: number) => number, success: (task: number, run: number) => boolean = () => true): RunSample[] =>
    Array.from({ length: n }, (_, task) =>
        Array.from({ length: 5 }, (_unused, run) => sample(`t${String(task).padStart(2, "0")}`, turnsOf(task, run), success(task, run))),
    ).flat();

describe("the basics", () => {
    it("takes means, medians and quantiles", () => {
        expect(mean([1, 2, 3, 4])).toBe(2.5);
        expect(median([3, 1, 2])).toBe(2);
        expect(median([4, 1, 3, 2])).toBe(2.5);
        expect(quantileOfSorted([1, 2, 3, 4, 5], 0.5)).toBe(3);
        expect(quantileOfSorted([0, 10], 0.25)).toBe(2.5);
        expect(() => median([])).toThrow();
    });

    it("draws the same numbers from the same seed, and others from another", () => {
        const first = seededRandom(5);
        const second = seededRandom(5);
        const a = [first(), first(), first()];

        expect(a).toEqual([second(), second(), second()]);
        expect(a.every((value) => value >= 0 && value < 1)).toBe(true);
        expect(seededRandom(6)()).not.toBe(a[0]);
    });
});

describe("success", () => {
    it("is the mean over all task-runs", () => {
        expect(successMean([sample("a", 1, true), sample("a", 1, false), sample("b", 1, true), sample("b", 1, true)])).toBe(0.75);
    });

    it("is no lower while the feature is not more than 5 points below the baseline", () => {
        const make = (successes: number): RunSample[] => Array.from({ length: 100 }, (_, index) => sample(`t${String(index % 20)}`, 1, index < successes));

        expect(successNoLower(make(80), make(75), 0.05)).toBe(true);
        expect(successNoLower(make(80), make(74), 0.05)).toBe(false);
        expect(successNoLower(make(80), make(90), 0.05)).toBe(true);
        expect(successGain(make(40), make(60))).toBeCloseTo(0.2);
    });
});

describe("paired ratios", () => {
    it("takes the median per task, then feature over baseline", () => {
        const baseline = [...[10, 10, 30, 10, 10].map((turns) => sample("a", turns)), ...[20, 40, 20, 20, 20].map((turns) => sample("b", turns))];
        const feature = [...[5, 5, 5, 100, 5].map((turns) => sample("a", turns)), ...[10, 10, 10, 10, 10].map((turns) => sample("b", turns))];

        expect([...perTaskMedians(baseline, "turns")]).toEqual([
            ["a", 10],
            ["b", 20],
        ]);

        const { ratios, skipped } = pairedRatios(baseline, feature, "turns");

        expect(ratios).toEqual([
            { ratio: 0.5, taskId: "a" },
            { ratio: 0.5, taskId: "b" },
        ]);
        expect(skipped).toEqual([]);
    });

    it("leaves out a task the feature arm lacks, or whose baseline median is zero", () => {
        const baseline = [sample("a", 10), sample("b", 10), sample("c", 0, true, 0)];
        const feature = [sample("a", 5), sample("c", 5)];
        const { ratios, skipped } = pairedRatios(baseline, feature, "turns");

        expect(ratios.map((entry) => entry.taskId)).toEqual(["a"]);
        expect(skipped).toEqual(["b", "c"]);
    });
});

describe("the bootstrap interval", () => {
    it("is seeded, ordered, and a point when every value is the same", () => {
        const values = [0.4, 0.6, 0.5, 0.9, 0.3, 0.7];
        const first = bootstrapMedianInterval(values, { seed: 3 });

        expect(bootstrapMedianInterval(values, { seed: 3 })).toEqual(first);
        expect(first.low).toBeLessThanOrEqual(first.high);
        expect(first.low).toBeGreaterThanOrEqual(0.3);
        expect(first.high).toBeLessThanOrEqual(0.9);
        expect(bootstrapMedianInterval([0.5, 0.5, 0.5])).toEqual({ high: 0.5, low: 0.5 });
    });
});

describe("keep or reject", () => {
    // Ten tasks, five runs each, a little noise; the feature arm uses `scale` of the baseline's turns.
    const noisy = (task: number, run: number): number => 20 + task * 3 + ((run * 7 + task) % 5);

    it("keeps a part that reduces turns by half with success no lower", () => {
        const decision = decided({ bar: 0.1, baseline: arm(10, noisy), feature: arm(10, (task, run) => noisy(task, run) * 0.5), metric: "turns" });

        expect(decision.kept).toBe(true);
        expect(decision.reduction).toBeCloseTo(0.5, 1);
        expect(decision.interval.high).toBeLessThan(1);
        expect(decision.tasks).toBe(10);
    });

    it("rejects a part that does nothing: the interval's upper end is not below 1", () => {
        const decision = decided({ bar: 0, baseline: arm(10, noisy), feature: arm(10, noisy), metric: "turns" });

        expect(decision.medianRatio).toBe(1);
        expect(decision.upperBelowOne).toBe(false);
        expect(decision.kept).toBe(false);
    });

    it("rejects a reduction below the bar, though the interval excludes 1", () => {
        const decision = decided({ bar: 0.3, baseline: arm(10, noisy), feature: arm(10, (task, run) => noisy(task, run) * 0.8), metric: "turns" });

        expect(decision.upperBelowOne).toBe(true);
        expect(decision.meetsBar).toBe(false);
        expect(decision.kept).toBe(false);
    });

    it("rejects a big reduction that costs more than 5 points of success", () => {
        const decision = decided({
            bar: 0.1,
            baseline: arm(10, noisy),
            feature: arm(
                10,
                (task, run) => noisy(task, run) * 0.5,
                (task, run) => run !== 0 || task % 2 === 0,
            ),
            metric: "turns",
        });

        expect(decision.featureSuccess).toBeLessThan(decision.baselineSuccess - 0.05);
        expect(decision.successNoLower).toBe(false);
        expect(decision.kept).toBe(false);
    });

    it("reads tokens as it reads turns", () => {
        const decision = decided({ bar: 0.1, baseline: arm(10, noisy), feature: arm(10, (task, run) => noisy(task, run) * 0.6), metric: "tokens" });

        expect(decision.metric).toBe("tokens");
        expect(decision.reduction).toBeCloseTo(0.4, 1);
        expect(decision.kept).toBe(true);
    });

    it("judges success on the wider set when told to, and on the tasks of the bar when not", () => {
        const scaled = (task: number, run: number): number => noisy(task, run) * 0.5;
        const dropped = arm(10, scaled, (task, run) => run !== 0 || task % 2 === 0);
        const wholeSet = { baseline: arm(10, noisy), feature: arm(10, noisy) };

        expect(decided({ bar: 0.1, baseline: arm(10, noisy), feature: dropped, metric: "turns" }).kept).toBe(false);

        const wider = decided({ bar: 0.1, baseline: arm(10, noisy), feature: dropped, metric: "turns", successOver: wholeSet });

        expect(wider.successNoLower).toBe(true);
        expect(wider.kept).toBe(true);
        expect(wider.featureSuccess).toBeCloseTo(1);
    });

    it("fails loudly when the arms share nothing to compare", () => {
        expect(() => decided({ bar: 0.1, baseline: [sample("a", 5)], feature: [sample("b", 5)], metric: "turns" })).toThrow("no task has a ratio");
    });
});

describe("variance and the smallest detectable reduction", () => {
    it("measures the run noise on the log scale, pooled within tasks", () => {
        const samples = [sample("a", 1), sample("a", Math.E), sample("b", 7), sample("b", 7)];
        const variance = varianceOf(samples, "turns");

        // ln 1 = 0 and ln e = 1: variance 0.5 for task a, 0 for task b; pooled over (1 + 1) degrees of freedom.
        expect(variance.runNoise).toBeCloseTo(Math.sqrt(0.25), 10);
        expect(variance.tasks).toBe(2);
        expect(variance.runsPerTask).toBe(2);
        expect(variance.taskSpread).toBeGreaterThan(0);
        expect(varianceOf([sample("a", 5), sample("a", 5)], "turns").runNoise).toBe(0);
    });

    it("says the noise is unmeasured when no task was run twice, instead of reading it as zero", () => {
        expect(varianceOf([sample("a", 5), sample("b", 7)], "turns")).toMatchObject({ measured: false, runNoise: 0 });
        expect(varianceOf([sample("a", 5), sample("a", 5)], "turns")).toMatchObject({ measured: true, runNoise: 0 });
    });

    const quick = { confidence: 0.8, power: 0.8, resamples: 60, seed: 11, simulations: 120 };
    const detect = (overrides: Partial<DetectInput> = {}): DetectInput => {
        return { bar: 0.1, runNoise: 0.3, runs: 5, tasks: 20, taskSpread: 0.6, ...overrides };
    };
    /** A set that cannot detect at all is the hardest of all to detect with. */
    const rank = (value: number | null): number => value ?? Infinity;

    it("with no noise asks for exactly what the bar asks for, on a grid of points, and is repeatable", () => {
        const quiet = detect({ runNoise: 0, tasks: 10, taskSpread: 0 });

        expect(smallestDetectableReduction(quiet, quick)).toBeCloseTo(0.1);
        expect(smallestDetectableReduction({ ...quiet, bar: 0 }, quick)).toBeCloseTo(0.01);
        expect(smallestDetectableReduction(detect(), quick)).toBe(smallestDetectableReduction(detect(), quick));
        expect(smallestDetectableReduction(detect({ runNoise: 0.2 }), quick) ?? 0).toBeGreaterThanOrEqual(0.1);
    });

    it("reports a larger smallest detectable reduction for a set with large noise than for a quiet one", () => {
        const quiet = smallestDetectableReduction(detect({ runNoise: 0.15 }), quick);
        const noisy = smallestDetectableReduction(detect({ runNoise: 0.7 }), quick);

        expect(quiet).not.toBeNull();
        expect(rank(noisy)).toBeGreaterThan(rank(quiet));
    });

    it("needs a bigger reduction with fewer tasks or fewer runs", () => {
        const base = rank(smallestDetectableReduction(detect({ tasks: 30 }), quick));
        const fewTasks = rank(smallestDetectableReduction(detect({ tasks: 4 }), quick));
        const fewRuns = rank(smallestDetectableReduction(detect({ runs: 1, tasks: 30 }), quick));

        expect(base).toBeLessThan(0.5);
        expect(fewTasks).toBeGreaterThan(base);
        expect(fewRuns).toBeGreaterThan(base);
    });

    it("says null, cannot detect, when no reduction up to 60% is kept often enough, or there is no pair to compare", () => {
        expect(smallestDetectableReduction(detect({ runNoise: 2, tasks: 4 }), quick)).toBeNull();
        expect(smallestDetectableReduction(detect({ tasks: 0 }), quick)).toBeNull();
        expect(canGate(null)).toBe(false);
        expect(canGate(0.5)).toBe(true);
        expect(canGate(0.51)).toBe(false);
    });

    it("keeps the reduction it reports at least 80% of the time", () => {
        const input = detect({ tasks: 36 });
        const found = smallestDetectableReduction(input, quick);

        expect(found).not.toBeNull();
        expect(keptRate(input, found ?? 0, quick)).toBeGreaterThanOrEqual(0.8);
        expect(keptRate(input, (found ?? 0) - 0.01, quick)).toBeLessThan(0.8);
    });

    it("keeps a feature that does nothing less than 20% of the time, with a bar or without one", () => {
        for (const bar of [0.1, 0]) {
            expect(keptRate(detect({ bar, runNoise: 0.5, tasks: 36 }), 0, quick)).toBeLessThan(0.2);
        }
    });

    it("keeps a true effect equal to a RAISED bar only about half the time: the 80% is against the proposed bar", () => {
        const input = detect({ runNoise: 0.4, tasks: 12 });
        const found = required(smallestDetectableReduction(input, quick), "a detectable reduction");

        expect(found).toBeGreaterThan(input.bar);
        // Power against the proposed bar, as defined.
        expect(keptRate(input, found, quick)).toBeGreaterThanOrEqual(0.8);
        // Once the plan raises the bar to that value, a feature at exactly the bar is on the knife-edge: its observed reduction falls
        // short of the bar about half the time.
        const raised = keptRate({ ...input, bar: found }, found, quick);

        expect(raised).toBeGreaterThan(0.3);
        expect(raised).toBeLessThan(0.65);
    });

    it("agrees with `decide`: arms built at the reported reduction are kept in most seeds, and arms with no change are not", () => {
        const input = detect({ runNoise: 0.3, tasks: 12 });
        const found = required(smallestDetectableReduction(input, quick), "a detectable reduction");
        const trials = 150;
        const keptShare = (reduction: number): number => {
            let kept = 0;

            for (let trial = 1; trial <= trials; trial += 1) {
                const random = seededRandom(1000 + trial);
                const baseline: RunSample[] = [];
                const feature: RunSample[] = [];

                for (let task = 0; task < input.tasks; task += 1) {
                    const level = input.taskSpread * normal(random);

                    for (let run = 0; run < input.runs; run += 1) {
                        const base = Math.exp(level + input.runNoise * normal(random));
                        const changed = (1 - reduction) * Math.exp(level + input.runNoise * normal(random));

                        baseline.push(sample(`t${String(task)}`, base));
                        feature.push(sample(`t${String(task)}`, changed));
                    }
                }

                if (decided({ bar: input.bar, baseline, feature, metric: "turns", resamples: quick.resamples, seed: trial }).kept) {
                    kept += 1;
                }
            }

            return kept / trials;
        };

        // The simulation says 80% at `found`; 150 trials of a coin that lands 80% of the time fall below 0.72 about 1 time in 50.
        expect(keptShare(found)).toBeGreaterThanOrEqual(0.72);
        expect(keptShare(0)).toBeLessThan(0.2);
    });

    it("sets the bar to the larger of the proposal and what the set detects, and to nothing when it detects nothing", () => {
        expect(effectiveBar(0.1, 0.25)).toBeCloseTo(0.25);
        expect(effectiveBar(0.3, 0.05)).toBeCloseTo(0.3);
        expect(effectiveBar(0.3, null)).toBeNull();
    });
});
