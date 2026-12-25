import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ARMS } from "./arms";
import type { BaselineFile } from "./baseline";
import { buildBaseline, compareArms, defaultOutputFolder, setsOf, validateBaseline, writeBaseline } from "./baseline";
import type { RunRecord } from "./runner";
import { toSamples } from "./runner";
import { median, seededRandom } from "./stats";
import type { EvalTask } from "./tasks";
import { EVALS_ROOT, loadTasks, tasksOfSet } from "./tasks";
import { required } from "./test-support";

const tasks = loadTasks();
const folders: string[] = [];
/** Fewer simulated experiments than the default: these tests are about what the file holds, not the precision of the detectable reduction. */
const quick = { confidence: 0.8, power: 0.8, resamples: 30, seed: 7, simulations: 60 };

afterEach(() => {
    for (const folder of folders) {
        rmSync(folder, { force: true, recursive: true });
    }

    folders.length = 0;
});

interface Synthetic {
    cost?: boolean;
    scale?: number;
    seed?: number;
    success?: (task: EvalTask) => number;
}

/** Runs as an agent might produce them: log-normal noise around a per-task level. No agent is started. */
const synthetic = (arm: string, runs: number, options: Synthetic = {}): RunRecord[] => {
    const random = seededRandom(options.seed ?? 3);
    const records: RunRecord[] = [];

    for (const task of tasks) {
        const level = 8 + (task.id.length % 7) * 4 + (task.tags.includes("s3a") ? 60 : 0);

        for (let run = 1; run <= runs; run += 1) {
            const noise = Math.exp(0.3 * (random() - 0.5) * 2);
            const turns = Math.max(1, Math.round(level * (options.scale ?? 1) * noise));
            const tokens = turns * Math.round(600 + random() * 400);

            records.push({
                approvals: 0,
                arm,
                ...(options.cost !== false && { costUsd: tokens * 0.000003 }),
                peakContextTokens: tokens / 2,
                prompts: task.prompts.length,
                refusals: 0,
                run,
                success: random() < (options.success?.(task) ?? 0.8),
                taskId: task.id,
                timedOut: false,
                tokens,
                toolCalls: turns - task.prompts.length,
                turns,
                wallMs: 1000 + Math.round(random() * 4000),
            });
        }
    }

    return records;
};

const finitePositive = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && value > 0;

const byName = (a: string, b: string): number => a.localeCompare(b);

describe("the baseline file", () => {
    const records = [...synthetic("agent-a", 5, { seed: 1 }), ...synthetic("agent-b", 5, { seed: 2 })];
    const file = buildBaseline({ detect: quick, mode: "dry", now: new Date("2026-12-20T10:00:00Z"), records, runsPerTask: 5, tasks });

    it("has a row per task and agent, with its cost and its variance, all finite and positive", () => {
        expect(file.platform).toBe(process.platform);
        expect(file.rows).toHaveLength(tasks.length * 2);

        for (const row of file.rows) {
            for (const field of ["costMedianUsd", "costTotalUsd", "tokensMedian", "turnsMedian", "wallMsMedian"] as const) {
                expect(finitePositive(row[field]), `${row.agent} ${row.taskId} ${field}: ${String(row[field])}`).toBe(true);
            }

            // One task's five runs may all be alike (integer turn counts), so a row's log-sd is only finite and not negative:
            // the positive variance is a property of a SET (below).
            for (const field of ["tokensLogSd", "turnsLogSd"] as const) {
                expect(Number.isFinite(row[field]) && row[field] >= 0, `${row.agent} ${row.taskId} ${field}`).toBe(true);
            }

            expect(row.runs).toBe(5);
            expect(row.didNotRun).toBe(0);
            expect(row.successMean).toBeGreaterThanOrEqual(0);
            expect(row.successMean).toBeLessThanOrEqual(1);
        }
    });

    it("states, for every set a bar is judged on, the run-to-run variance and the smallest reduction detectable", () => {
        const expected = ["agent-a", "agent-b"].flatMap((agent) => ["all", "s3a", "s4a", "s4b", "s6"].map((set) => `${agent}:${set}`));

        expect(file.sets.map((set) => `${set.agent}:${set.set}`).toSorted(byName)).toEqual(expected.toSorted(byName));

        for (const set of file.sets) {
            for (const metric of [set.turns, set.tokens]) {
                expect(metric.measured).toBe(true);
                expect(finitePositive(metric.runNoise), `${set.agent} ${set.set} runNoise`).toBe(true);
                expect(finitePositive(metric.taskSpread), `${set.agent} ${set.set} taskSpread`).toBe(true);
                // Present: a number up to 60%, or null when the set cannot detect (the file says so rather than leave it out).
                expect(metric.smallestDetectableReduction, `${set.agent} ${set.set} detectable`).not.toBeUndefined();
                expect(metric.smallestDetectableReduction === null || finitePositive(metric.smallestDetectableReduction)).toBe(true);
                expect(metric.smallestDetectableReduction ?? 0).toBeLessThanOrEqual(0.6);
            }

            expect(finitePositive(set.runsPerTask)).toBe(true);
            expect(set.runsPerTask).toBe(5);
        }
    });

    it("records each bar with the set it is judged on, and the effective bar is the proposal or more", () => {
        for (const set of file.sets) {
            if (set.bar.kind === "success-gain") {
                expect(set.set).toBe("s3a");
                continue;
            }

            for (const effective of [set.bar.effectiveTurns, set.bar.effectiveTokens]) {
                expect(effective === null || effective >= (set.bar.kind === "reduction" ? set.bar.proposed : 0)).toBe(true);
            }
        }

        // Four tasks and five runs detect far less than thirty-six: the small sets are the ones to watch.
        const wide = required(
            file.sets.find((set) => set.agent === "agent-a" && set.set === "all"),
            "the whole set",
        );
        const narrow = required(
            file.sets.find((set) => set.agent === "agent-a" && set.set === "s6"),
            "the loop set",
        );

        expect(wide.turns.smallestDetectableReduction).not.toBeNull();
        expect(narrow.turns.smallestDetectableReduction ?? Infinity).toBeGreaterThan(wide.turns.smallestDetectableReduction ?? 0);
    });

    it("records which set each bar is judged on, and that success is judged on the whole set for every slice", () => {
        for (const set of file.sets) {
            expect(set.bar.judgedOn).toBe(set.set);
            expect(set.bar.successJudgedOn).toBe("all");
        }
    });

    it("says whether the long-session tasks fail a third of the baseline's runs", () => {
        const failing = buildBaseline({
            detect: quick,
            mode: "live",
            records: synthetic("agent-a", 5, { success: (task) => (task.tags.includes("s3a") ? 0.5 : 0.9) }),
            runsPerTask: 5,
            tasks,
        });
        const passing = buildBaseline({ detect: quick, mode: "live", records: synthetic("agent-a", 5, { success: () => 1 }), runsPerTask: 5, tasks });
        const setNamed = (built: typeof failing, name: string) =>
            required(
                built.sets.find((set) => set.set === name),
                `the ${name} set`,
            );

        expect(setNamed(failing, "s3a").longSessionFailsAThird).toBe(true);
        expect(setNamed(passing, "s3a").longSessionFailsAThird).toBe(false);
        expect(setNamed(failing, "s6").longSessionFailsAThird).toBeUndefined();
    });

    it("never turns a missing cost into a zero", () => {
        const unpriced = buildBaseline({ detect: quick, mode: "live", records: synthetic("agent-a", 5, { cost: false }), runsPerTask: 5, tasks });

        expect(unpriced.rows.every((row) => row.costMedianUsd === null && row.costTotalUsd === null)).toBe(true);
        expect(unpriced.totals[0].costUsd).toBeNull();
        expect(file.totals.every((total) => finitePositive(total.costUsd) && finitePositive(total.wallMs))).toBe(true);
    });

    it("is a baseline when the whole set ran with a cost and a measured variance, and says what is wrong when it is not", () => {
        expect(file.problems).toEqual([]);

        const unpriced = buildBaseline({ detect: quick, mode: "live", records: synthetic("agent-a", 5, { cost: false }), runsPerTask: 5, tasks });
        const onceEach = buildBaseline({ detect: quick, mode: "live", records: synthetic("agent-a", 1), runsPerTask: 1, tasks });
        const oneTask = buildBaseline({
            detect: quick,
            mode: "live",
            records: synthetic("agent-a", 5).filter((record) => record.taskId === tasks[0].id),
            runsPerTask: 5,
            tasks: tasks.slice(0, 1),
        });
        const stopped = buildBaseline({ complete: false, detect: quick, mode: "live", records, runsPerTask: 5, stoppedBecause: "budget-cost: test", tasks });

        expect(unpriced.problems.join("\n")).toContain("agent-a ts-01-tag-case: no cost was reported");
        expect(onceEach.problems.join("\n")).toContain("the run-to-run variance is unmeasured (no task was run twice)");
        expect(oneTask.problems.join("\n")).toContain(`only 1 of the ${String(tasks.length)} tasks were run`);
        expect(stopped.problems.join("\n")).toContain("the file is incomplete: budget-cost: test");
        expect(validateBaseline({ ...file, rows: [], sets: [] })).toContain("there are no rows or no sets");
    });

    it("says nothing is detectable, and the set cannot be gated, when no task was run twice", () => {
        const onceEach = buildBaseline({ detect: quick, mode: "live", records: synthetic("agent-a", 1), runsPerTask: 1, tasks });

        for (const set of onceEach.sets) {
            expect(set.turns.measured).toBe(false);
            expect(set.turns.smallestDetectableReduction).toBeNull();
            expect(set.turns.canGate).toBe(false);
            expect(set.tokens.canGate).toBe(false);
        }
    });

    it("leaves out runs that never started, counts them, and does not call the file complete", () => {
        const first = tasks[0];
        const dead = (run: number): RunRecord => {
            return {
                approvals: 0,
                arm: "agent-a",
                error: "the agent did not start",
                peakContextTokens: 0,
                prompts: 0,
                refusals: 0,
                run,
                success: false,
                taskId: first.id,
                timedOut: false,
                tokens: 0,
                toolCalls: 0,
                turns: 0,
                wallMs: 0,
            };
        };
        const started = synthetic("agent-a", 3);
        const built = buildBaseline({ detect: quick, mode: "live", records: [...started, dead(4), dead(5)], runsPerTask: 5, tasks });
        const row = required(
            built.rows.find((candidate) => candidate.taskId === first.id),
            "the first task's row",
        );
        const turns = started.filter((record) => record.taskId === first.id).map((record) => record.turns);

        expect(row.runs).toBe(3);
        expect(row.didNotRun).toBe(2);
        expect(row.turnsMedian).toBe(median(turns));
        expect(row.successMean).toBeGreaterThan(0);
        expect(built.unstartedRuns).toBe(2);
        expect(built.complete).toBe(false);
        expect(built.problems.join("\n")).toContain("2 runs never started and are left out of every statistic");
        expect(built.records).toHaveLength(started.length + 2);
        expect(toSamples(built.records)).toHaveLength(started.length);
    });

    it("marks a dry run as one, and keeps it out of the repository", () => {
        expect(file.mode).toBe("dry");
        expect(file.warning).toContain("DRY RUN");
        expect(buildBaseline({ detect: quick, mode: "live", records, runsPerTask: 5, tasks }).warning).toBeUndefined();
        expect(defaultOutputFolder("dry").startsWith(tmpdir())).toBe(true);
        expect(defaultOutputFolder("live")).toBe(path.join(EVALS_ROOT, "baselines"));
    });

    it("is written as JSON that reads back, with a partial run named as one", () => {
        const folder = mkdtempSync(path.join(tmpdir(), "neore-eval-test-"));

        folders.push(folder);

        const complete = writeBaseline(file, folder);
        const partial = writeBaseline({ ...file, complete: false, stoppedBecause: "budget-cost: test" }, folder);

        expect(path.basename(complete)).toBe("baseline-dry-2026-12-20T10-00-00-000Z.json");
        expect(path.basename(partial).endsWith("-partial.json")).toBe(true);

        const back = JSON.parse(readFileSync(complete, "utf8")) as typeof file;

        expect(back.rows).toHaveLength(file.rows.length);
        expect(back.sets[0].turns.runNoise).toBe(file.sets[0].turns.runNoise);
        expect((JSON.parse(readFileSync(partial, "utf8")) as typeof file).stoppedBecause).toBe("budget-cost: test");
    });
});

describe("comparing an arm to the baseline", () => {
    it("keeps a feature that halves the turns and rejects one that does nothing", () => {
        const baseline = synthetic("baseline", 5, { seed: 1, success: () => 1 });
        const halved = synthetic("feature", 5, { scale: 0.5, seed: 2, success: () => 1 });
        const same = synthetic("same", 5, { seed: 3, success: () => 1 });
        const whole = (feature: string, records: RunRecord[]) =>
            required(
                compareArms(records, tasks, "baseline", feature, quick).find((entry) => entry.set === "all"),
                "the whole-set comparison",
            );
        const turnsOf = (comparison: ReturnType<typeof whole>) =>
            required(
                comparison.decisions.find((decision) => decision.metric === "turns"),
                "the turns decision",
            );
        const halving = whole("feature", [...baseline, ...halved]);
        const nothing = whole("same", [...baseline, ...same]);

        // The bar a comparison holds a feature to is the one the baseline arm's own set carries: worked out once.
        const baselineBar = required(
            setsOf(baseline, tasks, quick).find((candidate) => candidate.set === "all"),
            "the baseline's whole set",
        ).bar;

        expect(baselineBar.kind === "reduction" ? baselineBar.effectiveTurns : undefined).toBe(turnsOf(halving).bar);
        expect(turnsOf(halving).kept).toBe(true);
        expect(turnsOf(halving).reduction).toBeGreaterThan(0.4);
        expect(turnsOf(halving).bar).toBeGreaterThanOrEqual(0.1);
        expect(halving.wholeSetSuccessNoLower).toBe(true);
        expect(turnsOf(nothing).kept).toBe(false);
    }, 30_000);

    /** Records whose success is exactly what `successOf(task, run)` says (run 1 to 5), every other number fixed: no randomness in a verdict. */
    const handmade = (arm: string, successOf: (task: EvalTask, run: number) => boolean, turns = 40, runs = 5): RunRecord[] =>
        tasks.flatMap((task) =>
            Array.from({ length: runs }, (_, index): RunRecord => {
                return {
                    approvals: 0,
                    arm,
                    costUsd: 0.01,
                    peakContextTokens: 1000,
                    prompts: task.prompts.length,
                    refusals: 0,
                    run: index + 1,
                    success: successOf(task, index + 1),
                    taskId: task.id,
                    timedOut: false,
                    tokens: turns * 500 + index * 10,
                    toolCalls: turns - task.prompts.length,
                    turns: turns + (index % 2),
                    wallMs: 2000,
                };
            }),
        );

    const longOf = (task: EvalTask): boolean => task.tags.includes("s3a");

    const longSet = (built: BaselineFile) =>
        required(
            built.sets.find((set) => set.set === "s3a"),
            "the long-session set",
        );

    const comparisonOf = (records: RunRecord[], among = tasks) =>
        required(
            compareArms(records, among, "baseline", "feature", quick).find((entry) => entry.set === "s3a"),
            "the long-session comparison",
        );

    it("records, for the long-session set, the smallest success difference its tasks detect, and the effective bar from it", () => {
        const built = buildBaseline({ detect: quick, mode: "dry", records: handmade("agent-a", (task, run) => (longOf(task) ? run <= 2 : true)), runsPerTask: 5, tasks });
        const long = longSet(built);
        const detected = long.successGain;

        expect(detected).toMatchObject({ runsPerTask: 5, tasks: 4 });
        expect(detected?.smallestDetectableGain).not.toBeNull();
        expect(detected?.smallestDetectableGain ?? 0).toBeGreaterThanOrEqual(0.2);
        expect(long.bar).toMatchObject({ effectivePoints: Math.max(0.2, detected?.smallestDetectableGain ?? 0), kind: "success-gain", proposedPoints: 0.2 });
        // Turns and tokens keep their own bar-0 detectability for this set, and only this set carries the success one.
        expect(long.turns.measured && long.tokens.measured).toBe(true);
        expect(built.sets.filter((set) => set.successGain !== undefined).map((set) => set.set)).toEqual(["s3a"]);
        expect(built.problems.filter((problem) => problem.includes("success"))).toEqual([]);
    });

    it("does not let the order of the records change the bar: a task's rate is read by task id", () => {
        // Four tasks with four different baseline rates: the simulation assigns draws task by task, so an order that moved with the records would move the bar.
        const rates = new Map(tasksOfSet(tasks, "s3a").map((task, index) => [task.id, [1, 3, 2, 4][index]]));
        const records = handmade("agent-a", (task, run) => !longOf(task) || run <= (rates.get(task.id) ?? 0));
        const forward = longSet(buildBaseline({ detect: quick, mode: "dry", records, runsPerTask: 5, tasks }));
        const backward = longSet(buildBaseline({ detect: quick, mode: "dry", records: records.toReversed(), runsPerTask: 5, tasks: tasks.toReversed() }));

        expect(forward.successGain?.smallestDetectableGain).not.toBeNull();
        expect(backward.successGain?.smallestDetectableGain).toBe(forward.successGain?.smallestDetectableGain);
        expect(backward.bar).toEqual(forward.bar);
    });

    it("records the policy it was made under, with the limit it can gate to and the third a long-session baseline must fail", () => {
        const built = buildBaseline({ detect: quick, mode: "dry", records: handmade("agent-a", () => true), runsPerTask: 5, tasks });

        expect(built.policy).toMatchObject({ gateableLimit: 0.5, longSessionMinFailRate: 1 / 3, noLowerPoints: 0.05, successJudgedOn: "all" });
    });

    it("has no success difference to detect where the baseline passes every long-session run: null, the set cannot be gated, and a comparison says why", () => {
        const baseline = handmade("baseline", () => true);
        const built = buildBaseline({ detect: quick, mode: "dry", records: baseline, runsPerTask: 5, tasks });
        const long = longSet(built);

        expect(long.successGain).toMatchObject({ canGate: false, smallestDetectableGain: null });
        expect(long.bar).toMatchObject({ effectivePoints: null, gateable: false });

        // Nothing to gain: the bar falls back to the proposal, but the verdict is not "rejected", it is that nothing can be judged.
        const compared = comparisonOf([...baseline, ...handmade("feature", () => true)]);

        expect(compared.successGain?.verdict).toBe("cannot-be-judged");
        expect(compared.successGain?.reasons.join(" ")).toContain("no room to gain");
    });

    it("judges the long-session set by S3a's statistic: kept when every long-session task gains and the rest of the set is no lower", () => {
        const long = comparisonOf([...handmade("baseline", (task) => !longOf(task)), ...handmade("feature", () => true)]);

        expect(tasksOfSet(tasks, "s3a")).toHaveLength(4);
        expect(long.decisions).toEqual([]);
        expect(long.successGain).toMatchObject({ difference: 1, gateable: true, kept: true, lowerAboveZero: true, reasons: [], successNoLower: true, tasks: 4, verdict: "kept" });
        expect(long.successGain?.interval).toEqual({ high: 1, low: 1 });
        expect(long.successGain?.skipped).toEqual([]);
    });

    it("holds a gain to the EFFECTIVE bar: one that meets the proposed 20 points but not the raised bar is rejected", () => {
        // The baseline succeeds on 2 of 5 runs of every long-session task; the feature on 3 of 5: a gain of exactly 20 points on each.
        const baseline = handmade("baseline", (task, run) => !longOf(task) || run <= 2);
        const feature = handmade("feature", (task, run) => !longOf(task) || run <= 3);
        const { bar } = longSet(buildBaseline({ detect: quick, mode: "dry", records: baseline, runsPerTask: 5, tasks }));
        const long = comparisonOf([...baseline, ...feature]);

        // The four tasks and five runs cannot detect 20 points: S0's simulation raised the bar, and the comparison is held to the raised one.
        expect(bar.kind === "success-gain" ? bar.effectivePoints : undefined).toBeGreaterThan(0.2);
        expect(long.successGain?.difference).toBeCloseTo(0.2, 9);
        expect(long.successGain?.bar).toBe(bar.kind === "success-gain" ? bar.effectivePoints : undefined);
        expect(long.successGain).toMatchObject({ meetsBar: false, verdict: "rejected" });
    });

    it("rejects it when the long-session tasks gain but success on the WHOLE set is lower", () => {
        const long = comparisonOf([...handmade("baseline", (task) => !longOf(task)), ...handmade("feature", (task, run) => (longOf(task) ? true : run <= 2))]);

        expect(long.successGain?.difference).toBe(1);
        expect(long.successGain).toMatchObject({ successNoLower: false, verdict: "rejected" });
        expect(long.wholeSetSuccessNoLower).toBe(false);
    });

    it("cannot be judged from a run of only the long-session tasks: success on the whole set was not measured, but every number stays", () => {
        const onlyLong = tasksOfSet(tasks, "s3a");
        const records = [...handmade("baseline", () => false), ...handmade("feature", () => true)].filter((record) => onlyLong.some((task) => task.id === record.taskId));
        const long = comparisonOf(records, onlyLong);

        // Four tasks, all paired, a gain on each, nothing else wrong with the file: the one reason is that the rest of the set was not run.
        expect(long.successGain).toMatchObject({ difference: 1, gateable: true, kept: true, skipped: [], tasks: 4, verdict: "cannot-be-judged" });
        expect(long.successGain?.reasons).toEqual([expect.stringContaining("success on the whole set was not measured: 4 of the 36 tasks of the set are paired in both arms")]);
        expect(long.successGain?.interval).toEqual({ high: 1, low: 1 });
    });

    it("reads success on the whole set as measured when every task of the set is paired in both arms", () => {
        const long = comparisonOf([...handmade("baseline", (task) => !longOf(task)), ...handmade("feature", () => true)]);

        expect(long.successGain?.reasons.join(" ")).not.toContain("whole set was not measured");
        expect(long.successGain).toMatchObject({ reasons: [], verdict: "kept" });
        expect(tasks).toHaveLength(36);
    });

    it("cannot be judged where the baseline fails fewer than a third of the long-session runs, whatever the gain reads", () => {
        // The baseline fails 1 of 5 runs of every long-session task (20%): the feature then "gains" the 20 points, but the bar says nothing here.
        const long = comparisonOf([...handmade("baseline", (task, run) => !longOf(task) || run > 1), ...handmade("feature", () => true)]);

        expect(long.successGain?.verdict).toBe("cannot-be-judged");
        expect(long.successGain?.reasons.join(" ")).toContain("fewer than a third");
        expect(long.successGain?.reasons.join(" ")).toContain("20%");
    });

    it("cannot be judged where these tasks cannot detect a difference the eval can gate on, but every number stays in the file", () => {
        // Four tasks the baseline fails every time, one run each: the smallest difference they detect is above the 50 points the eval can gate to.
        const oneRun = (arm: string, successOf: (task: EvalTask) => boolean) => handmade(arm, successOf, 40, 1);
        const baseline = oneRun("baseline", (task) => !longOf(task));
        const long = comparisonOf([...baseline, ...oneRun("feature", () => true)]);
        const { bar } = longSet(buildBaseline({ detect: quick, mode: "dry", records: baseline, runsPerTask: 1, tasks }));

        expect(bar.kind === "success-gain" ? bar.gateable : undefined).toBe(false);
        expect(bar.kind === "success-gain" ? bar.effectivePoints : undefined).toBeGreaterThan(0.5);
        expect(long.successGain).toMatchObject({ difference: 1, gateable: false, kept: true, verdict: "cannot-be-judged" });
        expect(long.successGain?.reasons.join(" ")).toContain("cannot detect a success difference below 50 points");
        expect(long.successGain?.interval).toEqual({ high: 1, low: 1 });
    });

    it("cannot be judged from a file that is not complete (a run stopped at the cost budget), but keeps every number", () => {
        const records = [...handmade("baseline", (task) => !longOf(task)), ...handmade("feature", () => true)];
        const whole = buildBaseline({ comparison: { baseline: "baseline", feature: "feature" }, detect: quick, mode: "dry", records, runsPerTask: 5, tasks });
        const stopped = buildBaseline({
            comparison: { baseline: "baseline", feature: "feature" },
            complete: false,
            detect: quick,
            mode: "dry",
            records,
            runsPerTask: 5,
            stoppedBecause: "budget-cost: the cost of the runs so far passed the budget",
            tasks,
        });
        const gainOf = (file: BaselineFile) => file.comparisons.find((entry) => entry.set === "s3a")?.successGain;

        expect(gainOf(whole)?.verdict).toBe("kept");
        expect(gainOf(stopped)).toMatchObject({ difference: 1, kept: true, verdict: "cannot-be-judged" });
        expect(gainOf(stopped)?.reasons.join(" ")).toContain("the file is incomplete");
    });

    it("cannot be judged when a long-session task is unpaired, and says which, but keeps every number", () => {
        const dropped = required(tasksOfSet(tasks, "s3a")[0], "a long-session task");
        const baseline = handmade("baseline", (task) => !longOf(task));
        const feature = handmade("feature", () => true).filter((record) => record.taskId !== dropped.id);
        const long = comparisonOf([...baseline, ...feature]);

        expect(long.successGain).toMatchObject({ difference: 1, kept: true, skipped: [dropped.id], tasks: 3, verdict: "cannot-be-judged" });
        expect(long.successGain?.reasons.join(" ")).toContain(dropped.id);
        expect(long.successGain?.reasons.join(" ")).toContain("only 3 long-session task(s) are paired");
    });

    it("cannot be judged on a subset of the long-session tasks (one task, or a machine without a toolchain), but keeps every number", () => {
        const only = required(tasksOfSet(tasks, "s3a")[0], "a long-session task");
        const records = [...handmade("baseline", (task) => !longOf(task)), ...handmade("feature", () => true)].filter((record) => record.taskId === only.id);
        const long = comparisonOf(records, [only]);

        expect(long.successGain).toMatchObject({ difference: 1, skipped: [], tasks: 1, verdict: "cannot-be-judged" });
        expect(long.successGain?.reasons.join(" ")).toContain("only 1 long-session task(s) are paired");
    });

    it("writes the file, with no verdict to read, when the two arms' long-session runs share no task", () => {
        const [first, second, third, fourth] = tasksOfSet(tasks, "s3a");
        // The feature never started on the first two tasks, the baseline never started on the last two: the runs that did run share no task.
        const baseline = handmade("baseline", (task) => !longOf(task)).filter((record) => ![fourth.id, third.id].includes(record.taskId));
        const feature = handmade("feature", () => true).filter((record) => ![first.id, second.id].includes(record.taskId));
        const built = buildBaseline({ comparison: { baseline: "baseline", feature: "feature" }, detect: quick, mode: "dry", records: [...baseline, ...feature], runsPerTask: 5, tasks });
        const long = built.comparisons.find((entry) => entry.set === "s3a");

        expect(long?.successGain).toBeUndefined();
        expect(long?.successGainUnavailable).toContain("nothing to pair");
        expect(long?.reported).toEqual([]);
    });

    it("reports turns and tokens on the long-session tasks, with an interval, and gates nothing on them", () => {
        const long = comparisonOf([...handmade("baseline", (task) => !longOf(task), 60), ...handmade("feature", () => true, 30)]);

        expect(long.reported?.map((entry) => entry.metric)).toEqual(["turns", "tokens"]);
        expect(long.reported?.[0].reduction).toBeGreaterThan(0.4);
        expect(long.reported?.[0].interval.high).toBeLessThan(1);
        expect(long.decisions).toEqual([]);
    });

    it("notes, per agent, the runs whose cost the agent called approximate", () => {
        const records = handmade("agent-a", () => true).map((record, index) => (index % 2 === 0 ? { ...record, costApproximate: true as const } : record));
        const built = buildBaseline({ detect: quick, mode: "dry", records, runsPerTask: 5, tasks });

        expect(built.notes.filter((note) => note.includes("approximate"))).toEqual([expect.stringContaining(`agent-a: the cost of ${String(records.length / 2)} run(s) is approximate`)]);
        expect(buildBaseline({ detect: quick, mode: "dry", records: handmade("agent-a", () => true), runsPerTask: 5, tasks }).notes).toEqual([]);
    });
});

describe("the baselines in the repository", () => {
    const folder = path.join(EVALS_ROOT, "baselines");
    const names = existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".json") && !name.endsWith("-partial.json")) : [];

    it.skipIf(names.length === 0)(
        `are all live baselines that pass validation${names.length === 0 ? " (skipped: none is committed until the live run has been made)" : ""}`,
        () => {
            for (const name of names) {
                const parsed = JSON.parse(readFileSync(path.join(folder, name), "utf8")) as BaselineFile;

                expect(parsed.mode, name).toBe("live");
                expect(validateBaseline(parsed), name).toEqual([]);
            }
        },
    );
});

describe("a comparison says how the feature is judged and which runs the agent's loop guard stopped", () => {
    const baseline = synthetic("base", 2);
    // The feature agent's runs on the loop fixtures, two of them ended by its guard.
    const feature = synthetic("feat", 2, { seed: 5 }).map((record) => (record.taskId.startsWith("s6-") && record.run === 1 ? { ...record, loopStopped: true as const } : record));
    const stops = feature.filter((record) => record.loopStopped === true).length;
    const comparison = (set: string, armsOn: string[]) =>
        required(
            compareArms([...baseline, ...feature], tasks, "base", "feat", quick, true, armsOn).find((entry) => entry.set === set),
            set,
        );

    it("carries the arm's own rule on its set when the feature agent has the arm on, and on no other set", () => {
        expect(comparison("s6", ["s6"]).judgedAs).toContain("no false stop");
        expect(comparison("all", ["s6"]).judgedAs).toBeUndefined();
        expect(comparison("s4a", ["s6"]).judgedAs).toBeUndefined();
    });

    it("carries the success rule of s7 on its set (the whole set) and not when another arm is on", () => {
        expect(comparison("all", ["s7"]).judgedAs).toBe(ARMS.s7.judgedAs);
        expect(comparison("all", ["s6"]).judgedAs).toBeUndefined();
        expect(comparison("s6", ["s7"]).judgedAs).toBeUndefined();
    });

    it("carries no rule when the feature agent has another arm on, or none, whatever set is compared", () => {
        expect(comparison("s6", ["s4a"]).judgedAs).toBeUndefined();
        expect(comparison("s6", []).judgedAs).toBeUndefined();
    });

    it("counts the stopped runs of each agent over the runs of the set compared", () => {
        expect(stops).toBeGreaterThan(0);
        expect(comparison("s6", ["s6"]).loopStopped).toEqual({ baseline: 0, feature: stops });
        expect(comparison("all", ["s6"]).loopStopped).toEqual({ baseline: 0, feature: stops });
        expect(comparison("s4a", ["s6"]).loopStopped).toEqual({ baseline: 0, feature: 0 });
    });
});
