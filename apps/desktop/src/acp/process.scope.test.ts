/**
 * An agent in a memory scope. Which end is told as running out of memory is tried against a stand-in for `systemd-run`; that the start
 * is otherwise unchanged is tried against the real one, and skipped where this machine gives no scopes.
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { AgentScope } from "./agent-scope";
import { AGENT_SLICE, probeAgentScopes, scopedLaunch } from "./agent-scope";
import type { AgentProcess } from "./process";
import { agentLaunch, createSpawner, LIFELINE_FD, unixGroup } from "./process";
import type { SpawnPlan } from "./types";

const UNIT_NAME = /^neore-agent-[0-9a-f]{16}\.scope$/u;

const NO_KILL = /^oom_kill 0$/mu;

const planFor = (script: string, args: string[] = [], env: Record<string, string> = {}): SpawnPlan => {
    return {
        args: ["-c", script, "sh", ...args],
        command: "/bin/sh",
        cwd: tmpdir(),
        env: { PATH: "/usr/bin:/bin", ...env },
        firstParty: false,
        gatewayRoute: false,
        scratch: false,
        secretNames: [],
    };
};

const firstLine = async (stream: NodeJS.ReadableStream): Promise<string> =>
    await new Promise((resolve) => {
        let text = "";

        stream.on("data", (chunk: Buffer) => {
            text += chunk.toString();

            if (text.includes("\n")) {
                resolve(text.slice(0, text.indexOf("\n")));
            }
        });
    });

const agents: AgentProcess[] = [];

afterEach(async () => {
    await Promise.allSettled(agents.map(async (agent) => await agent.stop()));
    agents.length = 0;
});

describe.skipIf(process.platform === "win32")("how the end of an agent in a scope is told", () => {
    let directory = "";

    beforeAll(() => {
        directory = mkdtempSync(path.join(tmpdir(), "neore-scope-"));
        // Takes the options and execs the command, as `systemd-run --scope` does.
        writeFileSync(path.join(directory, "systemd-run"), '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
        chmodSync(path.join(directory, "systemd-run"), 0o700);
    });

    afterAll(() => {
        rmSync(directory, { force: true, recursive: true });
    });

    const start = (script: string, oomKills: number): AgentProcess => {
        const eventsFile = path.join(directory, `events-${String(oomKills)}`);

        writeFileSync(eventsFile, `oom 1\noom_kill ${String(oomKills)}\n`);

        const scope: AgentScope = { bus: {}, command: path.join(directory, "systemd-run"), eventsFile, options: [], unit: "stand-in.scope" };
        const agent = createSpawner(unixGroup, undefined, () => () => scope)(planFor(script), "agent");

        agents.push(agent);

        return agent;
    };

    it("is out of memory for one that was killed, with a kill in its scope", async () => {
        await expect(start("kill -9 $$", 1).gone).resolves.toEqual({ code: null, outOfMemory: true, signal: "SIGKILL" });
    });

    it("is out of memory for a shell that exits because what it ran was killed", async () => {
        await expect(start("exit 137", 1).gone).resolves.toEqual({ code: 137, outOfMemory: true, signal: null });
    });

    it("is a plain kill without one, and a plain exit for an agent that outlived one", async () => {
        await expect(start("kill -9 $$", 0).gone).resolves.toEqual({ code: null, signal: "SIGKILL" });
        await expect(start("exit 1", 1).gone).resolves.toEqual({ code: 1, signal: null });
    });

    it("is never out of memory when the app ended it", async () => {
        const agent = start("trap '' TERM; echo up; while :; do sleep 1; done", 1);

        await firstLine(agent.stdout);
        await agent.stop();

        await expect(agent.gone).resolves.toEqual({ code: null, signal: "SIGKILL" });
        expect(agent.hadOomKill?.()).toBe(true);
    });

    it("keeps a kill it has seen after the scope is gone, and offers none without a scope", () => {
        const agent = start("sleep 30", 1);

        expect(agent.hadOomKill?.()).toBe(true);
        rmSync(path.join(directory, "events-1"));
        expect(agent.hadOomKill?.()).toBe(true);

        const plain = createSpawner(unixGroup)(planFor("sleep 30"), "agent");

        agents.push(plain);
        expect(plain.hadOomKill).toBeUndefined();
    });
});

/** The app's own probe, asked before the tests are collected: they are skipped, not failed, where there is no user systemd to make scopes. */
const scopes = await probeAgentScopes();

const cgroupOf = (pid: number): string => {
    // The one line of the unified hierarchy: `0::<path>`.
    const line = readFileSync(`/proc/${String(pid)}/cgroup`, "utf8").trim();

    return line.slice(line.lastIndexOf(":") + 1);
};

const environmentOf = (pid: number): string[] =>
    readFileSync(`/proc/${String(pid)}/environ`, "utf8")
        .split("\0")
        .filter((entry) => entry !== "")
        .toSorted((a, b) => a.localeCompare(b));

describe.skipIf(scopes === undefined)("an agent in a real systemd scope", () => {
    const next = (): AgentScope => (scopes as () => AgentScope)();

    /** Starts `plan` and waits until the agent itself runs, which says so. */
    const started = async (plan: SpawnPlan, scoped: boolean): Promise<{ agent: AgentProcess; said: string }> => {
        const agent = createSpawner(unixGroup, undefined, () => (scoped ? (scopes as () => AgentScope) : undefined))(plan, "agent");

        agents.push(agent);

        return { agent, said: await firstLine(agent.stdout) };
    };

    it("is the process the app started, leading its own group, with its arguments as given and its limits set", async () => {
        // What `systemd-run` would expand if it were let to.
        const literal = ["$HOME", `\${HOME}`, "%h", "$$", "a b"];
        const { agent, said } = await started(planFor('echo "$$ $*"; exec sleep 30', literal), true);
        const pid = agent.pid as number;
        const group = cgroupOf(pid);
        // The fields after the name in parentheses: state, parent, process group.
        const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");

        expect(said).toBe(`${String(pid)} ${literal.join(" ")}`);
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ", 3);

        expect(Number(fields[2])).toBe(pid);
        expect(path.basename(path.dirname(group))).toBe(AGENT_SLICE);
        expect(path.basename(group)).toMatch(UNIT_NAME);
        expect(readFileSync(`/sys/fs/cgroup${group}/memory.max`, "utf8").trim()).not.toBe("max");
        expect(readFileSync(`/sys/fs/cgroup${group}/memory.high`, "utf8").trim()).not.toBe("max");
        // The lifeline has the descriptor, not the agent.
        expect(() => readlinkSync(`/proc/${String(pid)}/fd/${String(LIFELINE_FD)}`)).toThrow("ENOENT");

        await agent.stop();

        await vi.waitFor(
            () => {
                const state = execFileSync("/usr/bin/systemctl", ["--user", "show", path.basename(group), "-p", "LoadState"], { encoding: "utf8" });

                expect(state.trim()).toBe("LoadState=not-found");
            },
            { timeout: 10_000 },
        );
    });

    it("counts the scope's own kills, and ends what the agent started in the background", async () => {
        const made: AgentScope[] = [];
        const spawner = createSpawner(unixGroup, undefined, () => () => {
            made.push(next());

            return made.at(-1) as AgentScope;
        });
        const agent = spawner(planFor('sleep 30 & echo "$!"; wait'), "agent");

        agents.push(agent);

        const child = Number(await firstLine(agent.stdout));

        // Read, not guessed: a wrong path would read as "no kill" everywhere else.
        expect(readFileSync(made[0]?.eventsFile ?? "", "utf8")).toMatch(NO_KILL);
        expect(readFileSync(`/proc/${String(child)}/cgroup`, "utf8")).toContain(made[0]?.unit);

        await agent.stop();

        await vi.waitFor(() => {
            expect(existsSync(`/proc/${String(child)}`)).toBe(false);
        });
    });

    it("leaves no unit behind for an agent ended while its scope was being made", async () => {
        const units: string[] = [];
        const spawner = createSpawner(unixGroup, undefined, () => () => {
            const scope = next();

            units.push(scope.unit);

            return scope;
        });

        // The kill has to land while `systemd-run` registers the unit, a few milliseconds after the start; several tries at several delays.
        await Promise.all(
            [0, 3, 5, 5, 8, 8, 10, 12, 12, 15].map(async (wait) => {
                const agent = spawner(planFor("exec sleep 30"), "agent");

                await delay(wait);
                agent.killNow();
                await agent.exited;
            }),
        );

        await vi.waitFor(
            () => {
                const left = execFileSync("/usr/bin/systemctl", ["--user", "list-units", "--all", "--plain", "--no-legend", ...units], { encoding: "utf8" });

                expect(left.trim()).toBe("");
            },
            { interval: 500, timeout: 10_000 },
        );
    }, 20_000);

    it.each([
        ["no bus variables", {}],
        ["its own bus variables", { DBUS_SESSION_BUS_ADDRESS: "unix:path=/nowhere", XDG_RUNTIME_DIR: "/nowhere" }],
        ["a PWD", { PWD: "/as/planned" }],
    ])("gets the same environment as without a scope, for a plan with %s", async (_with, env) => {
        const script = "echo up; exec sleep 30";
        const scoped = await started(planFor(script, [], env), true);
        const plain = await started(planFor(script, [], env), false);
        const environment = async ({ agent }: { agent: AgentProcess }): Promise<string[]> => {
            const pid = agent.pid as number;

            // Read a moment after the exec, the environment can still be empty.
            await vi.waitFor(() => {
                expect(readFileSync(`/proc/${String(pid)}/comm`, "utf8").trim()).toBe("sleep");
                expect(environmentOf(pid)).not.toEqual([]);
            });

            return environmentOf(pid);
        };

        await expect(environment(scoped)).resolves.toEqual(await environment(plain));
    });

    it("ends when the lifeline's other end closes, so the descriptor reaches it through systemd-run", async () => {
        const plan = planFor("echo up; exec sleep 30");
        const launch = scopedLaunch(agentLaunch(plan, { hasNice: true, hasSh: true, nice: 0, oomScoreAdj: 0, platform: "linux" }), next());
        const child = spawn(launch.command, launch.args, { cwd: plan.cwd, detached: true, env: launch.env, stdio: ["pipe", "pipe", "pipe", "pipe"] });
        const ended = new Promise<string | null>((resolve) => {
            child.once("exit", (_code, signal) => {
                resolve(signal);
            });
        });

        await firstLine(child.stdout as NodeJS.ReadableStream);
        child.stdio[LIFELINE_FD]?.destroy();

        await expect(ended).resolves.toBe("SIGTERM");
    });
});
