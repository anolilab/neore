/** When an agent can be given a memory scope of its own, and how the scope stands around its start. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { AgentScope, ProbeHost } from "./agent-scope";
import { AGENT_SLICE, hasOomKill, onceProbed, probeAgentScopes, scopedLaunch } from "./agent-scope";

const GROUP = "/user.slice/user-1000.slice/user@1000.service/app.slice/app-neore.slice/app-neore-agents.slice";

const UNIT_NAME = /^neore-agent-[0-9a-f]{16}\.scope$/u;

const unitOf = (args: ReadonlyArray<string>): string => args.find((argument) => argument.startsWith("--unit="))?.slice("--unit=".length) ?? "";

const host = (overrides: Partial<ProbeHost> = {}): ProbeHost => {
    return {
        env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", HOME: "/home/x", SECRET: "s", XDG_RUNTIME_DIR: "/run/user/1000" },
        exists: (file) => file === "/usr/bin/systemd-run",
        platform: "linux",
        run: vi.fn(async (_command: string, args: string[]) => `0::${GROUP}/${unitOf(args)}\n`),
        warn: vi.fn(),
        ...overrides,
    };
};

describe("finding out whether agents can have scopes", () => {
    it("makes a throwaway scope with the options of a real start, and gives each start a scope of its own", async () => {
        const linux = host();
        const scopes = await probeAgentScopes(linux);
        const [command, args, env] = vi.mocked(linux.run).mock.calls[0] ?? [];
        const first = scopes?.();
        const second = scopes?.();

        expect(command).toBe("/usr/bin/systemd-run");
        expect(args?.slice(-3)).toEqual(["--", "/bin/cat", "/proc/self/cgroup"]);
        // Nothing else of the app's environment goes to it.
        expect(env).toEqual({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", XDG_RUNTIME_DIR: "/run/user/1000" });
        expect(first?.command).toBe("/usr/bin/systemd-run");
        expect(first?.options).toEqual([
            "--user",
            "--scope",
            "--quiet",
            "--collect",
            "--expand-environment=no",
            "--description=Neore coding agent",
            `--slice=${AGENT_SLICE}`,
            `--unit=${unitOf(first?.options ?? [])}`,
            "-p",
            "MemoryHigh=50%",
            "-p",
            "MemoryMax=75%",
            "-p",
            "OOMPolicy=continue",
        ]);
        expect(args?.slice(0, -3).filter((argument) => !argument.startsWith("--unit="))).toEqual(first?.options.filter((argument) => !argument.startsWith("--unit=")));
        expect(unitOf(first?.options ?? [])).not.toBe(unitOf(second?.options ?? []));
        // An `app-` name would make the core leave the agent's processes running as a program of the person's.
        expect(unitOf(first?.options ?? [])).toMatch(UNIT_NAME);
        expect(first?.unit).toBe(unitOf(first?.options ?? []));
        expect(first?.eventsFile).toBe(`/sys/fs/cgroup${GROUP}/${unitOf(first?.options ?? [])}/memory.events`);
        expect(linux.warn).not.toHaveBeenCalled();
    });

    it.each([
        ["there is no systemd-run", { exists: () => false }],
        [
            "systemd-run fails",
            {
                run: async () => {
                    throw new Error("Failed to connect to user scope bus");
                },
            },
        ],
        ["the command ran in no scope", { run: async () => "0::/user.slice/app.slice/app-neore.scope\n" }],
        ["the system has no unified control groups", { run: async () => "4:memory:/user.slice\n" }],
    ])("gives none, and says so once, when %s", async (_why, overrides) => {
        const linux = host(overrides);

        await expect(probeAgentScopes(linux)).resolves.toBeUndefined();
        expect(linux.warn).toHaveBeenCalledTimes(1);
    });

    it.each(["darwin", "win32", "freebsd"] as const)("asks nothing and says nothing on %s", async (platform) => {
        const other = host({ platform });

        await expect(probeAgentScopes(other)).resolves.toBeUndefined();
        expect(other.run).not.toHaveBeenCalled();
        expect(other.warn).not.toHaveBeenCalled();
    });

    it("probes once, and has nothing until the answer is there", async () => {
        const scopes = (): AgentScope => {
            return { bus: {}, command: "/usr/bin/systemd-run", eventsFile: "/e", options: [], unit: "u.scope" };
        };
        const probe = vi.fn(async () => scopes);
        const cached = onceProbed(probe);
        const asked = cached.start();

        expect(cached.current()).toBeUndefined();
        await asked;
        await cached.start();

        expect(cached.current()).toBe(scopes);
        expect(probe).toHaveBeenCalledTimes(1);
    });
});

describe("a start inside a scope", () => {
    const scope: AgentScope = { bus: { XDG_RUNTIME_DIR: "/run/user/1000" }, command: "/usr/bin/systemd-run", eventsFile: "/e", options: ["--user", "--scope"], unit: "u.scope" };
    const launch = { args: ["-c", "script", "sh", "agent"], command: "/bin/sh", env: { PATH: "/bin" }, lifeline: true, lowerAfterSpawn: { nice: false, oomScoreAdj: false } };

    it("runs systemd-run, then a sh that takes away what the wrapper added, then the launch unchanged", () => {
        const scoped = scopedLaunch(launch, scope);

        expect(scoped.command).toBe("/usr/bin/systemd-run");
        expect(scoped.args).toEqual([
            "--user",
            "--scope",
            "--",
            "/bin/sh",
            "-c",
            'unset INVOCATION_ID; unset XDG_RUNTIME_DIR; unset DBUS_SESSION_BUS_ADDRESS; exec "$@"',
            "sh",
            "/bin/sh",
            "-c",
            "script",
            "sh",
            "agent",
        ]);
        expect(scoped.env).toEqual({ PATH: "/bin", XDG_RUNTIME_DIR: "/run/user/1000" });
        expect(scoped.lifeline).toBe(true);
    });

    it("gives the agent the plan's own values back, carried in the environment and never in the arguments", () => {
        const scoped = scopedLaunch({ ...launch, env: { PATH: "/bin", XDG_RUNTIME_DIR: "/theirs" } }, scope);

        expect(scoped.args.join(" ")).not.toContain("/theirs");
        expect(scoped.args).toContain(
            'unset INVOCATION_ID; export XDG_RUNTIME_DIR="$NEORE_LAUNCH_XDG_RUNTIME_DIR"; unset NEORE_LAUNCH_XDG_RUNTIME_DIR; unset DBUS_SESSION_BUS_ADDRESS; exec "$@"',
        );
        // `systemd-run` itself reaches the app's systemd, whatever the plan says.
        expect(scoped.env).toEqual({ NEORE_LAUNCH_XDG_RUNTIME_DIR: "/theirs", PATH: "/bin", XDG_RUNTIME_DIR: "/run/user/1000" });
    });
});

describe("whether the kernel killed something of a scope", () => {
    let directory = "";

    beforeAll(() => {
        directory = mkdtempSync(path.join(tmpdir(), "neore-scope-"));
    });

    afterAll(() => {
        rmSync(directory, { force: true, recursive: true });
    });

    it("reads the oom_kill counter, and says no where there is nothing to read", () => {
        const events = path.join(directory, "memory.events");

        writeFileSync(events, "low 0\nhigh 3\nmax 40\noom 1\noom_kill 0\noom_group_kill 0\n");
        expect(hasOomKill(events)).toBe(false);
        writeFileSync(events, "low 0\nhigh 3\nmax 40\noom 1\noom_kill 2\noom_group_kill 0\n");
        expect(hasOomKill(events)).toBe(true);
        expect(hasOomKill(path.join(directory, "gone"))).toBe(false);
    });
});
