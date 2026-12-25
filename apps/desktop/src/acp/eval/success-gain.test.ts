/**
 * S3a's statistic (plan 046, S3a): the paired success difference on the long-session tasks, the mean over tasks, an 80% bootstrap interval over
 * tasks, kept when the difference meets the bar AND the interval's lower end is above 0; and S0's detectability simulation for it.
 *
 * Each test names what a wrong implementation would get wrong: the mean taken as a median, runs pooled instead of paired per task, the
 * lower-end rule dropped, an unseeded bootstrap, a bar that is not met by exactly its own size.
 */
import { describe, expect, it } from "vitest";

import { NO_LOWER_POINTS } from "./policy";
import type { DetectParams, GainDecisionInput, RunSample } from "./stats";
import {
    bootstrapMeanInterval,
    bootstrapMedianInterval,
    decideSuccessGain,
    effectiveBar,
    gainKeptRate,
    keepsGain,
    pairedSuccessDifferences,
    perTaskSuccessRates,
    realisedGain,
    smallestDetectableGain,
    summarizeRatio,
} from "./stats";

/** Runs of one task whose outcomes are `outcomes` (true is a success). */
const runs = (taskId: string, outcomes: ReadonlyArray<boolean>, turns = 10): RunSample[] =>
    outcomes.map((success) => {
        return { success, taskId, tokens: turns * 100, turns };
    });

/** `successes` of five runs. */
const of5 = (taskId: string, successes: number, turns = 10): RunSample[] => runs(taskId, Array.from({ length: 5 }, (_, index) => index < successes), turns);

/** One task per entry of `counts`, five runs each, `counts[i]` of them a success. */
const arm = (counts: ReadonlyArray<number>, turns = 10): RunSample[] => counts.flatMap((successes, index) => of5(`t${String(index)}`, successes, turns));

const decided = (baseline: RunSample[], feature: RunSample[], extra: Partial<GainDecisionInput> = {}) =>
    decideSuccessGain({ bar: 0.2, baseline, feature, noLowerPoints: NO_LOWER_POINTS, successOver: { baseline, feature }, ...extra });

const quick: DetectParams = { confidence: 0.8, power: 0.8, resamples: 60, seed: 7, simulations: 80 };

describe("the success rate per task", () => {
    it("is by task id, so the order the runs arrive in never changes what is computed from it", () => {
        const samples = [...of5("b", 4), ...of5("a", 1), ...of5("c", 5)];
        const forward = perTaskSuccessRates(samples);
        const backward = perTaskSuccessRates(samples.toReversed());

        expect([...forward]).toEqual([
            ["a", 0.2],
            ["b", 0.8],
            ["c", 1],
        ]);
        expect([...backward]).toEqual([...forward]);
        expect(perTaskSuccessRates([]).size).toBe(0);
    });
});

describe("the paired success difference", () => {
    it("is per task, over each arm's own runs, then the mean over tasks (not the pooled difference of all runs)", () => {
        // t1: baseline 0 of 5, feature 1 of 1. t2: baseline 5 of 5, feature 4 of 5. Per task +1 and -0.2, mean 0.4. Pooled the arms read 5/10 and 5/6: 0.333.
        const baseline = [...runs("t1", [false, false, false, false, false]), ...runs("t2", [true, true, true, true, true])];
        const feature = [...runs("t1", [true]), ...runs("t2", [true, true, true, true, false])];
        const result = decided(baseline, feature);

        expect(result.perTask.map((entry) => entry.difference)).toEqual([1, expect.closeTo(-0.2, 9)]);
        expect(result.difference).toBeCloseTo(0.4, 9);
    });

    it("pairs a task with itself: a task one arm has no run of is left out and listed, never averaged in", () => {
        const baseline = [...of5("a", 0), ...of5("only-baseline", 5)];
        const feature = [...of5("a", 5), ...of5("only-feature", 0)];
        const { gains, skipped } = pairedSuccessDifferences(baseline, feature);

        expect(gains.map((entry) => entry.taskId)).toEqual(["a"]);
        expect(skipped).toEqual(["only-baseline", "only-feature"]);
        expect(decided(baseline, feature).skipped).toEqual(["only-baseline", "only-feature"]);
    });

    it("throws when no task has runs in both arms", () => {
        expect(() => decided(of5("a", 1), of5("b", 1))).toThrow("nothing to pair");
    });
});

describe("the keep rule", () => {
    it("takes the MEAN over tasks, not the median: one task that gains everything is a mean of 0.25 on four tasks", () => {
        const result = decided(arm([0, 0, 0, 0]), arm([5, 0, 0, 0]));

        expect(result.difference).toBeCloseTo(0.25, 9);
        // A median would read 0 and fail the bar for a different reason; the mean meets it.
        expect(result.meetsBar).toBe(true);
    });

    it("needs the interval's lower end above 0: a gain on one task of four meets the bar but is not kept", () => {
        const result = decided(arm([0, 0, 0, 0]), arm([5, 0, 0, 0]));

        // A resample of four tasks leaves the gaining one out about a third of the time, so the 10th percentile is 0.
        expect(result.interval.low).toBe(0);
        expect(result.lowerAboveZero).toBe(false);
        expect(result.meetsBar).toBe(true);
        expect(result.kept).toBe(false);
    });

    it("keeps a gain every task shows: the difference meets the bar and the lower end is above 0", () => {
        const result = decided(arm([1, 2, 1, 0]), arm([4, 5, 4, 3]));

        expect(result.difference).toBeCloseTo(0.6, 9);
        expect(result.interval.low).toBeGreaterThan(0);
        expect(result.kept).toBe(true);
    });

    it("reads the interval of the MEAN: three tasks of five gain and two do not, and it is still kept (a median's interval would reach 0)", () => {
        const result = decided(arm([0, 0, 0, 0, 0]), arm([3, 3, 3, 0, 0]));

        expect(result.difference).toBeCloseTo(0.36, 9);
        expect(result.interval.low).toBeGreaterThan(0);
        expect(result.kept).toBe(true);
    });

    it("rejects a gain below the bar even when every task shows one", () => {
        const result = decided(arm([1, 1, 1, 1]), arm([2, 2, 2, 2]));

        expect(result.difference).toBeCloseTo(0.2, 9);
        // Exactly the bar is met (the comparison is >=, with float slack), one run fewer is not.
        expect(result.kept).toBe(true);
        expect(decided(arm([1, 1, 1, 1]), arm([2, 2, 2, 1])).difference).toBeLessThan(0.2);
        expect(decided(arm([1, 1, 1, 1]), arm([2, 2, 2, 1])).meetsBar).toBe(false);
        expect(decided(arm([1, 1, 1, 1]), arm([2, 2, 2, 1])).lowerAboveZero).toBe(true);
        expect(decided(arm([1, 1, 1, 1]), arm([2, 2, 2, 1])).kept).toBe(false);
    });

    it("is not kept when success on the WHOLE set is lower, whatever the long-session tasks gain", () => {
        const long = arm([0, 0, 0, 0]);
        const gained = arm([5, 5, 5, 5]);
        const rest = (successes: number): RunSample[] => Array.from({ length: 16 }, (_, index) => of5(`r${String(index)}`, successes)).flat();
        // The long tasks gain 100 points, but the rest of the set falls from 5/5 to 1/5 per task: the whole set ends far below the baseline's.
        const result = decided(long, gained, { successOver: { baseline: [...long, ...rest(5)], feature: [...gained, ...rest(1)] } });

        expect(result.difference).toBe(1);
        expect(result.successNoLower).toBe(false);
        expect(result.kept).toBe(false);
        // The same gain with the rest of the set unchanged is kept.
        expect(decided(long, gained, { successOver: { baseline: [...long, ...rest(5)], feature: [...gained, ...rest(5)] } }).kept).toBe(true);
    });

    it("never keeps a feature that does nothing: every difference zero gives a zero interval, even against a bar of zero", () => {
        const result = decided(arm([2, 3, 1, 4]), arm([2, 3, 1, 4]), { bar: 0 });

        expect(result.difference).toBe(0);
        expect(result.interval).toEqual({ high: 0, low: 0 });
        expect(result.kept).toBe(false);
    });

    it("reads a single task, whose interval is the point itself (directional only)", () => {
        const gain = decided(arm([1]), arm([4]));

        expect(gain.tasks).toBe(1);
        expect(gain.interval).toEqual({ high: gain.difference, low: gain.difference });
        expect(gain.kept).toBe(true);
        expect(decided(arm([1]), arm([1])).kept).toBe(false);
        expect(decided(arm([4]), arm([1])).kept).toBe(false);
    });

    it("treats ties as one value: tasks with the same difference give that difference as the whole interval", () => {
        const result = decided(arm([1, 1, 1, 1, 1, 1]), arm([3, 3, 3, 3, 3, 3]));

        expect(result.interval.low).toBeCloseTo(0.4, 9);
        expect(result.interval.high).toBeCloseTo(0.4, 9);
        expect(result.perTask).toHaveLength(6);
    });

    it("uses each arm's own runs when one task has fewer (a run that never started)", () => {
        const baseline = [...runs("a", [false, false, false, false, false]), ...runs("b", [false, false, false, false, false])];
        const feature = [...runs("a", [true, true]), ...runs("b", [true, true, true, true, true])];
        const result = decided(baseline, feature);

        expect(result.perTask.map((entry) => entry.feature)).toEqual([1, 1]);
        expect(result.difference).toBe(1);
    });

    it("keepsGain is the two conditions and nothing else", () => {
        expect(keepsGain({ difference: 0.2, low: 0.01 }, 0.2)).toBe(true);
        expect(keepsGain({ difference: 0.19, low: 0.1 }, 0.2)).toBe(false);
        expect(keepsGain({ difference: 0.5, low: 0 }, 0.2)).toBe(false);
        expect(keepsGain({ difference: 0.5, low: -0.1 }, 0.2)).toBe(false);
    });
});

describe("the bootstrap", () => {
    const values = [1, 0, 0.2, 0.6, 0.4, 0.2, 0.8];

    it("is the same for the same seed and moves with another", () => {
        const first = bootstrapMeanInterval(values, { resamples: 500, seed: 3 });

        expect(bootstrapMeanInterval(values, { resamples: 500, seed: 3 })).toEqual(first);
        // Percentiles of a few discrete means can coincide for two seeds; across several they do not all.
        const bySeed = [1, 2, 3, 4, 5].map((seed) => JSON.stringify(bootstrapMeanInterval(values, { resamples: 30, seed })));

        expect(new Set(bySeed).size).toBeGreaterThan(1);

        const again = (seed: number) => decided(arm([0, 1, 0, 2]), arm([2, 4, 1, 5]), { resamples: 30, seed }).interval;

        expect(again(9)).toEqual(again(9));
        expect(new Set([1, 2, 3, 4, 5].map((seed) => JSON.stringify(again(seed)))).size).toBeGreaterThan(1);
    });

    it("resamples tasks and reads the 10th and 90th percentiles of the MEAN, not the median", () => {
        const spread = bootstrapMeanInterval([0, 0, 0, 0, 1], { resamples: 2000, seed: 1 });
        const middle = bootstrapMedianInterval([0, 0, 0, 0, 1], { resamples: 2000, seed: 1 });

        // A resample of five draws has two or more ones about a quarter of the time, so its mean reaches 0.4 at the 90th percentile; its median is 0 until three.
        expect(spread.high).toBeCloseTo(0.4, 9);
        expect(middle.high).toBe(0);
        expect(spread.low).toBeGreaterThanOrEqual(0);
        expect(spread.high).toBeLessThanOrEqual(1);
    });

    it("is of no values: an error, not a number", () => {
        expect(() => bootstrapMeanInterval([])).toThrow("no values");
    });
});

describe("turns and tokens, reported", () => {
    it("gives the median paired ratio and its interval, and nothing for tasks that do not pair", () => {
        const summary = summarizeRatio(arm([1, 1, 1], 20), arm([1, 1, 1], 10), "turns", { resamples: 200 });

        expect(summary?.medianRatio).toBeCloseTo(0.5, 9);
        expect(summary?.reduction).toBeCloseTo(0.5, 9);
        expect(summary?.tasks).toBe(3);
        expect(summarizeRatio(of5("a", 1), of5("b", 1), "turns")).toBeUndefined();
    });
});

describe("the smallest success difference these tasks detect (S0's simulation for S3a)", () => {
    const rates = [0.4, 0.4, 0.4, 0.4];
    const many = [...rates, ...rates, ...rates, ...rates, ...rates, ...rates];

    it("is a number of points at or above the proposed bar, and the same every time", () => {
        const found = smallestDetectableGain({ bar: 0.2, baselineRates: rates, runs: 5 }, quick);

        expect(found).not.toBeNull();
        expect(found ?? 0).toBeGreaterThanOrEqual(0.2);
        expect(found ?? 2).toBeLessThanOrEqual(1);
        expect(smallestDetectableGain({ bar: 0.2, baselineRates: rates, runs: 5 }, quick)).toBe(found);
    });

    it("keeps a feature of that size in at least `power` of experiments, and one a point smaller in fewer", () => {
        const input = { bar: 0.2, baselineRates: rates, runs: 5 };
        const found = smallestDetectableGain(input, quick) ?? 0;

        expect(gainKeptRate(input, found, quick)).toBeGreaterThanOrEqual(quick.power);
        expect(gainKeptRate(input, Math.round((found - 0.01) * 100) / 100, quick)).toBeLessThan(quick.power);
    });

    it("is the MEAN difference a rise really adds, in the bar's own unit: with mixed rates a rate that cannot pass 1 makes it smaller than the rise searched", () => {
        const mixed = { bar: 0.2, baselineRates: [0.2, 0.8, 0.4, 0.6], runs: 5 };
        const found = smallestDetectableGain(mixed, quick) ?? 0;
        // The rise (in points) whose realised mean is the answer: the one the search stopped at.
        const rise = Array.from({ length: 100 }, (_, index) => (index + 1) / 100).find((candidate) => Math.abs(realisedGain(mixed.baselineRates, candidate) - found) < 1e-9) ?? 0;

        expect(found).toBeGreaterThanOrEqual(0.2);
        expect(rise).toBeGreaterThan(found);
        expect(gainKeptRate(mixed, rise, quick)).toBeGreaterThanOrEqual(quick.power);
        // Held to the bar of exactly that size a feature of that size is kept about half the time, not never: the bar and the answer are in one unit.
        const raised = gainKeptRate({ ...mixed, bar: found }, rise, quick);

        expect(raised).toBeGreaterThan(0.3);
        expect(raised).toBeLessThan(0.85);
        // With every rate alike nothing is clipped, and the two numbers are one.
        expect(realisedGain([0.4, 0.4], 0.3)).toBeCloseTo(0.3, 9);
        expect(realisedGain([0.9, 0.3], 0.3)).toBeCloseTo(0.2, 9);
    });

    it("keeps a true effect no more often as the effect shrinks, and a feature that does nothing almost never", () => {
        const input = { bar: 0.2, baselineRates: rates, runs: 5 };
        const shares = [0.8, 0.6, 0.4, 0.2, 0].map((gain) => gainKeptRate(input, gain, quick));

        expect(shares).toEqual(shares.toSorted((a, b) => b - a));
        expect(shares.at(-1) ?? 1).toBeLessThan(0.05);
    });

    it("is null where the baseline already succeeds on every task: there is no room to gain", () => {
        expect(smallestDetectableGain({ bar: 0.2, baselineRates: [1, 1, 1, 1], runs: 5 }, quick)).toBeNull();
    });

    it("clips a task's true rate at 1: tasks with 0.9 baseline cannot gain the 20 points the bar asks", () => {
        expect(smallestDetectableGain({ bar: 0.2, baselineRates: [0.9, 0.9, 0.9, 0.9], runs: 5 }, quick)).toBeNull();
    });

    it("detects less with more tasks and more runs, so a set of four is the one to distrust", () => {
        const small = smallestDetectableGain({ bar: 0.2, baselineRates: rates, runs: 5 }, quick) ?? Infinity;
        const large = smallestDetectableGain({ bar: 0.2, baselineRates: many, runs: 10 }, quick) ?? Infinity;

        expect(large).toBeLessThanOrEqual(small);
    });

    it("holds the keep rule to the proposed bar: a lower bar never needs a larger true effect, and a smaller one where the bar is what binds", () => {
        // Four tasks: the interval's lower end binds, so the bar changes nothing.
        expect(smallestDetectableGain({ bar: 0, baselineRates: rates, runs: 5 }, quick) ?? Infinity).toBeLessThanOrEqual(
            smallestDetectableGain({ bar: 0.2, baselineRates: rates, runs: 5 }, quick) ?? Infinity,
        );

        // Many tasks and runs: the lower end is easy, so the bar is what binds.
        const wide = { baselineRates: many, runs: 10 };

        expect(smallestDetectableGain({ ...wide, bar: 0 }, quick) ?? Infinity).toBeLessThan(smallestDetectableGain({ ...wide, bar: 0.2 }, quick) ?? Infinity);
    });

    it("reads nothing of a feature: no tasks or no runs detects nothing", () => {
        expect(smallestDetectableGain({ bar: 0.2, baselineRates: [], runs: 5 }, quick)).toBeNull();
        expect(smallestDetectableGain({ bar: 0.2, baselineRates: rates, runs: 0 }, quick)).toBeNull();
    });

    it("gives the bar the plan fixes: the larger of 20 points and what is detected", () => {
        expect(effectiveBar(0.2, 0.31)).toBeCloseTo(0.31, 9);
        expect(effectiveBar(0.2, 0.2)).toBeCloseTo(0.2, 9);
        expect(effectiveBar(0.2, 0.05)).toBeCloseTo(0.2, 9);
        expect(effectiveBar(0.2, null)).toBeNull();
    });
});
