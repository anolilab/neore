import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { spawnAgent } from "../process";
import { Scratch } from "../testing/harness";
import type { BaselineFile } from "./baseline";
import { evalCommand, selectTasks } from "./command";
import { dryArms } from "./dry-run";
import type { LiveAgent } from "./live";
import { liveArm, parseLiveAgents } from "./live";
import type { EvalArm, EvalConfig, Progress, RunRecord } from "./runner";
import { cacheTokensOf, evalGate, EvalStopError, isContextOverflow, plannedRuns, ran, runEval, seedOf, stopAfter, toSamples } from "./runner";
import type { EvalTask } from "./tasks";
import { loadTasks } from "./tasks";
import { failureOf, required } from "./test-support";
import { CHECK_OUTPUT_KEPT } from "./workspace";

const tasks = loadTasks();
const byId = (id: string) =>
    required(
        tasks.find((task) => task.id === id),
        id,
    );
const folders: string[] = [];

/** A folder that is removed after the test. */
const scratchFolder = (prefix: string): string => {
    const folder = mkdtempSync(path.join(tmpdir(), prefix));

    folders.push(folder);

    return folder;
};

afterEach(() => {
    for (const folder of folders) {
        rmSync(folder, { force: true, recursive: true });
    }

    folders.length = 0;
});

/**
 * Each run of the dry run is a copy of the task, a fake-agent process and the task's own check (a process too), and these tests need four
 * of them: two runs of each of two arms is the least that shows the plan order and a variance. The work is the thing under test, so the
 * test gets the time (5 s is not enough on a loaded shard) the way the other eval tests that start processes do.
 */
const FOUR_RUNS_MS = 60_000;
const TAG_CASE_FOLDER = /^neore-eval-ts-01-tag-case-/u;
const ENDS_WITH_LAST_LINE = /last\n$/u;

describe("the dry run, end to end through the fake agent", () => {
    it("runs each task N times per arm, in plan order, and records what the runner owns", async () => {
        const arms = dryArms([
            { callScale: 1, id: "always", longSuccess: 1, success: 1 },
            { callScale: 1, id: "never", longSuccess: 0, success: 0 },
        ]);
        const records = await runEval({ arms, budget: { maxRuns: 10 }, requireCost: true, runs: 2, tasks: [byId("ts-01-tag-case")] });

        expect(records.map((record) => `${record.taskId}/${String(record.run)}/${record.arm}`)).toEqual([
            "ts-01-tag-case/1/always",
            "ts-01-tag-case/1/never",
            "ts-01-tag-case/2/always",
            "ts-01-tag-case/2/never",
        ]);

        for (const record of records) {
            expect(record.error, record.detail).toBeUndefined();
            expect(record.prompts).toBe(1);
            expect(record.turns).toBe(record.toolCalls + record.prompts);
        }

        // Success is the task's own check on what the agent left: the arm that writes the answer passes, the one that does not fails.
        expect(records.filter((record) => record.arm === "always").every((record) => record.success)).toBe(true);
        expect(records.filter((record) => record.arm === "never").every((record) => !record.success)).toBe(true);
    }, FOUR_RUNS_MS);

    it("goes on to the next prompt after a turn the agent's loop guard ended, judges the run, and never counts it as one that could not run", async () => {
        const task = { ...byId("ts-01-tag-case"), prompts: ["first", "second", "third"] };
        // The guard ends the first turn of every run of `stopped`; the last prompt still gets its answer, so the check can pass.
        const arms = dryArms([
            { callScale: 1, id: "stopped", longSuccess: 1, loopStops: [0], success: 1 },
            { callScale: 1, id: "plain", longSuccess: 1, success: 1 },
        ]);
        // Two runs in a row that could not run end the eval ("agent-errors"), as a stop would if it counted as one.
        const records = await runEval({ arms, budget: { maxRuns: 20 }, consecutiveErrorLimit: 2, requireCost: true, runs: 2, tasks: [task] });
        const of = (arm: string) => records.filter((record) => record.arm === arm);

        expect(of("stopped")).toHaveLength(2);

        for (const record of of("stopped")) {
            expect(record.error, record.detail).toBeUndefined();
            expect(record.prompts).toBe(3);
            expect(record.loopStopped).toBe(true);
            expect(record.success).toBe(true);
        }

        for (const record of of("plain")) {
            expect(record.prompts).toBe(3);
            expect(record).not.toHaveProperty("loopStopped");
        }

        expect(toSamples(of("stopped")).every((sample) => sample.loopStopped === true)).toBe(true);
    }, FOUR_RUNS_MS);

    it("writes a baseline file with a row per task and agent, and the variance of each set", async () => {
        const out = scratchFolder("neore-eval-out-");
        const lines: string[] = [];
        const { file, path: written } = await evalCommand(
            { EVAL_ACP_OUT: out, EVAL_ACP_RUNS: "2", EVAL_ACP_TASKS: "ts-01-tag-case" },
            {
                log: (line) => {
                    lines.push(line);
                },
            },
        );

        expect(readdirSync(out)).toHaveLength(1);
        expect(file.mode).toBe("dry");
        expect(file.complete).toBe(true);
        expect(lines[0]).toContain("4 runs (1 tasks x 2 arms x 2 runs)");
        expect(file.records).toHaveLength(4);
        expect(file.rows).toHaveLength(2);

        const back = JSON.parse(readFileSync(required(written, "the written path"), "utf8")) as BaselineFile;

        expect(back.rows).toHaveLength(2);
        expect(back.sets.length).toBeGreaterThan(0);

        // The variance fields of a real (fake-agent) run: present, finite and positive, as the plan asks.
        for (const set of back.sets) {
            expect(set.tokens.runNoise, `${set.agent} ${set.set}`).toBeGreaterThan(0);
            expect(Number.isFinite(set.tokens.taskSpread)).toBe(true);
            expect(set.tokens.smallestDetectableReduction === null || set.tokens.smallestDetectableReduction > 0).toBe(true);
        }
    }, FOUR_RUNS_MS);

    it("keeps the prompts of a long task in one session", async () => {
        const records = await runEval({ arms: dryArms().slice(0, 1), budget: { maxRuns: 10 }, requireCost: true, runs: 1, tasks: [byId("s3a-ts-priority")] });

        expect(records).toHaveLength(1);
        expect(records[0].error, records[0].detail).toBeUndefined();
        expect(records[0].prompts).toBe(4);
        expect(records[0].turns).toBe(records[0].toolCalls + 4);
        // One session: the cost the agent reports is cumulative, and tokens add up across all four prompts.
        expect(records[0].tokens).toBeGreaterThan(records[0].peakContextTokens);
    });

    it("draws different noise for a different run, arm or task, and the same noise again for the same ones", () => {
        const seeds = new Set([seedOf(1, "a", "x", 1), seedOf(1, "a", "x", 2), seedOf(1, "a", "y", 1), seedOf(1, "b", "x", 1), seedOf(2, "a", "x", 1)]);

        expect(seedOf(1, "a", "x", 1)).toBe(seedOf(1, "a", "x", 1));
        expect(seeds.size).toBe(5);
    });
});

describe("the run budget stops the eval, it never cuts it silently", () => {
    it("refuses to start a plan over the run budget, before any run, and writes nothing", async () => {
        const out = scratchFolder("neore-eval-out-");
        const env = { EVAL_ACP_MAX_RUNS: "3", EVAL_ACP_OUT: out, EVAL_ACP_RUNS: "2", EVAL_ACP_TASKS: "ts-01-tag-case" };

        await expect(evalCommand(env)).rejects.toThrow("STOPPED (budget-runs): 4 runs planned (1 tasks x 2 arms x 2 runs), over the budget of 3");
        expect(readdirSync(out)).toEqual([]);
    });

    it("stops at the run that passes the cost budget, and keeps what was paid for in a partial file", async () => {
        const out = scratchFolder("neore-eval-out-");
        const env = { EVAL_ACP_MAX_COST_USD: "0.000001", EVAL_ACP_OUT: out, EVAL_ACP_RUNS: "2", EVAL_ACP_TASKS: "ts-01-tag-case" };

        await expect(evalCommand(env)).rejects.toThrow("STOPPED (budget-cost)");

        const [name] = readdirSync(out);

        expect(name.endsWith("-partial.json")).toBe(true);

        const file = JSON.parse(readFileSync(path.join(out, name), "utf8")) as BaselineFile;

        expect(file.complete).toBe(false);
        expect(file.stoppedBecause?.startsWith("budget-cost")).toBe(true);
        expect(file.records).toHaveLength(1);
    });

    const config = (arms: EvalArm[], extra: Partial<EvalConfig> = {}): EvalConfig => {
        return {
            arms,
            budget: { maxRuns: 100 },
            requireCost: true,
            runs: 1,
            tasks: [byId("ts-01-tag-case"), byId("ts-03-overdue"), byId("py-02-total-rounding")],
            ...extra,
        };
    };

    it("stops a run whose agent reports no cost, instead of recording a zero", async () => {
        const silent: EvalArm = {
            id: "silent",
            spawn: ({ workdir }) => {
                const scratch = new Scratch();

                return {
                    dispose: () => {
                        scratch.dispose();
                    },
                    plan: scratch.plan({}, workdir),
                };
            },
        };
        const stop = await failureOf(runEval(config([silent])));

        expect(stop).toBeInstanceOf(EvalStopError);
        expect((stop as EvalStopError).reason).toBe("missing-cost");
        expect((stop as EvalStopError).records).toHaveLength(1);
        expect((stop as EvalStopError).records[0].costUsd).toBeUndefined();

        // With the requirement off the run is recorded, and its cost stays unreported.
        const records = await runEval(config([silent], { requireCost: false, tasks: [byId("ts-01-tag-case")] }));

        expect(records[0].costUsd).toBeUndefined();
        expect(records[0].success).toBe(false);
    });

    const missing: EvalArm = {
        id: "missing",
        spawn: ({ workdir }) => {
            const plan = {
                args: [],
                command: path.join(tmpdir(), "neore-eval-no-such-agent"),
                cwd: workdir,
                env: { PATH: process.env.PATH ?? "" },
                firstParty: false,
                gatewayRoute: false,
                scratch: false,
                secretNames: [],
            };

            return { dispose: () => {}, plan };
        },
    };

    it("stops after agents that do not start, instead of recording failures for the whole set", async () => {
        const stop = await failureOf(runEval(config([missing], { consecutiveErrorLimit: 2 })));

        expect(stop).toBeInstanceOf(EvalStopError);
        expect((stop as EvalStopError).reason).toBe("agent-errors");
        expect((stop as EvalStopError).records).toHaveLength(2);
        expect((stop as EvalStopError).records.every((record) => record.error !== undefined && !record.success)).toBe(true);
    });

    it("counts the errors of each arm on its own, so a working arm cannot hide a dead one", async () => {
        const alive = required(dryArms()[0], "a dry arm");
        const stop = await failureOf(runEval(config([alive, missing], { consecutiveErrorLimit: 2 })));

        expect(stop).toBeInstanceOf(EvalStopError);

        const { message, reason, records } = stop as EvalStopError;
        const working = records.filter((record) => record.arm === "baseline");

        expect(reason).toBe("agent-errors");
        expect(message).toContain("2 runs of missing in a row");
        // The arms take turns: the dead one failed after the working one had run twice, and the working one did not reset its count.
        expect(working).toHaveLength(2);
        expect(working.every((record) => record.error === undefined && ran(record))).toBe(true);
        expect(records.filter((record) => record.arm === "missing").every((record) => !ran(record))).toBe(true);
        // The runs that never started are not samples: they would read as zero turns and a failure.
        expect(toSamples(records)).toHaveLength(2);
    });

    it("counts the plan as tasks x arms x runs", () => {
        expect(plannedRuns({ arms: dryArms(), runs: 5, tasks })).toBe(tasks.length * 2 * 5);
    });
});

describe("a check that cannot run is this machine's failure, not the agent's", () => {
    /** A task whose check is a file with this content, named so: run by a dry arm that never writes the answer. */
    const taskWithCheck = (name: string, content: string): EvalTask => {
        const folder = scratchFolder("neore-eval-check-");

        writeFileSync(path.join(folder, name), content);

        return { ...byId("ts-01-tag-case"), check: path.join(folder, name), dir: folder, id: `infra-${path.basename(folder).slice(-6)}` };
    };
    const quiet = dryArms([{ callScale: 1, id: "quiet", longSuccess: 0, success: 0 }]);
    const left = (task: EvalTask): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith(`neore-eval-${task.id}`));

    it("records a check that exits 127 as unjudged, leaves it out of the statistics and still removes the working copy", async () => {
        const task = taskWithCheck("check.mjs", "process.exit(127);\n");
        const records = await runEval({ arms: quiet, budget: { maxRuns: 10 }, requireCost: true, runs: 1, tasks: [task] });

        expect(records[0].checkError).toContain("not installed");
        expect(records[0].success).toBe(false);
        expect(ran(records[0])).toBe(false);
        expect(toSamples(records)).toEqual([]);
        expect(left(task)).toEqual([]);
    });

    it("records a check that exits 6 (its container did not see the working copy) as unjudged too", async () => {
        const task = taskWithCheck("check.mjs", "process.exit(6);\n");
        const records = await runEval({ arms: quiet, budget: { maxRuns: 10 }, requireCost: true, runs: 1, tasks: [task] });

        expect(records[0].checkError).toContain("did not see the working copy");
        expect(records[0].success).toBe(false);
        expect(ran(records[0])).toBe(false);
        expect(toSamples(records)).toEqual([]);
    });

    it("keeps the line in which a passing check says what the pass rests on", async () => {
        const task = taskWithCheck(
            "check.mjs",
            [
                'console.log("real check: 57 tests passed, 57 named by the task, all of them among them");',
                'console.log("EVAL-CHECK-PASSED " + process.env.EVAL_NONCE);',
            ].join("\n"),
        );
        const records = await runEval({ arms: quiet, budget: { maxRuns: 10 }, requireCost: true, runs: 1, tasks: [task] });

        expect(records[0].success).toBe(true);
        expect(records[0].detail).toBe("real check: 57 tests passed, 57 named by the task, all of them among them");
    });

    it("keeps the names of the failing tests when a long output follows them", async () => {
        const task = taskWithCheck(
            "check.mjs",
            ['console.log("FAIL TestHiddenEveryRefusalIsCounted");', 'console.log("x".repeat(5000));', "process.exit(1);"].join("\n"),
        );
        const records = await runEval({ arms: quiet, budget: { maxRuns: 10 }, requireCost: true, runs: 1, tasks: [task] });

        expect(records[0].success).toBe(false);
        expect(records[0].detail).toContain("FAIL TestHiddenEveryRefusalIsCounted");
    });

    it("keeps only the end of an output longer than the limit", async () => {
        const task = taskWithCheck("check.mjs", ['console.log("first");', `console.log("y".repeat(${String(CHECK_OUTPUT_KEPT + 5000)}));`, 'console.log("last");', "process.exit(1);"].join("\n"));
        const records = await runEval({ arms: quiet, budget: { maxRuns: 10 }, requireCost: true, runs: 1, tasks: [task] });

        expect(records[0].detail).toHaveLength(CHECK_OUTPUT_KEPT);
        expect(records[0].detail).toMatch(ENDS_WITH_LAST_LINE);
        expect(records[0].detail).not.toContain("first");
    });

    it("records a check that cannot even be started the same way, and does not lose the run that finished", async () => {
        const task = taskWithCheck("check.unknown", "");
        const records = await runEval({ arms: quiet, budget: { maxRuns: 10 }, requireCost: true, runs: 1, tasks: [task] });

        expect(records[0].checkError).toContain("no way to run the check");
        expect(records[0].turns).toBeGreaterThan(0);
        expect(left(task)).toEqual([]);
    });

    it("stops, and carries the runs so far, when checks keep failing to run", async () => {
        const task = taskWithCheck("check.mjs", "process.exit(127);\n");
        const stop = await failureOf(runEval({ arms: quiet, budget: { maxRuns: 10 }, consecutiveErrorLimit: 2, requireCost: true, runs: 3, tasks: [task] }));

        expect((stop as EvalStopError).reason).toBe("agent-errors");
        expect((stop as EvalStopError).records).toHaveLength(2);
    });

    it("returns the record of a run whose working copy will not go (a folder still in use on Windows), instead of throwing from the clean-up", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const removed: string[] = [];
        const records = await runEval({
            arms: quiet,
            budget: { maxRuns: 10 },
            removeFolder: (folder) => {
                removed.push(folder);

                throw new Error("EBUSY: resource busy or locked");
            },
            requireCost: true,
            runs: 2,
            tasks: [byId("ts-01-tag-case")],
        });

        // Both runs finished and were recorded; each tried to remove its folder and said it could not.
        expect(records).toHaveLength(2);
        expect(records.every((record) => ran(record) && record.turns > 0)).toBe(true);
        expect(removed).toHaveLength(2);
        expect(warn).toHaveBeenCalledTimes(2);

        for (const folder of removed) {
            rmSync(folder, { force: true, recursive: true });
        }

        warn.mockRestore();
    });

    it("refuses to start when a selected task's tool is missing here, before any run", async () => {
        const out = scratchFolder("neore-eval-out-");
        const noTools = () => false;

        await expect(
            evalCommand({ EVAL_ACP_OUT: out, EVAL_ACP_RUNS: "1", EVAL_ACP_TASKS: "py-01-negative-stock,rs-01-count-words,ts-01-tag-case" }, { probe: noTools }),
        ).rejects.toThrow(
            "python3 is not installed or does not run (needed by 1 of the selected tasks, such as py-01-negative-stock); cargo is not installed or does not run (needed by 1 of the selected tasks, such as rs-01-count-words)",
        );
        expect(readdirSync(out)).toEqual([]);
    });
});

describe("an eval run on Windows", () => {
    it("is refused up front: the checks run there, an agent does not start yet", async () => {
        await expect(evalCommand({}, { platform: "win32" })).rejects.toThrow("not supported on Windows yet");
    });
});

describe("a live run takes nothing for granted", () => {
    it("needs the agents file and both budgets, and spends nothing without them", async () => {
        await expect(evalCommand({ EVAL_ACP_MODE: "live" })).rejects.toThrow("needs EVAL_ACP_AGENTS, EVAL_ACP_MAX_RUNS and EVAL_ACP_MAX_COST_USD");
        await expect(evalCommand({ EVAL_ACP_AGENTS: "/nowhere.json", EVAL_ACP_MAX_RUNS: "10", EVAL_ACP_MODE: "live" })).rejects.toThrow(
            "EVAL_ACP_MAX_COST_USD",
        );
        await expect(evalCommand({ EVAL_ACP_MODE: "weekly" })).rejects.toThrow("dry or live");
    });

    it("reads agents from a file, hands each only the variables it names, and fails before a run when one is unset", async () => {
        const agents = parseLiveAgents(
            JSON.stringify({
                agents: [
                    { args: ["--acp"], command: "/bin/agent", envNames: ["AGENT_KEY"], id: "one" },
                    { command: "/bin/two", id: "two" },
                ],
            }),
        ) as LiveAgent[];

        expect(agents.map((agent) => agent.id)).toEqual(["one", "two"]);
        expect(() => liveArm(agents[0], { PATH: "/bin" })).toThrow("AGENT_KEY is not set");

        const { plan } = await liveArm(agents[0], { AGENT_KEY: "secret-value", OTHER_KEY: "not for it", PATH: "/bin" }).spawn({
            run: 1,
            seed: 1,
            task: tasks[0],
            workdir: "/work",
        });

        // A third-party agent starts from the command in the file, as it always did: no core, no `--policy`, no keys line.
        expect(plan).toMatchObject({
            args: ["--acp"],
            command: "/bin/agent",
            cwd: "/work",
            env: { AGENT_KEY: "secret-value", PATH: "/bin" },
            firstParty: false,
            secretNames: ["AGENT_KEY"],
        });
        expect(plan.env.OTHER_KEY).toBeUndefined();
        expect(plan.secretsLine).toBeUndefined();
        expect(plan.secrets).toBeUndefined();
        expect(plan.args.join(" ")).not.toContain("--policy");
        expect(() => parseLiveAgents('{"agents":[]}')).toThrow("non-empty");
        expect(() => parseLiveAgents('{"agents":[{"id":"Bad Id","command":"x"}]}')).toThrow("unique id");
        expect(() => parseLiveAgents('{"agents":[{"id":"a","command":"x"},{"id":"a","command":"y"}]}')).toThrow("unique id");
    });

    it("selects tasks by id, set or tag, and refuses a name it does not know", () => {
        expect(selectTasks(tasks, "s6").every((task) => task.tags.includes("s6"))).toBe(true);
        expect(selectTasks(tasks, "ts-01-tag-case,rs-01-count-words").map((task) => task.id)).toEqual(["rs-01-count-words", "ts-01-tag-case"]);
        expect(selectTasks(tasks, undefined)).toHaveLength(tasks.length);
        expect(() => selectTasks(tasks, "nope")).toThrow("no task, set or tag named nope");
    });
});

describe("the permission gate of a run", () => {
    const allow = { kind: "allow_once", name: "Allow", optionId: "allow" };
    const always = { kind: "allow_always", name: "Always", optionId: "always" };
    const reject = { kind: "reject_once", name: "Reject", optionId: "reject" };
    const request = (target: string | undefined, offered = [allow, always, reject]) => {
        return {
            agentLabel: "x",
            folder: "/work",
            params: { options: offered, toolCall: { locations: target === undefined ? [] : [{ path: target }] } },
            scrub: (text: string) => text,
            sessionId: "s",
        };
    };
    const allowed = { optionId: "allow", outcome: "selected" };
    const refused = { optionId: "reject", outcome: "selected" };

    it("allows once inside the working copy, refuses outside it, and never picks an always option", async () => {
        const work = scratchFolder("neore-eval-gate-");
        const gate = evalGate(work);
        const inside = path.join(work, "src", "a.ts");

        expect(await gate.ask(request(inside))).toEqual(allowed);
        expect(await gate.ask(request("/etc/passwd"))).toEqual(refused);
        const anotherRun = path.join(tmpdir(), "another-run", "x");

        expect(await gate.ask(request(anotherRun))).toEqual(refused);
        expect(await gate.ask(request(inside, [always]))).toEqual({ outcome: "cancelled" });
        expect(gate.counts).toEqual({ approvals: 1, refusals: 3 });
    });

    it("reads a relative path against the working copy", async () => {
        const gate = evalGate(scratchFolder("neore-eval-gate-"));

        expect(await gate.ask(request("src/a.ts"))).toEqual(allowed);
        expect(await gate.ask(request("../neighbour/a.ts"))).toEqual(refused);
        expect(await gate.ask(request("src/../../neighbour/a.ts"))).toEqual(refused);
    });

    it("follows a symlink in the working copy to where it really leads", async () => {
        const work = scratchFolder("neore-eval-gate-");
        const elsewhere = scratchFolder("neore-eval-elsewhere-");
        const gate = evalGate(work);

        mkdirSync(path.join(work, "src"));
        symlinkSync(elsewhere, path.join(work, "keys"));
        symlinkSync(path.join(work, "src"), path.join(work, "alias"));

        const throughKeys = path.join(work, "keys", "id_ed25519");
        const throughAlias = path.join(work, "alias", "new.ts");

        expect(await gate.ask(request(throughKeys))).toEqual(refused);
        expect(await gate.ask(request("keys/id_ed25519"))).toEqual(refused);
        // A link that stays inside the working copy is fine, and so is a file that does not exist yet.
        expect(await gate.ask(request(throughAlias))).toEqual(allowed);
    });

    it("allows a request that names no path once: it is not a sandbox", async () => {
        const gate = evalGate(scratchFolder("neore-eval-gate-"));

        expect(await gate.ask(request(undefined))).toEqual(allowed);
    });
});

describe("a turn that outgrew the window is the agent's own failure", () => {
    it("reads the code out of the sentence the session itself words, and no other", async () => {
        const { TURN_FAILED_META, turnFailureCode, turnFailureOf } = await import("../session");
        const sentence = (reason: unknown) => turnFailureOf({ _meta: { [TURN_FAILED_META]: { reason } } });

        expect(sentence("context_too_long")).toBe("the agent's model did not answer (context_too_long)");
        expect(turnFailureCode(sentence("context_too_long"))).toBe("context_too_long");
        expect(isContextOverflow(sentence("context_too_long"))).toBe(true);
        expect(isContextOverflow(sentence("rejected"))).toBe(false);
        // A reason that is not a code is worded as "failed", whatever it said.
        expect(isContextOverflow(sentence("Context Too Long"))).toBe(false);
        expect(isContextOverflow("something else (context_too_long)")).toBe(false);
        expect(isContextOverflow("the agent ended the session")).toBe(false);
        expect(isContextOverflow(undefined)).toBe(false);
    });

    it("does not count toward the stop on an agent that cannot run, however many in a row, and a failure that is not one still does", async () => {
        const { TURN_FAILED_META, turnFailureOf } = await import("../session");
        const overflow = required(turnFailureOf({ _meta: { [TURN_FAILED_META]: { reason: "context_too_long" } } }), "a failure sentence");
        const rejected = required(turnFailureOf({ _meta: { [TURN_FAILED_META]: { reason: "rejected" } } }), "a failure sentence");
        const record = (error: string): RunRecord => {
            return { approvals: 0, arm: "baseline", error, peakContextTokens: 0, prompts: 1, refusals: 0, run: 1, success: false, taskId: "t", timedOut: false, tokens: 0, toolCalls: 0, turns: 1, wallMs: 1 };
        };
        const config: EvalConfig = { arms: [], budget: { maxRuns: 100 }, requireCost: false, runs: 1, tasks: [] };
        let progress: Progress = { errorsInARow: {}, spent: 0 };

        for (let index = 0; index < 5; index += 1) {
            const step = stopAfter(record(overflow), progress, config, []);

            expect(step.stop).toBeUndefined();
            ({ progress } = step);
        }

        // The same three in a row with another reason stop the eval.
        let stopped = false;

        for (let index = 0; index < 3; index += 1) {
            const step = stopAfter(record(rejected), progress, config, []);

            stopped = step.stop !== undefined;
            ({ progress } = step);
        }

        expect(stopped).toBe(true);
    });
});

describe("the cost the agent called approximate", () => {
    const task = byId("ts-01-tag-case");
    const ran1 = async (spawner?: EvalConfig["spawner"]) => {
        const records = await runEval({ arms: dryArms().slice(0, 1), budget: { maxRuns: 5 }, requireCost: false, runs: 1, ...(spawner !== undefined && { spawner }), tasks: [task] });

        return required(records[0], "a record");
    };

    it("is recorded on the run when a usage update of the agent carries the marker, through the real session, and on no other", async () => {
        const marked = await ran1((plan, key) => spawnAgent({ ...plan, env: { ...plan.env, FAKE_AGENT_EVAL_COST_APPROXIMATE: "1" } }, key));
        const plain = await ran1();

        expect(marked.costApproximate).toBe(true);
        expect(marked.costUsd).toBeGreaterThan(0);
        expect(plain).not.toHaveProperty("costApproximate");
    });
});

describe("the reasoning effort of an agent", () => {
    const task = byId("ts-01-tag-case");

    it("is parsed from a first-party entry of the agents file, and refused anywhere else or with a value the agent does not offer", () => {
        const route = { keyEnv: "A_KEY", model: "a-model", price: [2, 10], provider: "anthropic" };
        const entry = (extra: Record<string, unknown>, kind: string | null = "first-party") => JSON.stringify({ agents: [{ id: "one", ...(kind !== null && { kind, route }), ...(kind === null && { command: "/bin/agent" }), ...extra }] });

        expect(parseLiveAgents(entry({ effort: "medium" }))[0]).toMatchObject({ effort: "medium" });
        expect(parseLiveAgents(entry({}))[0]).not.toHaveProperty("effort");
        expect(() => parseLiveAgents(entry({ effort: "default" }))).toThrow("effort is low, medium, high");
        expect(() => parseLiveAgents(entry({ effort: "extreme" }))).toThrow("effort is low, medium, high");
        expect(() => parseLiveAgents(entry({ effort: "medium" }, null))).toThrow("a command entry has none");
    });

    it("is set once through the agent's session option before the first prompt, and only when the entry names one", async () => {
        const log = path.join(scratchFolder("neore-eval-effort-"), "agent.log");
        const spawner: EvalConfig["spawner"] = (plan, key) => spawnAgent({ ...plan, env: { ...plan.env, FAKE_AGENT_EFFORT: "1", FAKE_AGENT_LOG: log } }, key);
        const [dry] = dryArms();
        const run = async (effort?: string) =>
            required(await runEval({ arms: [{ ...required(dry, "an arm"), ...(effort !== undefined && { effort }) }], budget: { maxRuns: 5 }, requireCost: false, runs: 1, spawner, tasks: [task] }), "records")[0];
        const lines = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((text) => JSON.parse(text) as Record<string, unknown>);

        expect(required(await run(), "a record").error).toBeUndefined();
        expect(lines().some((line) => "setConfigOption" in line)).toBe(false);

        const record = required(await run("medium"), "a record");

        expect(record.error).toBeUndefined();
        expect(lines().filter((line) => "setConfigOption" in line)).toEqual([{ setConfigOption: { configId: "effort", sessionId: "fake-session-1", value: "medium" } }]);
    }, FOUR_RUNS_MS);

    it("fails the run when the agent does not offer the setting, instead of running at its default", async () => {
        const [dry] = dryArms();
        const records = await runEval({ arms: [{ ...required(dry, "an arm"), effort: "medium" }], budget: { maxRuns: 5 }, requireCost: false, runs: 1, tasks: [task] });

        expect(required(records[0], "a record").error).toBe("the agent does not offer that choice");
    }, FOUR_RUNS_MS);
});

describe("the cache tokens and the cost cap of a run", () => {
    const usageFrame = (meta: unknown): string => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { _meta: meta, sessionUpdate: "usage_update", size: 10, used: 5 } } });

    it("reads the cache tokens of a usage update and of nothing else", () => {
        expect(cacheTokensOf(usageFrame({ "neore/cacheTokens": { creation: 7, read: 3 } }))).toEqual({ creation: 7, read: 3 });
        expect(cacheTokensOf(usageFrame({ "neore/cacheTokens": { read: 3 } }))).toBeUndefined();
        expect(cacheTokensOf(usageFrame({}))).toBeUndefined();
        expect(cacheTokensOf(JSON.stringify({ method: "session/update", params: { update: { _meta: { "neore/cacheTokens": { creation: 1, read: 1 } }, sessionUpdate: "agent_message_chunk" } } }))).toBeUndefined();
        expect(cacheTokensOf("neore/cacheTokens is not json")).toBeUndefined();
    });

    it("counts a run past its cost cap as capped, sends no later prompt and still lets the check judge it", async () => {
        const [arm] = dryArms();
        const records = await runEval({ arms: [required(arm, "an arm")], budget: { maxRuns: 5 }, requireCost: true, runMaxCostUsd: 1e-12, runs: 1, tasks: [byId("s3a-ts-priority")] });
        const record = required(records[0], "a record");

        expect(record.costCapped).toBe(true);
        expect(record.error).toBeUndefined();
        expect(record.prompts).toBeLessThan(required(byId("s3a-ts-priority").prompts.length, "prompts"));
    }, FOUR_RUNS_MS);

    it("takes the arm's cache correction off the cost the budget reads", () => {
        const record = { costExactUsd: 1, costUsd: 3 } as RunRecord;
        const config = { arms: [], budget: { maxCostUsd: 10, maxRuns: 5 }, requireCost: false, runs: 1, tasks: [] } as EvalConfig;

        expect(stopAfter(record, { errorsInARow: {}, spent: 0 }, config, []).progress.spent).toBe(1);
    });

    it("keeps one transcript file of the agent's frames per run when a folder is named", async () => {
        const folder = scratchFolder("neore-eval-transcripts-");
        const [arm] = dryArms();

        await runEval({ arms: [required(arm, "an arm")], budget: { maxRuns: 5 }, requireCost: true, runs: 1, tasks: [byId("ts-01-tag-case")], transcriptsDir: folder });

        const files = readdirSync(folder);

        expect(files).toHaveLength(1);

        const file = required(files[0], "a file");
        const frames = readFileSync(path.join(folder, file), "utf8");

        expect(frames).toContain("usage_update");
    }, FOUR_RUNS_MS);
});

describe("a run that reaches the prompt limit", () => {
    const hangs = { callScale: 0.2, hangs: true, id: "hangs", longSuccess: 1, noCost: true, success: 1 };
    const plain = { callScale: 0.2, id: "plain", longSuccess: 1, success: 1 };

    it("is a failed run with the cost the proxy metered, and the eval goes on to the next arm", async () => {
        const task = { ...byId("ts-01-tag-case"), promptTimeoutMs: 700 };
        const recovered: unknown[] = [];
        const records = await runEval({
            arms: dryArms([hangs, plain]),
            budget: { maxRuns: 10 },
            // The run's own prompt limit is the task's (700 ms), not this one.
            promptTimeoutMs: 600_000,
            recoverCost: (run) => {
                recovered.push(run);

                return run.arm === "hangs" ? 0.37 : undefined;
            },
            recoverSettleMs: 10,
            requireCost: true,
            runs: 1,
            tasks: [task],
        });
        const [stuck, fine] = records;

        expect(records.map((record) => record.arm)).toEqual(["hangs", "plain"]);
        expect(stuck).toMatchObject({ costFromProxy: true, costUsd: 0.37, success: false, timedOut: true });
        expect(stuck?.error).toBeUndefined();
        expect(fine).toMatchObject({ success: true, timedOut: false });
        expect(fine).not.toHaveProperty("costFromProxy");
        expect(recovered).toHaveLength(1);
        expect(recovered[0]).toMatchObject({ arm: "hangs", taskId: "ts-01-tag-case" });
        expect((recovered[0] as { workdirName: string }).workdirName).toMatch(TAG_CASE_FOLDER);
    }, FOUR_RUNS_MS);

    it("stops the eval as a cost gap when the proxy has no line for it either", async () => {
        const task = { ...byId("ts-01-tag-case"), promptTimeoutMs: 700 };
        const stop = await failureOf(runEval({ arms: dryArms([hangs]), budget: { maxRuns: 10 }, recoverCost: () => undefined, recoverSettleMs: 10, requireCost: true, runs: 1, tasks: [task] }));

        expect(stop).toBeInstanceOf(EvalStopError);
        expect((stop as EvalStopError).reason).toBe("missing-cost");
    }, FOUR_RUNS_MS);

    it("stops as before when nothing can recover the cost", async () => {
        const task = { ...byId("ts-01-tag-case"), promptTimeoutMs: 700 };
        const stop = await failureOf(runEval({ arms: dryArms([hangs]), budget: { maxRuns: 10 }, requireCost: true, runs: 1, tasks: [task] }));

        expect((stop as EvalStopError).reason).toBe("missing-cost");
    }, FOUR_RUNS_MS);
});
