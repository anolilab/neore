import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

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

    it("judges the long-session set on its success gain, in points", () => {
        const baseline = synthetic("baseline", 5, { seed: 1, success: (task) => (task.tags.includes("s3a") ? 0.4 : 0.8) });
        const feature = synthetic("feature", 5, { seed: 2, success: (task) => (task.tags.includes("s3a") ? 0.9 : 0.8) });
        const long = required(
            compareArms([...baseline, ...feature], tasks, "baseline", "feature", quick).find((entry) => entry.set === "s3a"),
            "the long-session comparison",
        );

        expect(tasksOfSet(tasks, "s3a")).toHaveLength(4);
        expect(long.decisions).toEqual([]);
        expect(long.successGainPoints).toBeGreaterThan(0.2);
        expect(long.meetsSuccessGain).toBe(true);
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
            compareArms([...baseline, ...feature], tasks, "base", "feat", quick, armsOn).find((entry) => entry.set === set),
            set,
        );

    it("carries the arm's own rule on its set when the feature agent has the arm on, and on no other set", () => {
        expect(comparison("s6", ["s6"]).judgedAs).toContain("no false stop");
        expect(comparison("all", ["s6"]).judgedAs).toBeUndefined();
        expect(comparison("s4a", ["s6"]).judgedAs).toBeUndefined();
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
