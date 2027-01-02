/**
 * What an agent starts in a session of its own (`setsid`, `nohup … &`) is in no group of the agent, and ends with it all the same: on
 * its own exit, on a stop, and when the app quits. The last tests run the core's own search through the built addon.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentProcess, AgentRuns } from "./process";
import { agentSpawner } from "./process";
import type { SpawnPlan } from "./types";

interface Addon {
    agentRunEnd: (mark: string) => Promise<void>;
    agentRunMark: () => [string, string, string] | null;
    agentRunsKill: () => void;
    agentRunWatch: (pid: number, mark: string) => void;
}

const load = (): Addon | undefined => {
    try {
        const addon = createRequire(import.meta.url)("@neore/device-core-node") as Partial<Addon>;

        // One that was built before these existed is as good as none.
        return addon.agentRunMark === undefined ? undefined : (addon as Addon);
    } catch {
        return undefined;
    }
};

const addon = process.platform === "win32" ? undefined : load();
const mustBeBuilt = process.env.CI !== undefined && process.env.CI !== "" && process.platform === "linux";

/** Runs the rest of a line in a session of its own. macOS ships no `setsid`. */
const SETSID = process.platform === "darwin" ? "/usr/bin/perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'" : "setsid";

let folder = "";

const plan = (script: string): SpawnPlan => {
    return { args: ["-c", script], command: "/bin/sh", cwd: folder, env: { PATH: "/usr/bin:/bin" }, firstParty: false, gatewayRoute: false, scratch: false, secretNames: [] };
};

/** Detaches a job that writes its pid, and waits until it has; the shell between the agent and the job is gone by then. */
const DETACH = String.raw`${SETSID} /bin/sh -c '(/bin/sh -c "echo \$\$ > job; while :; do sleep 0.2; done" >/dev/null 2>&1 &)'; while [ ! -s job ]; do sleep 0.02; done`;

/** Whether it runs: one that has ended and that nobody has collected yet (state `Z`) does not, nor one that macOS is still taking down (`E`), which a busy computer does slowly. */
const isAlive = (pid: number): boolean => {
    const { stdout } = spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    const state = stdout.trim();

    return state !== "" && !state.startsWith("Z") && !state.includes("E");
};

const jobOf = async (): Promise<number> => {
    const file = path.join(folder, "job");

    await vi.waitFor(
        () => {
            const text = existsSync(file) ? readFileSync(file, "utf8") : "";

            expect(text.endsWith("\n")).toBe(true);
        },
        { timeout: 10_000 },
    );

    return Number(readFileSync(file, "utf8"));
};

let agent: AgentProcess | undefined;

beforeEach(() => {
    const base = path.join(realpathSync(tmpdir()), "neore-runs-");

    folder = mkdtempSync(base);
});

afterEach(() => {
    agent?.killNow();
    agent = undefined;
    rmSync(folder, { force: true, recursive: true });
});

describe.skipIf(process.platform === "win32")("an agent whose starts are followed", () => {
    it("carries its mark, is watched, and has exited only once what it left has ended", async () => {
        let ended: () => void = () => {};
        const runs = {
            end: vi.fn(
                async () =>
                    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
                    await new Promise<void>((resolve) => {
                        ended = resolve;
                    }),
            ),
            mark: () => {
                return { mark: "m1", name: "NEORE_AGENT_RUN", value: "outer,m1" };
            },
            watch: vi.fn(),
        } satisfies AgentRuns;

        agent = agentSpawner(runs)(plan('test "$NEORE_AGENT_RUN" = outer,m1'), "claude");

        expect(runs.watch).toHaveBeenCalledExactlyOnceWith(agent.pid, "m1");
        await vi.waitFor(() => expect(runs.end).toHaveBeenCalledExactlyOnceWith("m1"));

        const pending = Symbol("pending");
        const settled = [agent.exited, agent.stop()];

        // repo-rule-disable-next-line real-delay-in-test -- the stop must still be pending after a short beat: only time shows that it has not settled
        await expect(Promise.race([...settled, delay(50, pending)])).resolves.toBe(pending);
        // The agent itself is gone all the same.
        await expect(agent.gone).resolves.toEqual({ code: 0, signal: null });

        ended();
        await expect(agent.exited).resolves.toEqual({ code: 0, signal: null });
        await settled[1];
    });

    it("still exits when the core cannot end what it left", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        agent = agentSpawner({
            end: async () => {
                throw new Error("no");
            },
            mark: () => {
                return { mark: "m1", name: "NEORE_AGENT_RUN", value: "m1" };
            },
            watch: () => {},
        })(plan("exit 3"), "claude");

        await expect(agent.exited).resolves.toEqual({ code: 3, signal: null });
        expect(warn).toHaveBeenCalledOnce();
        warn.mockRestore();
    });
});

describe("a job an agent detached, through the built addon", () => {
    const runs: AgentRuns = {
        end: async (mark) => await addon?.agentRunEnd(mark),
        mark: () => {
            const made = addon?.agentRunMark();

            return made ? { mark: made[2], name: made[0], value: made[1] } : null;
        },
        watch: (pid, mark) => addon?.agentRunWatch(pid, mark),
    };

    it.runIf(mustBeBuilt)("is tested where CI runs this", () => {
        expect(addon, "run `pnpm --filter @neore/device-core-node run build` before the desktop tests").toBeDefined();
    });

    it.skipIf(addon === undefined)("ends when the agent exits by itself", async () => {
        agent = agentSpawner(runs)(plan(`${DETACH}; while [ ! -e go ]; do sleep 0.02; done`), "claude");

        const job = await jobOf();

        expect(isAlive(job)).toBe(true);
        process.kill(agent.pid ?? 0, "SIGKILL");
        await agent.exited;
        expect(isAlive(job)).toBe(false);
    });

    it.skipIf(addon === undefined)("ends when the agent is stopped", async () => {
        agent = agentSpawner(runs)(plan(`${DETACH}; exec sleep 30`), "claude");

        const job = await jobOf();

        await agent.stop();
        expect(isAlive(job)).toBe(false);
    });

    it.skipIf(addon === undefined)("ends when the app quits, without waiting", async () => {
        // The app is gone before it hears of the agent's exit: nothing but the quit ends the job.
        agent = agentSpawner({ ...runs, end: async () => {} })(plan(`${DETACH}; exec sleep 30`), "claude");

        const job = await jobOf();

        agent.killNow();
        addon?.agentRunsKill();
        // The signal is sent before that returns; the process needs a moment to go.
        await vi.waitFor(() => expect(isAlive(job)).toBe(false), { timeout: 5000 });
    });
});
