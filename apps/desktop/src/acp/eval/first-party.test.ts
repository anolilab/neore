/**
 * The eval's first-party arm with the core faked, so it runs everywhere and pins what the eval asks of the core: the one approved folder, the
 * model route as the agent's variables, the shell policy, what `prepare` refuses before anything is paid for, the plan handed on. The same arm
 * against the real addon, the real `neore-host` and a scripted model is `first-party.eval.ts` (`pnpm eval:acp:first-party`).
 */
/* eslint-disable sonarjs/no-clear-text-protocols -- the addresses a test feeds the parser are invented or loopback */
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ARM_NAMES, armEnvironment, ARMS, ARMS_VARIABLE, describeArm, parseArms } from "./arms";
import { buildBaseline } from "./baseline";
import { evalCommand } from "./command";
import { agentPath } from "./env";
import type { CoreSeam, FirstPartyOptions } from "./first-party";
import { firstPartyArm, hostBundleFrom } from "./first-party";
import { armOf, parseLiveAgents } from "./live";
import type { AgentFacts, RunRecord } from "./runner";
import { callsOf, FIND_TOOL, LOOP_REPEATS, loopStepsOf, OUTLINE_TOOL, PATCH_TOOL, patchScriptOf, PLAN_TOOL, PROCESS_TOOL, SCRIPTED_BACKGROUND, SCRIPTED_COMMAND, scriptedCommand, scriptOf, SEARCH_TOOL, stepAfter, withProcess } from "./scripted-model";
import { loadTasks, tasksOfSet } from "./tasks";
import { failureOf, required } from "./test-support";
import { prepareWorkdir, removeWorkdir } from "./workspace";

/** The name of the core's data folder in the system's temp folder (`first-party.ts`). */
const EVAL_CORE_FOLDER = /^neore-eval-core-/u;

const PLANTED = "sk-test-planted";
const tasks = loadTasks();
const task = required(
    tasks.find((candidate) => candidate.id === "ts-01-tag-case"),
    "ts-01-tag-case",
);
const folders: string[] = [];

const scratchFolder = (prefix: string): string => {
    const folder = mkdtempSync(path.join(tmpdir(), prefix));

    folders.push(folder);

    return folder;
};

afterEach(() => {
    vi.restoreAllMocks();

    for (const folder of folders) {
        rmSync(folder, { force: true, recursive: true });
    }

    folders.length = 0;
});

/** A bundle folder the arm accepts without a binary in it: the fake core never reads it. */
const stubBundle = (): string => {
    const folder = scratchFolder("neore-eval-bundle-");

    writeFileSync(path.join(folder, "manifest.json"), "{}");

    return folder;
};

interface FakeCoreOptions {
    /** `settingsUpdate` says the "dependencies" tier cannot be enforced here, for this reason. */
    dependenciesUnavailable?: string;
    /** The version probe (a plan with no folder) is refused, as the core refuses a binary that is missing from the manifest or does not match its checksum. */
    probeRefusal?: string;
    /** `settingsUpdate` says there is no shell sandbox here, for this reason. */
    sandboxUnavailable?: string;
}

/** A core that records what it is asked and answers like the real one, enough for the arm. */
class FakeCore implements CoreSeam {
    public readonly granted: string[] = [];

    public readonly revoked: string[] = [];

    public readonly settings: Record<string, unknown>[] = [];

    public readonly variables: Record<string, string> = {};

    /** The folders plans were asked for, `null` for the version probe. */
    public readonly planned: (string | null)[] = [];

    public readonly probes: string[] = [];

    public constructor(private readonly options: FakeCoreOptions = {}) {}

    public acpUpdate = (update: string): string => {
        const parsed = JSON.parse(update) as { folder?: string; folderId?: string; name?: string; op: string; value?: string };

        const effects: Record<string, () => void> = {
            grant: () => {
                this.granted.push(parsed.folder as string);
            },
            revoke: () => {
                this.revoked.push(parsed.folderId as string);
            },
            setEnv: () => {
                this.variables[parsed.name as string] = parsed.value as string;
            },
        };

        effects[parsed.op]?.();

        const consents = this.granted.map((folder, index) => {
            return { agentKey: "neore", folderId: `id-${String(index)}`, folderPath: folder };
        });

        return JSON.stringify({ consents });
    };

    public settingsUpdate = (update: string): string => {
        const parsed = JSON.parse(update) as Record<string, unknown>;

        this.settings.push(parsed);

        return JSON.stringify({
            dependenciesUnavailable: this.options.dependenciesUnavailable ?? null,
            requireShellSandbox: this.settings.findLast((entry) => "requireShellSandbox" in entry)?.requireShellSandbox ?? true,
            sandboxUnavailable: this.options.sandboxUnavailable ?? null,
            shellNetwork: this.settings.findLast((entry) => "shellNetwork" in entry)?.shellNetwork ?? "off",
        });
    };

    public acpSpawnPlanAsync = async (_agentKey: string, folder: string | null): Promise<string> => {
        this.planned.push(folder);

        if (folder === null && this.options.probeRefusal !== undefined) {
            throw new Error(this.options.probeRefusal);
        }

        // The core makes a scratch folder for a probe, and the caller removes it.
        const scratch = folder === null ? scratchFolder("neore-eval-probe-") : undefined;

        if (scratch !== undefined) {
            this.probes.push(scratch);
        }

        return JSON.stringify({
            args: ["agent", "--policy", "a-policy-only-the-core-writes"],
            command: "/bundle/neore-host",
            cwd: folder ?? scratch,
            env: { PATH: "/bin" },
            firstParty: true,
            scratch: folder === null,
            secretNames: Object.keys(this.variables),
            secrets: { OPENAI_API_KEY: this.variables.OPENAI_API_KEY },
            secretsLine: `${JSON.stringify({ OPENAI_API_KEY: this.variables.OPENAI_API_KEY })}\n`,
        });
    };
}

const route = { model: "a-model", price: { inputPerMillion: 3, outputPerMillion: 15 }, provider: "openai" } as const;

const armWith = (core: FakeCore, extra: Partial<FirstPartyOptions> = {}) =>
    firstPartyArm({ hostBundle: stubBundle(), id: "neore", key: PLANTED, loadCore: () => core, route, tempRoot: scratchFolder("neore-eval-temp-"), ...extra });

describe("the first-party arm starts the agent from the core's spawn plan", () => {
    it("approves the run's working copy as the one folder, hands the plan on whole, and withdraws the folder afterwards", async () => {
        const core = new FakeCore();
        const arm = armWith(core);
        const work = scratchFolder("neore-eval-work-");
        const spawned = await arm.spawn({ run: 1, seed: 1, task, workdir: work });

        expect(core.granted).toHaveLength(1);
        // The probe of `prepare` (no folder), then the run's folder.
        expect(core.planned).toEqual([null, core.granted[0]]);
        expect(spawned.plan.firstParty).toBe(true);
        // The policy argument and the keys line are the core's: the eval wrote neither.
        expect(spawned.plan.args).toEqual(["agent", "--policy", "a-policy-only-the-core-writes"]);
        expect(spawned.plan.secretsLine).toBe(`${JSON.stringify({ OPENAI_API_KEY: PLANTED })}\n`);
        expect(core.revoked).toEqual([]);

        spawned.dispose();

        expect(core.revoked).toEqual(["id-0"]);
        await arm.close?.();
    });

    it("gives the key and the address as the core's variables, and the model and the price (which the core reserves) in the plan's environment", async () => {
        const core = new FakeCore();
        const arm = armWith(core, { route: { ...route, baseUrl: "http://127.0.0.1:9/v1" } });
        const { plan } = await arm.spawn({ run: 1, seed: 1, task, workdir: scratchFolder("neore-eval-work-") });

        // What the core is told: the key under its provider's name and the address. A key is never in a plan's environment.
        expect(core.variables).toEqual({ OPENAI_API_KEY: PLANTED, OPENAI_BASE_URL: "http://127.0.0.1:9/v1" });
        // What the eval adds to the core's plan: the two settings it may not name to the core, so the agent can work out a dollar cost.
        const { NEORE_AGENT_SESSIONS_DIR: sessions, ...rest } = plan.env;

        // The PATH is the eval's own allow-list (`agentPath`), not the one the core's plan carried.
        expect(rest).toEqual({ NEORE_AGENT_MODEL: "openai:a-model", NEORE_AGENT_PRICE: "3,15", PATH: agentPath() });
        // The saved sessions of a run go inside the eval's own data folder, which is removed with it: never the person's home.
        expect(sessions).toBeDefined();
        expect(path.basename(path.dirname(sessions as string))).toMatch(EVAL_CORE_FOLDER);
        expect(path.basename(sessions as string)).toBe("agent-sessions");
        expect((sessions as string).startsWith(homedir())).toBe(false);
        // The rest of the plan is the core's, untouched.
        expect(plan.args).toEqual(["agent", "--policy", "a-policy-only-the-core-writes"]);
        await arm.close?.();
    });

    it("reads the key from the variable the route names, and fails before any run when it is not set, without repeating what the route holds", async () => {
        const named = { ...route, keyEnv: "MY_ROUTE_KEY" };
        const error = (() => {
            try {
                firstPartyArm({ id: "neore", loadCore: () => new FakeCore(), route: named }, {});
            } catch (error_) {
                return error_ as Error;
            }

            return undefined;
        })();

        expect(error?.message).toContain("route.keyEnv names is not set");
        expect(error?.message).not.toContain("MY_ROUTE_KEY");

        const core = new FakeCore();
        const arm = firstPartyArm({ hostBundle: stubBundle(), id: "neore", loadCore: () => core, route: named, tempRoot: scratchFolder("neore-eval-temp-") }, { MY_ROUTE_KEY: PLANTED });

        await arm.prepare();

        expect(core.variables.OPENAI_API_KEY).toBe(PLANTED);
        await arm.close?.();
    });

    it("refuses an openai route with neither a key nor an address, which would start and then find no model", () => {
        expect(() => firstPartyArm({ id: "neore", loadCore: () => new FakeCore(), route }, {})).toThrow("needs a key (route.keyEnv) or an address (route.baseUrl)");
        expect(() => firstPartyArm({ id: "neore", loadCore: () => new FakeCore(), route: { ...route, baseUrl: "http://127.0.0.1:9/v1" } }, {})).not.toThrow();
    });

    it("refuses a plan that is not the first-party agent's", async () => {
        const core = new FakeCore();
        const arm = armWith(core);

        await arm.prepare();

        core.acpSpawnPlanAsync = async () => JSON.stringify({ args: [], command: "x", cwd: "/", env: {}, firstParty: false, scratch: false, secretNames: [] });

        await expect(arm.spawn({ run: 1, seed: 1, task, workdir: scratchFolder("neore-eval-work-") })).rejects.toThrow("not the first-party agent's");
        // A refused start does not leave its folder approved.
        expect(core.revoked).toEqual(["id-0"]);
        await arm.close?.();
    });

    it("makes the core's data folder under the temp root it is given, and nowhere else", async () => {
        const root = scratchFolder("neore-eval-temp-");
        let data = "";
        const arm = armWith(new FakeCore(), {
            loadCore: (directory) => {
                data = directory;

                return new FakeCore();
            },
            tempRoot: root,
        });

        await arm.prepare();

        expect(path.dirname(data)).toBe(realpathSync(root));
        await arm.close?.();
        expect(readdirSync(root)).toEqual([]);
    });
});

describe("prepare refuses, before anything is paid for, what would make every run fail", () => {
    it("names the host bundle to build when there is none", async () => {
        const arm = firstPartyArm({ hostBundle: path.join(tmpdir(), "neore-eval-no-such-bundle"), id: "neore", key: PLANTED, loadCore: () => new FakeCore(), route });

        await expect(arm.prepare()).rejects.toThrow("host-bundle.mjs build");
    });

    it("starts the agent once with no folder, so a manifest that does not list this machine's binary or a checksum that does not match stops it here", async () => {
        const core = new FakeCore({ probeRefusal: "Neore's own coding agent is not available here: the host binary does not match its checksum" });
        const arm = armWith(core);
        const error = await failureOf(arm.prepare());

        expect((error as Error).message).toContain("cannot start the agent");
        expect((error as Error).message).toContain("does not match its checksum");
        // Nothing was approved, planned for a run or set up beyond the probe.
        expect(core.granted).toEqual([]);
        expect(core.planned).toEqual([null]);
        await arm.close?.();
    });

    it("removes the folder the probe made", async () => {
        const core = new FakeCore();

        await armWith(core).prepare();

        expect(core.probes).toHaveLength(1);
        expect(existsSync(core.probes[0])).toBe(false);
    });

    it("refuses the network tier 'dependencies' where the core cannot enforce it, whatever the sandbox says, and names the reason", async () => {
        const core = new FakeCore({ dependenciesUnavailable: "Linux cannot limit a program's network to a list of hosts" });
        const error = await failureOf(armWith(core, { network: "dependencies" }).prepare());

        expect((error as Error).message).toContain('network tier "dependencies" cannot be enforced');
        expect((error as Error).message).toContain("Linux cannot limit");
        expect(core.planned).toEqual([]);

        // With no sandbox and the person's word to run anyway, the tier is no more enforceable.
        const unconfined = new FakeCore({ dependenciesUnavailable: "there is no sandbox on this operating system", sandboxUnavailable: "no sandbox on this platform" });

        await expect(armWith(unconfined, { allowUnconfined: true, network: "dependencies" }).prepare()).rejects.toThrow('network tier "dependencies" cannot be enforced');
        // The tiers this machine can always give are not refused for it.
        await expect(armWith(new FakeCore({ dependenciesUnavailable: "no" }), { network: "off" }).prepare()).resolves.toBeDefined();
        await expect(armWith(new FakeCore({ dependenciesUnavailable: "no" }), { network: "on" }).prepare()).resolves.toBeDefined();
    });
});

describe("the command the scripted model runs", () => {
    it("is the harmless one, unless the probe of the pilot names its own", () => {
        expect(scriptedCommand({})).toBe(SCRIPTED_COMMAND);
        expect(scriptedCommand({ EVAL_ACP_SCRIPTED_COMMAND: "" })).toBe(SCRIPTED_COMMAND);
        expect(scriptedCommand({ EVAL_ACP_SCRIPTED_COMMAND: "python3 -m pytest --version" })).toBe("python3 -m pytest --version");
    });
});

describe("the shell sandbox", () => {
    it("is required, with the network off, and the file says so", async () => {
        const core = new FakeCore();
        const facts = await armWith(core).prepare();

        expect(core.settings).toEqual([{ requireShellSandbox: true, shellNetwork: "off" }]);
        expect(facts.firstParty?.shell).toEqual({ confinement: "sandboxed", networkEnforced: true, networkTier: "off", requireSandbox: true, sandboxUnavailable: null });
    });

    it("takes the network tier from the eval's settings and records the core's own view of it", async () => {
        const core = new FakeCore();
        const facts = await armWith(core, { network: "dependencies" }).prepare();

        expect(core.settings[0]).toEqual({ requireShellSandbox: true, shellNetwork: "dependencies" });
        expect(facts.firstParty?.shell.networkTier).toBe("dependencies");
    });

    it("refuses to start on a machine with none, says what to do about it, and switches nothing off on the way", async () => {
        const core = new FakeCore({ sandboxUnavailable: "no sandbox on this platform" });
        const arm = armWith(core);
        const error = await failureOf(arm.prepare());

        expect((error as Error).message).toContain("no shell sandbox (no sandbox on this platform)");
        expect((error as Error).message).toContain("EVAL_ACP_ALLOW_UNCONFINED=1");
        // The core was only ever told to require the sandbox: it was not asked to run without one.
        expect(core.settings).toEqual([{ requireShellSandbox: true, shellNetwork: "off" }]);
        expect(core.settings.some((entry) => entry.requireShellSandbox === false)).toBe(false);
    });

    it("says on Windows that it is the missing sandbox of S1w-b, and that every run is affected", async () => {
        const arm = armWith(new FakeCore({ sandboxUnavailable: "Windows has no sandbox" }), { platform: "win32" });

        await expect(arm.prepare()).rejects.toThrow("Windows has no sandbox until S1w-b is built");
    });

    it("runs unconfined only when asked to, turns \"Require sandbox\" off then, and records that the network tier is not enforced", async () => {
        const core = new FakeCore({ sandboxUnavailable: "no sandbox on this platform" });
        const facts = await armWith(core, { allowUnconfined: true }).prepare();

        expect(core.settings.map((entry) => entry.requireShellSandbox)).toEqual([true, false]);
        expect(facts.firstParty?.shell).toEqual({
            confinement: "unconfined",
            networkEnforced: false,
            networkTier: "off",
            requireSandbox: false,
            sandboxUnavailable: "no sandbox on this platform",
        });
    });

    it("leaves \"Require sandbox\" on where the machine has a sandbox, even when told it may run without one", async () => {
        const core = new FakeCore();
        const facts = await armWith(core, { allowUnconfined: true }).prepare();

        expect(core.settings.map((entry) => entry.requireShellSandbox)).toEqual([true]);
        expect(facts.firstParty?.shell.confinement).toBe("sandboxed");
    });
});

describe("the core's data folder holds the key the eval set", () => {
    it("is removed when the arm closes, and its guard is taken off", async () => {
        const exits = process.listenerCount("exit");
        const hangups = process.listenerCount("SIGHUP");
        let data = "";
        const arm = armWith(new FakeCore(), {
            loadCore: (directory) => {
                data = directory;

                return new FakeCore();
            },
        });

        await arm.prepare();

        expect(existsSync(data)).toBe(true);
        expect(process.listenerCount("exit")).toBe(exits + 1);
        expect(process.listenerCount("SIGHUP")).toBe(hangups + 1);

        await arm.close?.();

        expect(existsSync(data)).toBe(false);
        expect(process.listenerCount("exit")).toBe(exits);
        expect(process.listenerCount("SIGHUP")).toBe(hangups);
    });

    it("is removed by the exit handler when the process ends first", async () => {
        const exits = process.listenerCount("exit");
        let data = "";
        const arm = armWith(new FakeCore(), {
            loadCore: (directory) => {
                data = directory;

                return new FakeCore();
            },
        });

        await arm.prepare();

        const [guard] = process.listeners("exit").slice(exits);

        expect(existsSync(data)).toBe(true);
        guard(0);
        expect(existsSync(data)).toBe(false);
        await arm.close?.();
    });

    it.each([
        ["SIGINT", 130],
        ["SIGTERM", 143],
        ["SIGHUP", 129],
    ] as const)("is removed by the %s handler, which ends the process with %i", async (signal, code) => {
        const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
        const before = process.listenerCount(signal);
        let data = "";
        const arm = armWith(new FakeCore(), {
            loadCore: (directory) => {
                data = directory;

                return new FakeCore();
            },
        });

        await arm.prepare();

        const [handler] = process.listeners(signal).slice(before);

        expect(handler).toBeDefined();
        expect(existsSync(data)).toBe(true);
        handler(signal);
        expect(exit).toHaveBeenCalledWith(code);
        expect(existsSync(data)).toBe(false);
        await arm.close?.();
    });

    it("closes every step even when the folder will not go, and keeps the guard so the exit tries again", async () => {
        const exits = process.listenerCount("exit");
        const closed = vi.fn();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const arm = armWith(new FakeCore(), {
            onClose: closed,
            removeFolder: () => {
                throw new Error("EBUSY: resource busy or locked");
            },
        });

        await arm.prepare();
        await expect(arm.close?.()).resolves.toBeUndefined();

        expect(closed).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("EBUSY"));
        expect(process.listenerCount("exit")).toBe(exits + 1);
        // The next exit would try again, and here the stub still fails: take the guard off by hand so the test leaves nothing behind.
        const [guard] = process.listeners("exit").slice(exits);

        process.off("exit", guard);
    });
});

describe("the baseline file records how the agent was started", () => {
    const record = (arm: string): RunRecord => {
        return {
            approvals: 0,
            arm,
            costUsd: 0.01,
            peakContextTokens: 10,
            prompts: 1,
            refusals: 0,
            run: 1,
            success: true,
            taskId: task.id,
            timedOut: false,
            tokens: 10,
            toolCalls: 2,
            turns: 3,
            wallMs: 100,
        };
    };

    it("carries the agent kind, the model route, the sandbox and the network tier, a note when unconfined, and never a key", async () => {
        const arm = armWith(new FakeCore({ sandboxUnavailable: "no sandbox on this platform" }), { allowUnconfined: true, route: { ...route, baseUrl: `http://user:${PLANTED}@127.0.0.1:9/v1` } });
        const facts = await arm.prepare();
        const file = buildBaseline({ agents: [facts], mode: "dry", records: [record("neore")], runsPerTask: 1, tasks: [task] });

        expect(file.schema).toBe(2);
        expect(file.platform).toBe(process.platform);
        expect(file.agents).toEqual([
            {
                firstParty: {
                    arms: [],
                    endpointHost: "127.0.0.1:9",
                    modelRoute: "openai:a-model",
                    priceUsdPerMillion: { input: 3, output: 15 },
                    shell: { confinement: "unconfined", networkEnforced: false, networkTier: "off", requireSandbox: false, sandboxUnavailable: "no sandbox on this platform" },
                },
                id: "neore",
                kind: "first-party",
                label: "neore",
            },
        ]);
        expect(file.notes.join("\n")).toContain("UNCONFINED");
        expect(file.notes.join("\n")).toContain("network tier (off) was not enforced");
        expect(JSON.stringify(file)).not.toContain(PLANTED);
    });

    it("says nothing about confinement for an agent that is not the first-party one, and records its kind as unspecified when not told", () => {
        const file = buildBaseline({ mode: "dry", records: [record("someone")], runsPerTask: 1, tasks: [task] });

        expect(file.agents).toEqual([{ id: "someone", kind: "unspecified", label: "someone" }]);
        expect(file.notes).toEqual([]);
    });

    it("words the dry-run warning by what produced the numbers: the fake agent, the real agent against a scripted model, or both", async () => {
        const first = await armWith(new FakeCore()).prepare();
        const fake: AgentFacts = { id: "fake", kind: "fake", label: "Fake" };
        const warn = (agents: AgentFacts[], arms: string[]) => buildBaseline({ agents, mode: "dry", records: arms.map((arm) => record(arm)), runsPerTask: 1, tasks: [task] }).warning;

        expect(warn([fake], ["fake"])).toContain("the fake agent produced");
        expect(warn([first], ["neore"])).toContain("the real first-party agent against a scripted model produced");
        expect(warn([first], ["neore"])).not.toContain("fake agent");
        expect(warn([first, fake], ["neore", "fake"])).toContain("the fake agent and the real first-party agent against a scripted model produced");
    });
});

describe("the agents file", () => {
    const entry = (extra: Record<string, unknown>) =>
        JSON.stringify({ agents: [{ id: "neore", kind: "first-party", route: { keyEnv: "MY_KEY", model: "m", price: [3, 15], provider: "openai", ...extra } }] });

    it("takes a first-party entry whose key is the NAME of a variable, never the key", () => {
        const [parsed] = parseLiveAgents(entry({}));

        expect(parsed).toMatchObject({ id: "neore", kind: "first-party", route: { keyEnv: "MY_KEY", model: "m", price: { inputPerMillion: 3, outputPerMillion: 15 }, provider: "openai" } });
    });

    it("refuses a name that is not an upper-case variable name, which a pasted key is, and does not repeat it", () => {
        const pasted = "sk_test_planted";

        for (const keyEnv of [pasted, "sk test", "MixedCase", "9_LEADING_DIGIT", `A${"B".repeat(80)}`]) {
            expect(() => parseLiveAgents(entry({ keyEnv })), keyEnv).toThrow("NAME of an environment variable");
        }

        const message = (() => {
            try {
                parseLiveAgents(entry({ keyEnv: pasted }));
            } catch (error) {
                return (error as Error).message;
            }

            return "";
        })();

        expect(message).toContain("NAME of an environment variable");
        expect(message).not.toContain(pasted);
        expect(() => parseLiveAgents(entry({ keyEnv: "SOME_KEY_2" }))).not.toThrow();
    });

    it("needs a price, because the agent reports a dollar cost only where it knows one", () => {
        expect(() => parseLiveAgents(entry({ price: undefined }))).toThrow("route.price");
        expect(() => parseLiveAgents(entry({ price: [0, 15] }))).toThrow("route.price");
    });

    it("refuses an address with a login, an anthropic route with no key, and an openai route with neither a key nor an address", () => {
        expect(() => parseLiveAgents(entry({ baseUrl: "http://someone@host/v1" }))).toThrow("no login");
        expect(() => parseLiveAgents(entry({ keyEnv: undefined, provider: "anthropic" }))).toThrow("needs route.keyEnv");
        expect(() => parseLiveAgents(entry({ keyEnv: undefined }))).toThrow("needs route.keyEnv or route.baseUrl");
        expect(() => parseLiveAgents(entry({ baseUrl: "http://127.0.0.1:9/v1", keyEnv: undefined }))).not.toThrow();
    });

    it("keeps a command entry a command: it becomes the third-party arm, not the first-party one", () => {
        const [parsed] = parseLiveAgents(JSON.stringify({ agents: [{ command: "/bin/agent", id: "other" }] }));
        const arm = armOf(parsed, {});

        expect(arm.kind).toBe("command");
    });
});

describe("the host bundle", () => {
    it("is the first of EVAL_ACP_HOST_BUNDLE and NEORE_HOST_BUNDLE that is not blank", () => {
        expect(hostBundleFrom({ EVAL_ACP_HOST_BUNDLE: "/a", NEORE_HOST_BUNDLE: "/b" })).toBe("/a");
        expect(hostBundleFrom({ EVAL_ACP_HOST_BUNDLE: "", NEORE_HOST_BUNDLE: "/b" })).toBe("/b");
        expect(hostBundleFrom({ EVAL_ACP_HOST_BUNDLE: "  ", NEORE_HOST_BUNDLE: "/b" })).toBe("/b");
        expect(hostBundleFrom({ EVAL_ACP_HOST_BUNDLE: "" })).toBeUndefined();
        expect(hostBundleFrom({})).toBeUndefined();
    });

    it("is looked up in the environment the arm is given, with a blank value falling through to the next", async () => {
        const bundle = stubBundle();
        const arm = firstPartyArm(
            { id: "neore", key: PLANTED, loadCore: () => new FakeCore(), route, tempRoot: scratchFolder("neore-eval-temp-") },
            { EVAL_ACP_HOST_BUNDLE: "", NEORE_HOST_BUNDLE: bundle },
        );

        await expect(arm.prepare()).resolves.toBeDefined();
        await arm.close?.();
    });
});

describe("the eval refuses early, with a plain message", () => {
    it("on Windows: third-party and fake agents are still refused, and the first-party agent needs the sandbox switch said out loud", async () => {
        await expect(evalCommand({}, { platform: "win32" })).rejects.toThrow("not supported on Windows yet");

        const core = new FakeCore({ sandboxUnavailable: "Windows has no sandbox" });
        const env = { EVAL_ACP_AGENT_KIND: "first-party", EVAL_ACP_HOST_BUNDLE: stubBundle(), EVAL_ACP_OUT: scratchFolder("neore-eval-out-"), EVAL_ACP_RUNS: "1", EVAL_ACP_TASKS: task.id };

        await expect(evalCommand(env, { loadCore: () => core, platform: "win32" })).rejects.toThrow("Windows has no sandbox until S1w-b is built");
        expect(readdirSync(env.EVAL_ACP_OUT)).toEqual([]);
    });

    it("refuses a network tier it does not know", async () => {
        await expect(evalCommand({ EVAL_ACP_AGENT_KIND: "first-party", EVAL_ACP_NETWORK: "some" })).rejects.toThrow("EVAL_ACP_NETWORK is off, dependencies, on");
        await expect(evalCommand({ EVAL_ACP_AGENT_KIND: "somebody" })).rejects.toThrow("EVAL_ACP_AGENT_KIND");
    });

    it("refuses a network tier the core cannot enforce before any run, and writes no file", async () => {
        const core = new FakeCore({ dependenciesUnavailable: "Linux cannot limit a program's network" });
        const env = {
            EVAL_ACP_AGENT_KIND: "first-party",
            EVAL_ACP_HOST_BUNDLE: stubBundle(),
            EVAL_ACP_NETWORK: "dependencies",
            EVAL_ACP_OUT: scratchFolder("neore-eval-out-"),
            EVAL_ACP_RUNS: "1",
            EVAL_ACP_TASKS: task.id,
        };

        await expect(evalCommand(env, { loadCore: () => core })).rejects.toThrow('network tier "dependencies" cannot be enforced');
        expect(readdirSync(env.EVAL_ACP_OUT)).toEqual([]);
    });
});

describe("no hand-written start", () => {
    it("never spells the policy argument in the eval's own code: it is the core's", () => {
        const here = path.dirname(fileURLToPath(import.meta.url));

        for (const file of ["first-party.ts", "dry-run.ts", "live.ts", "command.ts", "scripted-model.ts"]) {
            expect(readFileSync(path.join(here, file), "utf8"), file).not.toContain("--policy");
        }
    });
});

describe("the scripted model's script", () => {
    it("lists, runs one command, then reads and writes every file of the reference answer", () => {
        const script = scriptOf(task);

        expect(script.slice(0, 2).map((step) => step.tool)).toEqual(["list", "shell"]);
        expect(script.slice(2).map((step) => step.tool)).toEqual(script.slice(2).map((_, index) => (index % 2 === 0 ? "read_file" : "write_file")));
        expect(script.length).toBeGreaterThan(3);
    });
});

// ---- the s4a arm ------------------------------------------------------------------------------------------------------------

describe("an arm is declared once, off by default, and carried to the agent as the starter's variable", () => {
    it("names its set, its metrics and its bar from the plan: the tagged s4a tasks, turns and tokens, 10%", () => {
        expect(ARMS.s4a).toEqual({ metrics: ["turns", "tokens"], set: "s4a" });
        expect(describeArm("s4a")).toContain("judged on the s4a tasks against a bar of 10%");
        expect(tasksOfSet(tasks, ARMS.s4a.set).length).toBeGreaterThanOrEqual(4);
        expect(tasksOfSet(tasks, "s4a").every((entry) => entry.id.startsWith("s4a-"))).toBe(true);
    });

    it("names the arms the agent's own parser names: the list in the device core's tests is the same", () => {
        const file = fileURLToPath(new URL("../../../../../packages/device-core/tests/common/arms.json", import.meta.url));
        const shared = JSON.parse(readFileSync(file, "utf8")) as string[];

        expect([...ARM_NAMES]).toEqual(shared);
        expect(Object.keys(ARMS)).toEqual(shared);
    });

    it("reads a list of arms strictly", () => {
        expect(parseArms(undefined, "x")).toEqual([]);
        expect(parseArms(["s4a"], "x")).toEqual(["s4a"]);
        expect(() => parseArms(["s9z"], "x")).toThrow("no arm named s9z");
        expect(() => parseArms(["s4a", "s4a"], "x")).toThrow("twice");
        expect(() => parseArms("s4a", "x")).toThrow("list of arm names");
    });

    it("adds no variable for no arm, so the default start is exactly as before, and one list for the arms named", async () => {
        expect(armEnvironment(undefined)).toEqual({});
        expect(armEnvironment([])).toEqual({});

        const off = new FakeCore();
        const offArm = armWith(off);
        const offStart = await offArm.spawn({ run: 1, seed: 1, task, workdir: scratchFolder("neore-eval-work-") });

        expect(offStart.plan.env).not.toHaveProperty(ARMS_VARIABLE);
        const offFacts = await offArm.prepare();

        expect(offFacts.firstParty?.arms).toEqual([]);

        const on = new FakeCore();
        const onArm = armWith(on, { arms: ["s4a"] });
        const onStart = await onArm.spawn({ run: 1, seed: 1, task, workdir: scratchFolder("neore-eval-work-") });

        // In the plan's environment (as the model is), never in the core's variables, which a person's own settings share.
        expect(onStart.plan.env[ARMS_VARIABLE]).toBe("s4a");
        expect(on.variables).not.toHaveProperty(ARMS_VARIABLE);
        const onFacts = await onArm.prepare();

        expect(onFacts.firstParty?.arms).toEqual(["s4a"]);
        await offArm.close?.();
        await onArm.close?.();
    });

    it("takes arms from an agents file entry, and refuses a name it does not know", () => {
        const entry = (arms: unknown) => JSON.stringify({ agents: [{ arms, id: "neore", kind: "first-party", route: { keyEnv: "MY_KEY", model: "m", price: [1, 2], provider: "anthropic" } }] });

        expect(parseLiveAgents(entry(["s4a"]))[0]).toMatchObject({ arms: ["s4a"] });
        expect(parseLiveAgents(entry(undefined))[0]).not.toHaveProperty("arms");
        expect(() => parseLiveAgents(entry(["nope"]))).toThrow("no arm named nope");
    });

    it("refuses an arm it would otherwise ignore: on a command entry of the agents file, and EVAL_ACP_ARM in a live run", async () => {
        const command = JSON.stringify({ agents: [{ args: [], arms: ["s4a"], command: "an-agent", envNames: [], id: "someone" }] });

        expect(() => parseLiveAgents(command)).toThrow("arms are features of Neore's own agent");
        await expect(evalCommand({ EVAL_ACP_ARM: "s4a", EVAL_ACP_MODE: "live" })).rejects.toThrow('names its arms in the agents file ("arms"');
    });

    it("is chosen by EVAL_ACP_ARM, for the first-party dry run only", async () => {
        await expect(evalCommand({ EVAL_ACP_ARM: "s4a" })).rejects.toThrow("goes with the first-party dry run");
        await expect(evalCommand({ EVAL_ACP_AGENT_KIND: "first-party", EVAL_ACP_ARM: "nope" })).rejects.toThrow("EVAL_ACP_ARM is s2, s3a, s4a, s4b, s6, s7, s10, s11, s12");
    });
});

describe("the scripted model's patch script", () => {
    const s4aTasks = tasksOfSet(tasks, "s4a");

    it("looks by name, runs one command, asks for the checklist and the outline on the tasks tagged for them, searches for a line of a file, then changes every file of the reference answer in ONE patch, with no read first", () => {
        for (const entry of s4aTasks) {
            const work = prepareWorkdir(entry);

            try {
                const script = patchScriptOf(entry, work);

                // One look, one command, the checklist and the outline only where the task is tagged for them, one search, then ONE
                // patch: no read or write of a file first.
                expect(
                    script.map((step) => step.tool),
                    entry.id,
                ).toEqual([FIND_TOOL, "shell", ...(entry.tags.includes("plan") ? [PLAN_TOOL] : []), ...(entry.tags.includes("outline") ? [OUTLINE_TOOL] : []), SEARCH_TOOL, PATCH_TOOL]);
                expect((required(script.find((step) => step.tool === SEARCH_TOOL), "a search").arguments.pattern as string).length, entry.id).toBeGreaterThan(0);
            } finally {
                removeWorkdir(work);
            }
        }
    });

    it("names, for each file the working copy has, the working copy's own text as what the edit replaces", () => {
        for (const entry of s4aTasks) {
            const work = prepareWorkdir(entry);

            try {
                const patch = required(
                    patchScriptOf(entry, work).find((step) => step.tool === PATCH_TOOL),
                    "a patch step",
                );
                const { changes } = patch.arguments as { changes: { content?: string; edits?: { new_string: string; old_string: string }[]; path: string }[] };

                for (const change of changes) {
                    const file = path.join(work, change.path);

                    if (change.content === undefined) {
                        expect(readFileSync(file, "utf8"), `${change.path} is what the edit names`).toBe(required(change.edits, "edits")[0].old_string);
                    } else {
                        expect(existsSync(file), `${change.path} is new`).toBe(false);
                    }
                }
            } finally {
                removeWorkdir(work);
            }
        }
    });
});

// ---- the s4b arm ------------------------------------------------------------------------------------------------------------

describe("the s4b arm", () => {
    const s4bTasks = tasksOfSet(tasks, "s4b");
    const slow = s4bTasks.filter((entry) => entry.tags.includes("long-running"));

    it("names its set, its metrics and its bar from the plan: the tagged s4b tasks, turns and tokens, 10%", () => {
        expect(ARMS.s4b).toEqual({ metrics: ["turns", "tokens"], set: "s4b" });
        expect(describeArm("s4b")).toContain("judged on the s4b tasks against a bar of 10%");
        expect(s4bTasks.length).toBeGreaterThanOrEqual(4);
        expect(s4bTasks.every((entry) => entry.id.startsWith("s4b-"))).toBe(true);
        expect(slow).toHaveLength(2);
        expect(parseArms(["s4a", "s4b"], "x")).toEqual(["s4a", "s4b"]);
        expect(armEnvironment(["s4b"])).toEqual({ [ARMS_VARIABLE]: "s4b" });
    });

    it("starts a background process after the command on a long-running task, reads and stops it last, and leaves every other task as it was", () => {
        for (const entry of s4bTasks) {
            const script = withProcess(entry, scriptOf(entry));

            if (!slow.includes(entry)) {
                // A task tagged `parallel` is regrouped (below); any other is the plain script.
                if (!entry.tags.includes("parallel")) {
                    expect(script, entry.id).toEqual(scriptOf(entry));
                }

                continue;
            }

            const tools = script.map((step) => step.tool);
            const start = tools.indexOf(PROCESS_TOOL);

            expect(tools[start - 1], entry.id).toBe("shell");
            expect(script[start].arguments, entry.id).toEqual({ action: "start", command: SCRIPTED_BACKGROUND });
            expect(script.slice(-2).map((step) => step.arguments), entry.id).toEqual([
                { action: "read", id: "p1" },
                { action: "stop", id: "p1" },
            ]);
            // The work between is the plain script's: the same files are written.
            expect(script.filter((step) => step.tool !== PROCESS_TOOL), entry.id).toEqual(scriptOf(entry));
        }
    });

    it("makes the independent calls of a task tagged parallel in one reply each, the same calls as the plain script, and the reads before the writes", () => {
        const parallel = s4bTasks.filter((entry) => entry.tags.includes("parallel"));

        expect(parallel.length).toBeGreaterThan(0);

        for (const entry of parallel) {
            const script = withProcess(entry, scriptOf(entry));
            const sorted = (steps: ReadonlyArray<{ arguments: unknown; tool: string }>) => steps.map((step) => JSON.stringify([step.tool, step.arguments])).toSorted((a, b) => a.localeCompare(b));

            // A pair at least in the first reply, and the same calls as the plain script, regrouped.
            expect(script[0].alongside?.length, entry.id).toBeGreaterThanOrEqual(1);
            expect(sorted(callsOf(script)), entry.id).toEqual(sorted(scriptOf(entry)));
            expect(script.length, entry.id).toBeLessThan(scriptOf(entry).length);

            const order = callsOf(script).map((step) => step.tool);

            expect(order.lastIndexOf("read_file"), entry.id).toBeLessThan(order.indexOf("write_file"));
        }

        // A task not tagged parallel is not regrouped.
        const unregrouped = s4bTasks.filter((other) => !other.tags.includes("parallel"));

        for (const entry of unregrouped) {
            expect(withProcess(entry, scriptOf(entry)).every((step) => step.alongside === undefined), entry.id).toBe(true);
        }
    });
});

// ---- the s2 arm -------------------------------------------------------------------------------------------------------------

describe("the s2 arm (notes on tool results) is declared once, with no tagged set", () => {
    it("is judged on the whole set for both success and the reduction, in turns and tokens, at the 10% bar", () => {
        expect(ARMS.s2).toEqual({ metrics: ["turns", "tokens"], set: "all" });
        expect(describeArm("s2")).toContain("judged on the all tasks against a bar of 10%");
        // The plan has no tagged set for it, so none exists: a task tagged for it would be judged twice.
        expect(tasks.some((entry) => entry.tags.some((tag) => tag.startsWith("s2")))).toBe(false);
    });

    it("is read as a list entry and carried as the starter's variable, next to another arm", () => {
        expect(parseArms(["s2", "s4a", "s4b"], "x")).toEqual(["s2", "s4a", "s4b"]);
        expect(armEnvironment(["s2"])).toEqual({ [ARMS_VARIABLE]: "s2" });
        expect(armEnvironment(["s2", "s4a", "s4b"])).toEqual({ [ARMS_VARIABLE]: "s2,s4a,s4b" });
    });
});

// ---- the s7 arm -------------------------------------------------------------------------------------------------------------

describe("the closing check arm is declared once, off by default, and judged on success", () => {
    it("is carried as the starter's variable, one at a time or beside another arm, and is not judged on turns", () => {
        expect(parseArms(["s7"], "x")).toEqual(["s7"]);
        expect(armEnvironment(["s7"])).toEqual({ [ARMS_VARIABLE]: "s7" });
        expect(armEnvironment(["s4a", "s7"])).toEqual({ [ARMS_VARIABLE]: "s4a,s7" });
        expect(armEnvironment(undefined)).toEqual({});
        expect(ARMS.s7.judgedAs).toContain("success");
        expect(ARMS.s7.judgedAs).toContain("owner's decision");
        expect(describeArm("s7")).toContain(ARMS.s7.judgedAs);
    });
});

// ---- the s6 arm -------------------------------------------------------------------------------------------------------------

describe("the loop guard arm is declared once, off by default, and judged as the plan's S6 says", () => {
    const loopTasks = tasksOfSet(tasks, "s6");

    it("names its set and its metric from the plan, and says in one place what its bar is not", () => {
        expect(ARMS.s6).toMatchObject({ metrics: ["turns"], set: "s6" });
        expect(ARMS.s6.judgedAs).toContain("not by its bar");
        expect(ARMS.s4a).not.toHaveProperty("judgedAs");
        expect(loopTasks.length).toBeGreaterThanOrEqual(4);
        expect(loopTasks.every((entry) => entry.id.startsWith("s6-") && entry.tags.includes("loop"))).toBe(true);
        expect(describeArm("s6")).toContain(ARMS.s6.judgedAs);
        expect(describeArm("s4a")).toContain("against a bar of 10%");
        expect(parseArms(["s6"], "x")).toEqual(["s6"]);
        expect(armEnvironment(["s4a", "s6"])).toEqual({ [ARMS_VARIABLE]: "s4a,s6" });
    });

    it("scripts a loop for the loop tasks only: one failing step, or one failing two ways in turn, then the reference answer", () => {
        for (const entry of loopTasks) {
            const loop = loopStepsOf(entry);
            const failing = loop.filter((step) => step.fails === true);

            expect(loop.every((step) => step.loop === true), entry.id).toBe(true);
            expect(failing, entry.id).toHaveLength(LOOP_REPEATS);

            if (entry.tags.includes("alternating")) {
                // The same failing edit each time; between two of them the file it names is changed and changed back.
                expect(new Set(failing.map((step) => JSON.stringify(step.arguments))).size, entry.id).toBe(1);
                expect(loop.filter((step) => step.fails !== true).map((step) => step.tool), entry.id).toEqual(["write_file", ...failing.map(() => "edit_file")]);
            } else {
                expect(loop, entry.id).toEqual(failing);
            }

            expect(scriptOf(entry).slice(0, 2).map((step) => step.tool)).toEqual(["list", "shell"]);
            expect(scriptOf(entry).slice(2, 2 + loop.length)).toEqual(loop);
            expect(scriptOf(entry).at(-1)?.tool).toBe("write_file");
        }

        expect(loopStepsOf(task)).toEqual([]);
        expect(scriptOf(task).some((step) => step.loop === true)).toBe(false);
    });

    it("leaves the loop for the answer after a result that says to change approach, and not before", () => {
        const [entry] = loopTasks;
        const script = scriptOf(required(entry, "a loop task"));
        const end = 2 + loopStepsOf(entry).length;

        // The result at script index 4 carried the warning: the next step is the first of the answer.
        expect(stepAfter(script, 5, 4)).toBe(script[end]);
        expect(stepAfter(script, 6, 4)).toBe(script[end + 1]);
        // No warning, or one outside the loop: the script as it is.
        expect(stepAfter(script, 5, -1)).toBe(script[5]);
        expect(stepAfter(script, end + 2, 0)).toBe(script[end + 2]);
    });
});
