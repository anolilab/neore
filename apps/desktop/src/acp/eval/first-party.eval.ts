/**
 * `pnpm --filter @neore/desktop eval:acp:first-party`: the first-party arm against the real thing. The `device-core` addon is loaded in this
 * Node process, the `neore-host` binary comes from the host bundle, and the model is a scripted one on 127.0.0.1: no key, no network beyond the
 * loopback. It needs the addon built (`pnpm --filter @neore/device-core-node run build`) and a bundle for this machine
 * (`node scripts/host-bundle.mjs build <target>`, then `manifest --allow-partial`), and is skipped, with the reason, when they are not;
 * `NEORE_REQUIRE_FIRST_PARTY_EVAL=1` (the CI job sets it) makes a missing one a failure.
 *
 * It runs under Vitest with no time limit (`vitest.eval.config.ts`): the first plan of a process hashes the host binary and asks the login
 * shell for its `PATH`, and a run starts a real agent. The tests that fake the core are `first-party.test.ts`, in the ordinary suite.
 */

import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { ArmName } from "./arms";
import { ARMS } from "./arms";
import type { AgentFactsOf } from "./baseline";
import { buildBaseline } from "./baseline";
import { evalCommand } from "./command";
import { armIdOf, dryFirstPartyArm } from "./dry-run";
import { defaultHostBundle, hostBundleFrom } from "./first-party";
import type { AgentFacts, RunRecord } from "./runner";
import { runEval } from "./runner";
import type { ListedModel, ScriptedModel } from "./scripted-model";
import { COMPLETION_TOKENS, FIND_TOOL, loopStepsOf, OUTLINE_TOOL, PATCH_TOOL, PLAN_TOOL, PROCESS_TOOL, PROMPT_TOKENS_BASE, PROMPT_TOKENS_STEP, scriptOf, SEARCH_TOOL, WARNING_MARK } from "./scripted-model";
import type { EvalTask, SetName } from "./tasks";
import { loadTasks, tasksOfSet } from "./tasks";
import { firstPartyUnavailable, mustRun, required, scratchFolders, unconfinedOk } from "./test-support";
import { toolProblem } from "./workspace";

const PLANTED = "sk-test-planted";
/** The start of a notes block as the agent writes it: a blank line, the heading with its code, a first note. */
const NOTES_BLOCK = /\n\n\[notes [0-9a-f]{32}\]\n- [^\n]/u;
const task = required(
    loadTasks().find((candidate) => candidate.id === "ts-01-tag-case"),
    "ts-01-tag-case",
);
const scratchFolder = scratchFolders();

const why = firstPartyUnavailable(scratchFolder);
const skipped = why === undefined ? "" : ` (skipped: ${why})`;
const SCRIPTED_ADDRESS = /^http:\/\/127\.0\.0\.1:\d+\/run\/\d+\/v1$/u;

/** What the file must say about confinement here: sandboxed where this machine has a sandbox (macOS, Linux), unconfined and noted on Windows. */
const expectConfinement = (facts: AgentFacts | AgentFactsOf | undefined, notes: string[]): void => {
    const shell = (facts as AgentFacts | undefined)?.firstParty?.shell;

    if (process.platform === "win32") {
        expect(shell?.confinement).toBe("unconfined");
        expect(shell?.networkEnforced).toBe(false);
        expect(notes.join("\n")).toContain("UNCONFINED");
    } else if (process.env.EVAL_ACP_ALLOW_UNCONFINED !== "1") {
        expect(shell?.confinement).toBe("sandboxed");
        expect(shell?.networkEnforced).toBe(true);
        expect(shell?.sandboxUnavailable).toBeNull();
        expect(notes).toEqual([]);
    }
};

describe("the real start path", () => {
    it.runIf(mustRun)("is available here, so these tests cannot be skipped by accident", () => {
        expect(why).toBeUndefined();
    });

    it.skipIf(why !== undefined)(`plans a start exactly as the app does: the checked binary, the core's policy argument, the keys line, and no key in the environment${skipped}`, async () => {
        const arm = dryFirstPartyArm({ allowUnconfined: unconfinedOk, key: PLANTED, tempRoot: scratchFolder("neore-eval-temp-") });
        const work = scratchFolder("neore-eval-work-");

        mkdirSync(path.join(work, "src"), { recursive: true });

        const spawned = await arm.spawn({ run: 1, seed: 1, task, workdir: work });

        try {
            const { plan } = spawned;

            expect(plan.firstParty).toBe(true);
            expect(plan.args[0]).toBe("agent");
            expect(plan.args[1]).toBe("--policy");
            // The policy is the core's JSON: one approved folder, this working copy, keys from stdin.
            const policy = JSON.parse(plan.args[2]) as { roots: string[]; secrets: string };

            expect(policy.secrets).toBe("stdin");
            expect(policy.roots).toHaveLength(1);
            expect(path.basename(policy.roots[0])).toBe(path.basename(work));
            expect(plan.secretsLine).toContain(PLANTED);
            expect(plan.secretsLine?.endsWith("\n")).toBe(true);
            expect(Object.values(plan.env)).not.toContain(PLANTED);
            expect(JSON.stringify(plan.args)).not.toContain(PLANTED);
            expect(plan.env.OPENAI_BASE_URL).toMatch(SCRIPTED_ADDRESS);
            expect(plan.env.NEORE_AGENT_PRICE).toBe("1,4");
        } finally {
            spawned.dispose();
            await arm.close?.();
        }
    });

    it.skipIf(why !== undefined)(`checks the host binary before anything is paid for: a bundle whose checksum does not match refuses at prepare${skipped}`, async () => {
        const real = hostBundleFrom(process.env) ?? defaultHostBundle();
        const bundle = scratchFolder("neore-eval-bundle-");

        // The real manifest, and in place of each binary a file that is not the one the manifest hashes.
        for (const name of readdirSync(real)) {
            if (name === "manifest.json") {
                copyFileSync(path.join(real, name), path.join(bundle, name));
            } else {
                writeFileSync(path.join(bundle, name), "not the binary the manifest hashes");
            }
        }

        const arm = dryFirstPartyArm({ allowUnconfined: unconfinedOk, hostBundle: bundle, key: PLANTED, tempRoot: scratchFolder("neore-eval-temp-") });

        try {
            await expect(arm.prepare()).rejects.toThrow("cannot start the agent");
        } finally {
            await arm.close?.();
        }
    });

    it.skipIf(why !== undefined)(`accepts the network tier "dependencies" only where the core can enforce it${skipped}`, async () => {
        const arm = dryFirstPartyArm({ allowUnconfined: unconfinedOk, key: PLANTED, network: "dependencies", tempRoot: scratchFolder("neore-eval-temp-") });

        try {
            if (process.platform === "darwin") {
                const facts = await arm.prepare();

                expect(facts.firstParty?.shell.networkTier).toBe("dependencies");
            } else {
                await expect(arm.prepare()).rejects.toThrow('network tier "dependencies" cannot be enforced');
            }
        } finally {
            await arm.close?.();
        }
    });

    /** One run of the task by the real agent against the scripted model; what the model was asked, and what the file would say. */
    const scriptedRun = async (models?: ListedModel[]) => {
        let model: ScriptedModel | undefined;
        const temporaryRoot = scratchFolder("neore-eval-temp-");
        const arm = dryFirstPartyArm({
            allowUnconfined: unconfinedOk,
            key: PLANTED,
            ...(models !== undefined && { models }),
            onModel: (running) => {
                model = running;
            },
            tempRoot: temporaryRoot,
        });
        const records = await runEval({ arms: [arm], budget: { maxRuns: 1 }, requireCost: true, runs: 1, tasks: [task] });
        const facts = await arm.prepare();

        await arm.close?.();

        // The core's data folder held the key the eval set: it is gone with the run.
        expect(readdirSync(temporaryRoot)).toEqual([]);

        return { facts, file: buildBaseline({ agents: [facts], mode: "dry", records, runsPerTask: 1, tasks: [task] }), only: records[0], seen: required(model, "the scripted model").requests() };
    };

    /** The cost of the scripted run at `input` and `output` US dollars per token. */
    const costAt = (input: number, output: number): number => {
        const calls = scriptOf(task).length + 1;
        const promptTokens = Array.from({ length: calls }, (_, index) => PROMPT_TOKENS_BASE + PROMPT_TOKENS_STEP * index).reduce((sum, value) => sum + value, 0);

        return promptTokens * input + COMPLETION_TOKENS * calls * output;
    };

    it.skipIf(why !== undefined)(
        `runs a task end to end: a tool-calling turn, the task's own check, a dollar cost the agent worked out, the key seen only as a bearer token${skipped}`,
        async () => {
            const { facts, file, only, seen } = await scriptedRun();

            expect(only.error, only.detail).toBeUndefined();
            expect(only.success, only.detail).toBe(true);
            expect(only.toolCalls).toBeGreaterThanOrEqual(scriptOf(task).length);

            // Cost: the agent's own, from the route's price and the tokens the scripted model reported (US dollars per million tokens, 1 and 4).
            expect(only.costUsd).toBeCloseTo(costAt(1 / 1_000_000, 4 / 1_000_000), 9);

            expect(seen).toHaveLength(scriptOf(task).length + 1);
            expect(seen.every((request) => request.authorization === `Bearer ${PLANTED}`)).toBe(true);
            // The list offered other models first: the agent asked for the route's own.
            expect(seen.every((request) => request.model === "scripted")).toBe(true);
            // The shell ran in whatever confinement this machine offers and its output came back to the model.
            expect(seen.at(-1)?.toolResults.join("\n")).toContain("neore-eval-scripted");

            expect(file.agents[0]).toMatchObject({ firstParty: { modelRoute: "openai:scripted" }, kind: "first-party" });
            expect(file.warning).toContain("real first-party agent against a scripted model");
            expect(file.warning).not.toContain("fake agent");
            expect(JSON.stringify(file)).not.toContain(PLANTED);
            expectConfinement(facts, file.notes);
        },
    );

    it.skipIf(why !== undefined)(
        `prices the route's model from the route, whatever the model list says about it, so the price the file records is the price that ran${skipped}`,
        async () => {
            // A gateway that lists its own price for the model (here 2 and 8 US dollars per million tokens): the agent starts the route's model as a
            // typed id, which replaces its list entry, so the route's 1 and 4 are the ones the cost is worked out from.
            const { file, only, seen } = await scriptedRun([{ id: "scripted-other-small" }, { id: "scripted", pricing: { completion: 0.000008, prompt: 0.000002 } }]);

            expect(only.success, only.detail).toBe(true);
            expect(seen.every((request) => request.model === "scripted")).toBe(true);
            expect(only.costUsd).toBeCloseTo(costAt(1 / 1_000_000, 4 / 1_000_000), 9);
            expect(file.agents[0]).toMatchObject({ firstParty: { priceUsdPerMillion: { input: 1, output: 4 } } });
        },
    );

    it.skipIf(why !== undefined)(
        `runs through eval:acp itself: a baseline file with the platform, the agent kind and the sandbox facts, and no key in it or in the log${skipped}`,
        async () => {
            const out = scratchFolder("neore-eval-out-");
            const lines: string[] = [];
            const env = {
                EVAL_ACP_AGENT_KIND: "first-party",
                ...(unconfinedOk && { EVAL_ACP_ALLOW_UNCONFINED: "1" }),
                EVAL_ACP_OUT: out,
                EVAL_ACP_RUNS: "1",
                EVAL_ACP_TASKS: task.id,
            };
            const { file, path: written } = await evalCommand(env, {
                log: (line) => {
                    lines.push(line);
                },
            });

            expect(file.complete, file.problems.join("; ")).toBe(true);
            expect(file.platform).toBe(process.platform);
            expect(file.records[0].success).toBe(true);
            expect(file.records[0].costUsd).toBeGreaterThan(0);
            expect(file.agents[0]).toMatchObject({ firstParty: { endpointHost: null, modelRoute: "openai:scripted", shell: { networkTier: "off" } }, id: "first-party", kind: "first-party" });
            expect(lines.join("\n")).toContain("the first-party agent, model openai:scripted");
            expect(readFileSync(required(written, "a baseline file"), "utf8")).not.toContain("sk-dry-run-key");
            expect(lines.join("\n")).not.toContain("sk-dry-run-key");
            expectConfinement(file.agents[0], file.notes);
        },
    );
});

/** What `find_files` and `search` answer when they found something (`device-core/src/agent/toolkit/search.rs`). */
const FILES_FOUND = /^\d+ file\(s\)\n/u;
const MATCHES_FOUND = /^[1-9]\d* match\(es\) in \d+ file\(s\)\n/u;
/** What `outline` and `plan` answer when they worked (`outline.rs`, `plan.rs`). */
const OUTLINE_FOUND = /^\S+: \d+ lines, [A-Za-z/]+, [1-9]\d* declaration\(s\)/u;
const PLAN_SHOWN = /^plan updated: \d+ of [1-9]\d* done, \d+ in progress, \d+ pending$/u;
/** What a read of the first process answers when it worked (`process.rs`). */
const PROCESS_READ = /^process p1 is running: bytes \d+\.\.\d+ of \d+\n/u;

/** What the process tool says of the first process, in any of its answers. */
const PROCESS_TOUCHED = /^(?:started process|process|stopped) p?1/u;

/**
 * What a stop answers for a background process it ended (`process.rs#stop_process`): where a process is ended by a signal, that signal
 * ("was ended by SIGTERM"); on Windows there are no signals, so the process has only the exit code the kill left, or "ended" when the system
 * gave none.
 */
const PROCESS_STOPPED = process.platform === "win32" ? /^stopped p1: it (?:exited with code -?\d+|ended); /u : /^stopped p1: it was ended by /u;
const ARM_TOOLS = [PATCH_TOOL, SEARCH_TOOL, FIND_TOOL, OUTLINE_TOOL, PLAN_TOOL];

/** The agent as it is and with `arm` on, each behind its own scripted model, run on `tasks` once: what each model was asked, and the turns. */
const runPair = async (arm: ArmName, tasks: EvalTask[]) => {
    const seen: Record<"off" | "on", ScriptedModel[]> = { off: [], on: [] };
    const options = { allowUnconfined: unconfinedOk, key: PLANTED };
    const off = dryFirstPartyArm({
        ...options,
        onModel: (model) => {
            seen.off.push(model);
        },
    });
    const on = dryFirstPartyArm({
        ...options,
        arms: [arm],
        id: armIdOf(arm),
        onModel: (model) => {
            seen.on.push(model);
        },
    });
    const records = await runEval({ arms: [off, on], budget: { maxRuns: 20 }, requireCost: true, runs: 1, tasks });

    await off.close?.();
    await on.close?.();

    expect(tasks.length).toBeGreaterThan(0);
    expect(records.filter((record) => !record.success).map((record) => `${record.arm} ${record.taskId}: ${record.detail ?? record.error ?? ""}`)).toEqual([]);

    const requestsOf = (models: ScriptedModel[]) => models.flatMap((model) => model.requests());
    const turns = (id: string): number => records.filter((record) => record.arm === id).reduce((sum, record) => sum + record.turns, 0);

    return { models: seen, off: requestsOf(seen.off), on: requestsOf(seen.on), turnsOff: turns("first-party"), turnsOn: turns(armIdOf(arm)) };
};

/** `EVAL_ACP_ARM=arm` over `ids`: a complete file that records which arm was on and compares it with the agent as it is on `set`. */
const expectComparedByCommand = async (arm: ArmName, ids: string[], set: SetName): Promise<void> => {
    const { file } = await evalCommand({
        EVAL_ACP_AGENT_KIND: "first-party",
        EVAL_ACP_ARM: arm,
        ...(unconfinedOk && { EVAL_ACP_ALLOW_UNCONFINED: "1" }),
        EVAL_ACP_OUT: scratchFolder("neore-eval-out-"),
        EVAL_ACP_RUNS: "1",
        EVAL_ACP_TASKS: ids.join(","),
    });

    expect(file.complete, file.problems.join("; ")).toBe(true);
    expect(file.agents.map((agent) => ("firstParty" in agent ? agent.firstParty?.arms : undefined))).toEqual([[], [arm]]);
    expect(file.comparisons.filter((entry) => entry.baseline === "first-party" && entry.feature === armIdOf(arm) && entry.set === set)).toHaveLength(1);
    expect(file.comparisons.some((entry) => entry.set === "all")).toBe(true);
    // Another arm's comparison is not judged by an arm's own rule, whatever set it covers.
    expect(file.comparisons.every((entry) => (ARMS[arm].judgedAs === undefined ? entry.judgedAs === undefined : entry.judgedAs === undefined || entry.set === ARMS[arm].set))).toBe(true);
};

describe("the s4a arm against the real agent", () => {
    const runnable = tasksOfSet(loadTasks(), "s4a").filter((entry) => toolProblem(entry) === undefined);

    it.skipIf(why !== undefined)(`offers apply_patch, search, find_files, outline and plan only with the arm on, and the scripted patch passes the checks of the tagged tasks in fewer calls${skipped}`, async () => {
        const run = await runPair("s4a", runnable);

        // Off: the five tools, exactly (the shell tool is `bash` or `powershell`), and none of the arm's.
        expect(run.off.length).toBeGreaterThan(0);
        expect(run.off.every((request) => request.tools.length === 5 && ARM_TOOLS.every((tool) => !request.tools.includes(tool)))).toBe(true);
        // On: the same five and the arm's five.
        expect(run.on.every((request) => request.tools.length === 10 && ARM_TOOLS.every((tool) => request.tools.includes(tool)))).toBe(true);

        // The arm's tools ran and gave real answers, not refusals: files found, matches found, declarations found, a plan shown, files changed.
        const results = run.on.flatMap((request) => request.toolResults);

        expect(results.some((result) => FILES_FOUND.test(result))).toBe(true);
        expect(results.some((result) => MATCHES_FOUND.test(result))).toBe(true);
        expect(results.some((result) => OUTLINE_FOUND.test(result))).toBe(true);
        expect(results.some((result) => PLAN_SHOWN.test(result))).toBe(true);
        expect(results.some((result) => result.includes("applied "))).toBe(true);
        expect(run.turnsOn).toBeLessThan(run.turnsOff);
    });

    it.skipIf(why !== undefined)(`is compared with the agent as it is by EVAL_ACP_ARM, on its own set, and the file records which arm was on${skipped}`, async () => {
        await expectComparedByCommand(
            "s4a",
            runnable.map((entry) => entry.id),
            "s4a",
        );
    });
});

describe("the s4b arm against the real agent", () => {
    // `s4b-ts-exports` writes into a folder the working copy lacks, which the scripted model cannot make (`write_file` makes none): no
    // scripted run of it passes, with the arm on or off (its script is pinned in `first-party.test.ts`).
    const runnable = tasksOfSet(loadTasks(), "s4b").filter((entry) => (entry.tags.includes("long-running") || entry.tags.includes("parallel")) && entry.id !== "s4b-ts-exports" && toolProblem(entry) === undefined);

    it.skipIf(why !== undefined)(
        `offers process only with the arm on, and the scripted run makes several calls in one reply, starts, reads and stops a real background process and passes the checks${skipped}`,
        async () => {
            const run = await runPair("s4b", runnable);

            // Off: the five tools, exactly. On: the same five and `process`.
            expect(run.off.every((request) => request.tools.length === 5 && !request.tools.includes(PROCESS_TOOL))).toBe(true);
            expect(run.on.every((request) => request.tools.length === 6 && request.tools.includes(PROCESS_TOOL))).toBe(true);

            // The process ran for real, not a refusal: started, read, stopped.
            const results = run.on.flatMap((request) => request.toolResults);

            // Each failure shows what the process tool answered, since which wording a stop gets depends on the platform.
            const answered = `the process tool answered: ${JSON.stringify(results.filter((result) => PROCESS_TOUCHED.test(result)))}`;

            expect(
                results.some((result) => result.startsWith("started process p1 ")),
                answered,
            ).toBe(true);
            expect(
                results.some((result) => PROCESS_READ.test(result)),
                answered,
            ).toBe(true);
            expect(
                results.some((result) => PROCESS_STOPPED.test(result)),
                answered,
            ).toBe(true);

            // The model made several calls in one reply (a request that follows such a reply holds all their results, so its step jumps
            // by more than one), on the arm and never without it. That the agent ran them together is pinned in device-core's
            // `agent_parallel` tests, not here. The one parallel task a scripted run can pass (`s4b-py-parallel-count`) issues the look and one
            // read together; no reply of several writes is made.
            const several = (models: ScriptedModel[]) => models.some((model) => model.requests().some((request, at, all) => at > 0 && request.step - all[at - 1].step > 1));

            if (runnable.some((entry) => entry.tags.includes("parallel"))) {
                expect(several(run.models.on)).toBe(true);
            }

            expect(several(run.models.off)).toBe(false);
        },
    );
});

describe("the s2 arm against the real agent", () => {
    // One shared TypeScript task: the notes do not depend on the repository, and the suite runs real agents.
    const picked = tasksOfSet(loadTasks(), "all")
        .filter((entry) => entry.tags.includes("shared") && entry.tags.includes("ts") && toolProblem(entry) === undefined)
        .slice(0, 1);

    it.skipIf(why !== undefined)(`adds notes to the results only with the arm on, and changes no call and no tool list${skipped}`, async () => {
        const run = await runPair("s2", picked);
        const results = (requests: typeof run.on): string[] => requests.flatMap((request) => request.toolResults);

        // No tool is added and the script is the same, so the arm changes what a result says and nothing else.
        expect(run.off.length).toBeGreaterThan(0);
        expect(run.on.map((request) => request.tools)).toEqual(run.off.map((request) => request.tools));
        expect(run.turnsOn).toBe(run.turnsOff);

        // Off: no result carries a note, not even a newline more than the tool made. On: the command result carries its status and
        // what changed, under a heading with the code the agent announces.
        expect(results(run.off).some((result) => result.includes("[notes "))).toBe(false);
        expect(results(run.on).some((result) => NOTES_BLOCK.test(result) && result.includes("exit status 0; no file changed"))).toBe(true);
        expect(results(run.on).filter((result) => result.includes("[notes ")).every((result) => NOTES_BLOCK.test(result))).toBe(true);
    });

    it.skipIf(why !== undefined)(`is compared with the agent as it is by EVAL_ACP_ARM=s2, on the whole set, and the file records which arm was on${skipped}`, async () => {
        await expectComparedByCommand(
            "s2",
            picked.map((entry) => entry.id),
            "all",
        );
    });
});

describe("the s6 arm against the real agent", () => {
    const runnableOf = (name: "s6" | "shared") => (name === "s6" ? tasksOfSet(loadTasks(), "s6") : loadTasks().filter((entry) => entry.tags.includes("shared"))).filter((entry) => toolProblem(entry) === undefined);
    const options = { allowUnconfined: unconfinedOk, key: PLANTED };
    const turnsOf = (records: RunRecord[], arm: string, id: string): number => required(records.find((record) => record.arm === arm && record.taskId === id), `${arm} ${id}`).turns;
    /** How many steps of a loop fixture's loop a model has taken when it has made its `nth` failing step. */
    const takenAt = (entry: EvalTask, nth: number): number => {
        let seen = 0;

        for (const [index, step] of loopStepsOf(entry).entries()) {
            seen += step.fails === true ? 1 : 0;

            if (seen === nth) {
                return index + 1;
            }
        }

        throw new Error(`${entry.id} has no failing step ${String(nth)}`);
    };
    const warnedAt = (entry: EvalTask): number => (entry.tags.includes("alternating") ? 4 : 3);
    const stoppedAt = (entry: EvalTask): number => (entry.tags.includes("alternating") ? 6 : 5);

    it.skipIf(why !== undefined)(
        `warns at the third identical failing step and at the fourth of a pair taking turns, and a model that heeds it finishes in fewer turns, with the same success${skipped}`,
        async () => {
            const seen: ScriptedModel[] = [];
            const off = dryFirstPartyArm(options);
            const on = dryFirstPartyArm({ ...options, arms: ["s6"], id: armIdOf("s6"), onModel: (model) => {
                    seen.push(model);
                } });
            const runnable = runnableOf("s6");
            const records = await runEval({ arms: [off, on], budget: { maxRuns: 20 }, requireCost: true, runs: 1, tasks: runnable });

            await off.close?.();
            await on.close?.();

            expect(runnable.length).toBeGreaterThan(0);
            expect(records.filter((record) => !record.success).map((record) => `${record.arm} ${record.taskId}: ${record.detail ?? record.error ?? ""}`)).toEqual([]);

            for (const entry of runnable) {
                const whole = scriptOf(entry).length + 1;

                // Off: the whole loop. On: the loop up to the warning, then the answer: the steps after the warning are the loop's remaining ones, skipped.
                expect(turnsOf(records, "first-party", entry.id), entry.id).toBe(whole);
                expect(turnsOf(records, armIdOf("s6"), entry.id), entry.id).toBe(whole - (loopStepsOf(entry).length - takenAt(entry, warnedAt(entry))));
            }

            const results = seen.flatMap((model) => model.requests().flatMap((request) => request.toolResults));

            expect(results.some((result) => result.includes("this is the third identical failing step; change approach"))).toBe(true);
            expect(results.some((result) => result.includes("took turns between the same two failures; change approach"))).toBe(runnable.some((entry) => entry.tags.includes("alternating")));
            expect(records.some((record) => record.loopStopped === true)).toBe(false);
        },
    );

    it.skipIf(why !== undefined)(
        `stops a model that ignores the warning at the fifth identical repeat, or the sixth step of a pair, and the run is judged and not counted as one that could not run${skipped}`,
        async () => {
            const seen: ScriptedModel[] = [];
            const on = dryFirstPartyArm({ ...options, arms: ["s6"], id: armIdOf("s6"), ignoreWarnings: true, onModel: (model) => {
                    seen.push(model);
                } });
            const runnable = runnableOf("s6");
            const records = await runEval({ arms: [on], budget: { maxRuns: 20 }, requireCost: true, runs: 1, tasks: runnable });

            await on.close?.();

            expect(runnable.length).toBeGreaterThan(0);

            for (const entry of runnable) {
                const record = required(records.find((candidate) => candidate.taskId === entry.id), entry.id);

                // Judged by its own check, which fails: the loop was left unsolved. Never `error`, which is a run that could not run.
                expect(record.error, entry.id).toBeUndefined();
                expect(record.checkError, entry.id).toBeUndefined();
                expect(record.success, entry.id).toBe(false);
                // The list, the command, the loop up to the stopping step and the prompt's one answer; and the run says it was stopped.
                expect(record.turns, entry.id).toBe(2 + takenAt(entry, stoppedAt(entry)) + 1);
                expect(record.loopStopped, entry.id).toBe(true);
            }

            const requests = seen.flatMap((model) => model.requests());

            // No model call after the stop: the stopping step's result is never sent.
            expect(Math.max(...requests.map((request) => request.step))).toBeLessThanOrEqual(2 + Math.max(...runnable.map((entry) => takenAt(entry, stoppedAt(entry)))) - 1);
        },
    );

    it.skipIf(why !== undefined)(
        `does not stop a model whose failing call fails with a different message after each fix, and with no arm nothing is added to any result${skipped}`,
        async () => {
            const seen: ScriptedModel[] = [];
            const on = dryFirstPartyArm({ ...options, arms: ["s6"], id: armIdOf("s6"), loop: "fix", onModel: (model) => {
                    seen.push(model);
                } });
            const off = dryFirstPartyArm({ ...options, loop: "fix", onModel: (model) => {
                    seen.push(model);
                } });
            const runnable = runnableOf("s6");
            const records = await runEval({ arms: [off, on], budget: { maxRuns: 20 }, requireCost: true, runs: 1, tasks: runnable });

            await off.close?.();
            await on.close?.();

            expect(records.filter((record) => !record.success).map((record) => `${record.arm} ${record.taskId}: ${record.detail ?? record.error ?? ""}`)).toEqual([]);

            for (const entry of runnable) {
                const whole = scriptOf(entry, "fix").length + 1;

                expect(turnsOf(records, armIdOf("s6"), entry.id), entry.id).toBe(whole);
                expect(turnsOf(records, "first-party", entry.id), entry.id).toBe(whole);
            }

            expect(seen.flatMap((model) => model.requests().flatMap((request) => request.toolResults)).some((result) => result.includes(WARNING_MARK))).toBe(false);
        },
    );

    it.skipIf(why !== undefined)(
        `stops no run of the shared tasks: the reference answers complete with the arm on, and no result carries a note${skipped}`,
        async () => {
            const seen: ScriptedModel[] = [];
            const on = dryFirstPartyArm({ ...options, arms: ["s6"], id: armIdOf("s6"), onModel: (model) => {
                    seen.push(model);
                } });
            const shared = runnableOf("shared");
            const records = await runEval({ arms: [on], budget: { maxRuns: 40 }, requireCost: true, runs: 1, tasks: shared });

            await on.close?.();

            // Where the tools are required (CI) every one of the 20 runs; elsewhere the ones whose toolchain is here.
            expect(shared.length).toBeGreaterThan(0);

            if (process.env.NEORE_REQUIRE_EVAL_TOOLS === "1") {
                expect(shared).toHaveLength(20);
            }

            expect(records).toHaveLength(shared.length);
            expect(records.some((record) => record.loopStopped === true)).toBe(false);
            expect(records.filter((record) => !record.success).map((record) => `${record.taskId}: ${record.detail ?? record.error ?? ""}`)).toEqual([]);
            expect(seen.flatMap((model) => model.requests().flatMap((request) => request.toolResults)).some((result) => result.includes(WARNING_MARK))).toBe(false);
        },
    );

    it.skipIf(why !== undefined)(
        `is compared with the agent as it is by EVAL_ACP_ARM, on the loop set, and the file says the bar is not its verdict${skipped}`,
        async () => {
            const out = scratchFolder("neore-eval-out-");
            const { file } = await evalCommand({
                EVAL_ACP_AGENT_KIND: "first-party",
                EVAL_ACP_ARM: "s6",
                ...(unconfinedOk && { EVAL_ACP_ALLOW_UNCONFINED: "1" }),
                EVAL_ACP_OUT: out,
                EVAL_ACP_RUNS: "1",
                EVAL_ACP_TASKS: runnableOf("s6").map((entry) => entry.id).join(","),
            });

            expect(file.complete, file.problems.join("; ")).toBe(true);
            expect(file.agents.map((agent) => ("firstParty" in agent ? agent.firstParty?.arms : undefined))).toEqual([[], ["s6"]]);

            const loopSet = file.comparisons.filter((entry) => entry.baseline === "first-party" && entry.feature === "first-party-s6" && entry.set === "s6");

            expect(loopSet).toHaveLength(1);
            expect(loopSet[0].judgedAs).toBe(ARMS.s6.judgedAs);
            expect(loopSet[0].loopStopped).toEqual({ baseline: 0, feature: 0 });
            expect(file.comparisons.filter((entry) => entry.set !== "s6").every((entry) => entry.judgedAs === undefined)).toBe(true);
        },
    );
});
