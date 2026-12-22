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

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ARMS } from "./arms";
import type { AgentFactsOf } from "./baseline";
import { buildBaseline } from "./baseline";
import { evalCommand } from "./command";
import { armIdOf, dryFirstPartyArm } from "./dry-run";
import { defaultHostBundle, hostBundleFrom, loadAddonCore } from "./first-party";
import type { AgentFacts, RunRecord } from "./runner";
import { runEval } from "./runner";
import type { ListedModel, ScriptedModel } from "./scripted-model";
import { COMPLETION_TOKENS, loopStepsOf, PATCH_TOOL, PROMPT_TOKENS_BASE, PROMPT_TOKENS_STEP, scriptOf, WARNING_MARK } from "./scripted-model";
import type { EvalTask } from "./tasks";
import { loadTasks, tasksOfSet } from "./tasks";
import { required } from "./test-support";
import { toolProblem } from "./workspace";

const PLANTED = "sk-test-planted";
const task = required(
    loadTasks().find((candidate) => candidate.id === "ts-01-tag-case"),
    "ts-01-tag-case",
);
const folders: string[] = [];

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

/** Why the real start path cannot run here, or undefined when it can. */
const unavailable = (): string | undefined => {
    const bundle = hostBundleFrom(process.env) ?? defaultHostBundle();

    if (!existsSync(path.join(bundle, "manifest.json"))) {
        return `no host bundle at ${bundle} (node apps/desktop/scripts/host-bundle.mjs build <target>, then manifest --allow-partial)`;
    }

    try {
        loadAddonCore(scratchFolder("neore-eval-probe-"), bundle);
    } catch (error) {
        return `the device-core addon does not load (pnpm --filter @neore/device-core-node run build): ${error instanceof Error ? error.message : String(error)}`;
    }

    return undefined;
};

const why = unavailable();
const mustRun = process.env.NEORE_REQUIRE_FIRST_PARTY_EVAL === "1";
const skipped = why === undefined ? "" : ` (skipped: ${why})`;
const SCRIPTED_ADDRESS = /^http:\/\/127\.0\.0\.1:\d+\/run\/\d+\/v1$/u;

/** A machine with no sandbox runs only when the person says so, as `eval:acp` does. */
const unconfinedOk = process.env.EVAL_ACP_ALLOW_UNCONFINED === "1" || process.platform === "win32";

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

describe("the s4a arm against the real agent", () => {
    const runnable = tasksOfSet(loadTasks(), "s4a").filter((entry) => toolProblem(entry) === undefined);

    it.skipIf(why !== undefined)(`offers apply_patch only with the arm on, and the scripted patch passes the checks of the tagged tasks in fewer calls${skipped}`, async () => {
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
            arms: ["s4a"],
            id: armIdOf("s4a"),
            onModel: (model) => {
                seen.on.push(model);
            },
        });
        const records = await runEval({ arms: [off, on], budget: { maxRuns: 20 }, requireCost: true, runs: 1, tasks: runnable });

        await off.close?.();
        await on.close?.();

        expect(runnable.length).toBeGreaterThan(0);
        expect(records.filter((record) => !record.success).map((record) => `${record.arm} ${record.taskId}: ${record.detail ?? record.error ?? ""}`)).toEqual([]);

        const toolsOf = (models: ScriptedModel[]) => models.flatMap((model) => model.requests().map((request) => request.tools));
        const withoutArm = toolsOf(seen.off);
        const withArm = toolsOf(seen.on);

        // Off: the five tools, exactly (the shell tool is `bash` or `powershell`), and none of the patch.
        expect(withoutArm.length).toBeGreaterThan(0);
        expect(withoutArm.every((tools) => tools.length === 5 && !tools.includes(PATCH_TOOL))).toBe(true);
        // On: the same five and the patch.
        expect(withArm.every((tools) => tools.length === 6 && tools.includes(PATCH_TOOL))).toBe(true);
        expect(seen.on.flatMap((model) => model.requests()).some((request) => request.toolResults.some((result) => result.includes("applied ")))).toBe(true);

        const turns = (arm: string): number => records.filter((record) => record.arm === arm).reduce((sum, record) => sum + record.turns, 0);

        expect(turns(armIdOf("s4a"))).toBeLessThan(turns("first-party"));
    });

    it.skipIf(why !== undefined)(`is compared with the agent as it is by EVAL_ACP_ARM, on its own set, and the file records which arm was on${skipped}`, async () => {
        const out = scratchFolder("neore-eval-out-");
        const { file } = await evalCommand({
            EVAL_ACP_AGENT_KIND: "first-party",
            EVAL_ACP_ARM: "s4a",
            ...(unconfinedOk && { EVAL_ACP_ALLOW_UNCONFINED: "1" }),
            EVAL_ACP_OUT: out,
            EVAL_ACP_RUNS: "1",
            EVAL_ACP_TASKS: runnable.map((entry) => entry.id).join(","),
        });

        expect(file.complete, file.problems.join("; ")).toBe(true);
        expect(file.agents.map((agent) => ("firstParty" in agent ? agent.firstParty?.arms : undefined))).toEqual([[], ["s4a"]]);
        expect(file.comparisons.some((entry) => entry.baseline === "first-party" && entry.feature === "first-party-s4a" && entry.set === "s4a")).toBe(true);
        expect(file.comparisons.some((entry) => entry.set === "all")).toBe(true);
        // Another arm's comparison is not judged by the loop guard's rule, whatever set it covers.
        expect(file.comparisons.every((entry) => entry.judgedAs === undefined)).toBe(true);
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
