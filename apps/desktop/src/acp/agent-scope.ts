/**
 * On Linux each coding agent runs in a systemd scope of its own, so that running out of memory ends that agent alone. In the app's own
 * cgroup one agent's memory use can take everything with it: `systemd-oomd` kills a whole cgroup under memory pressure, and the raised
 * out-of-memory score (`process.ts`) steers the kernel's killer only. Measurements and reasoning: `docs/agents/desktop-agent-memory.md`.
 *
 * `systemd-run --scope` registers the scope and then execs the command in its own place, so the pid, the process group, the pipes and
 * the lifeline stay as they were. Where no scope can be had (not Linux, no systemd user manager, one too old for these options, a
 * sandbox that bars it) agents start as they do without this.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type { AgentLaunch } from "./process";

/** Fixed places, never a `PATH`: a plan's `PATH` is partly the person's and partly the folder's. */
const SYSTEMD_RUN_PATHS = ["/usr/bin/systemd-run", "/bin/systemd-run"];
const SYSTEMCTL_PATHS = ["/usr/bin/systemctl", "/bin/systemctl"];
const SH_PATH = "/bin/sh";

/** How long after an agent is gone its scope is looked at: a unit can be registered after the process that asked for it has died. */
const SWEEP_AFTER_MS = 1500;

/** The slice of every agent's scope. Under `app.slice`, which is what `systemd-oomd` watches, so it can pick one agent there. */
export const AGENT_SLICE = "app-neore-agents.slice";

/**
 * Never `app-…`: the core takes a process in an `app-….scope` for a program that was handed to the desktop, and leaves it running
 * when the agent ends (`device-core/src/agent_run/linux.rs`).
 */
const UNIT_PREFIX = "neore-agent-";

/**
 * Per agent, as shares of the machine's physical memory. Provisional: chosen so that one agent cannot take the whole machine, and not
 * measured with real agents. Above the first the agent is slowed and its memory reclaimed, at the second the kernel kills in its scope.
 * With swap, memory past them is swapped out first. Several agents together can still fill the machine; then one of them is ended.
 */
const MEMORY_HIGH = "50%";
const MEMORY_MAX = "75%";

const PROBE_TIMEOUT_MS = 3000;

/** What `systemd-run` needs to reach the person's systemd. The agent gets them only as far as its plan has them. */
const BUS_VARIABLES = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];
/** What `systemd-run` itself puts into the environment of what it execs. */
const ADDED_BY_SYSTEMD = ["INVOCATION_ID"];

/** One start's scope. */
export interface AgentScope {
    /** The app's own bus variables, for `systemd-run` alone. */
    readonly bus: Record<string, string>;
    readonly command: string;
    /** The kernel's counters of the scope's memory events; readable while any process is in the scope. */
    readonly eventsFile: string;
    /** `systemd-run`'s options, up to the `--` before the command. */
    readonly options: string[];
    /** The scope's unit, by its name. */
    readonly unit: string;
}

/** A new scope for each start. */
export type AgentScopes = () => AgentScope;

const scopeOptions = (unit: string): string[] => [
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    // `systemd-run` otherwise expands `$NAME` and `$$` in the arguments, and the launch script and an agent's arguments hold both.
    "--expand-environment=no",
    // Without it the unit's description, which the journal keeps, is the whole command line.
    "--description=Neore coding agent",
    `--slice=${AGENT_SLICE}`,
    `--unit=${unit}`,
    "-p",
    `MemoryHigh=${MEMORY_HIGH}`,
    "-p",
    `MemoryMax=${MEMORY_MAX}`,
    // The default for a scope is to stop all of it once the kernel has killed any one process, a compiler the agent started included.
    "-p",
    "OOMPolicy=continue",
    // No `ManagedOOMPreference`: it can only ask `systemd-oomd` to spare a unit, and these are the ones it should take first.
];

const newUnit = (): string => `${UNIT_PREFIX}${randomBytes(8).toString("hex")}.scope`;

/**
 * `launch` inside `scope`. A `sh` between `systemd-run` and the launch puts back what the wrapper changed in the environment: the bus
 * variables as the plan has them (or gone, if it has none), and nothing `systemd-run` added. Values travel in the environment, never
 * in the arguments.
 */
export const scopedLaunch = (launch: AgentLaunch, scope: AgentScope): AgentLaunch => {
    const env = { ...launch.env };
    const restore: string[] = [];

    for (const name of [...ADDED_BY_SYSTEMD, ...BUS_VARIABLES]) {
        const planned = launch.env[name];

        if (planned === undefined) {
            restore.push(`unset ${name}`);
        } else {
            env[`NEORE_LAUNCH_${name}`] = planned;
            restore.push(`export ${name}="$NEORE_LAUNCH_${name}"; unset NEORE_LAUNCH_${name}`);
        }

        delete env[name];
    }

    return {
        ...launch,
        args: [...scope.options, "--", SH_PATH, "-c", `${restore.join("; ")}; exec "$@"`, "sh", launch.command, ...launch.args],
        command: scope.command,
        env: { ...env, ...scope.bus },
    };
};

const OOM_KILL_COUNT = /^oom_kill (\d+)$/mu;

/** Whether the kernel has killed a process of the scope for lack of memory. False where that cannot be read, also once the scope is gone. */
export const hasOomKill = (eventsFile: string): boolean => {
    try {
        return Number(OOM_KILL_COUNT.exec(readFileSync(eventsFile, "utf8"))?.[1] ?? 0) > 0;
    } catch {
        return false;
    }
};

const EMPTY = /^populated 0$/mu;

/**
 * Removes the scope of an agent that is gone, if it stands empty: an agent stopped while `systemd-run` was still registering leaves a unit
 * that systemd never sees become empty, and keeps until the person logs out. A scope with anything in it is left alone (a shared daemon the
 * agent started lives on there). Best effort, and not waited for.
 */
export const sweepScope = (scope: AgentScope): void => {
    const state = path.join(path.dirname(scope.eventsFile), "cgroup.events");
    const timer = setTimeout(() => {
        try {
            if (!EMPTY.test(readFileSync(state, "utf8"))) {
                return;
            }
        } catch {
            // Gone, as it should be.
            return;
        }

        const systemctl = SYSTEMCTL_PATHS.find((file) => existsSync(file));

        if (systemctl !== undefined) {
            execFile(systemctl, ["--user", "stop", scope.unit], { env: scope.bus, timeout: PROBE_TIMEOUT_MS }, () => {});
        }
    }, SWEEP_AFTER_MS);

    timer.unref();
};

/** What the probe looks at and runs; a test replaces it. */
export interface ProbeHost {
    readonly env: NodeJS.ProcessEnv;
    readonly exists: (file: string) => boolean;
    readonly platform: NodeJS.Platform;
    /** Resolves with the command's output, rejects if it did not exit 0 in time. */
    readonly run: (command: string, args: string[], env: Record<string, string>) => Promise<string>;
    readonly warn: (message: string) => void;
}

const nodeProbeHost = (): ProbeHost => {
    return {
        env: process.env,
        exists: existsSync,
        platform: process.platform,
        run: async (command, args, env) => {
            const { stdout } = await promisify(execFile)(command, args, { encoding: "utf8", env, killSignal: "SIGKILL", timeout: PROBE_TIMEOUT_MS });

            return stdout;
        },
        warn: (message) => console.warn(message),
    };
};

const CGROUP_V2_LINE = /^0::(.+)$/mu;

/**
 * Whether agents can be given scopes here: a throwaway one is made with the options a real start uses, and says which control group it
 * is in, which is where the agents' scopes will be. Undefined, with one line in the log on Linux, if not.
 */
export const probeAgentScopes = async (host: ProbeHost = nodeProbeHost()): Promise<AgentScopes | undefined> => {
    if (host.platform !== "linux") {
        return undefined;
    }

    try {
        const command = SYSTEMD_RUN_PATHS.find((file) => host.exists(file));

        if (command === undefined) {
            throw new Error("there is no systemd-run");
        }

        const bus = Object.fromEntries(
            BUS_VARIABLES.flatMap((name) => {
                const value = host.env[name];

                return value === undefined ? [] : [[name, value]];
            }),
        );
        const unit = newUnit();
        const output = await host.run(command, [...scopeOptions(unit), "--", "/bin/cat", "/proc/self/cgroup"], bus);
        const group = CGROUP_V2_LINE.exec(output)?.[1];

        if (group === undefined || path.posix.basename(group) !== unit) {
            throw new Error("the command did not run in the scope that was asked for");
        }

        const slice = path.posix.join("/sys/fs/cgroup", path.posix.dirname(group));

        return () => {
            const next = newUnit();

            return { bus, command, eventsFile: path.posix.join(slice, next, "memory.events"), options: scopeOptions(next), unit: next };
        };
    } catch (error) {
        host.warn(`[neore-desktop] agents start without a memory scope of their own: ${(error as Error).message.trim()}`);

        return undefined;
    }
};

/** One probe, shared by every spawner. A start that comes before its answer has no scope. */
export const onceProbed = (probe: () => Promise<AgentScopes | undefined>): { current: () => AgentScopes | undefined; start: () => Promise<void> } => {
    let found: AgentScopes | undefined;
    let asked: Promise<void> | undefined;

    return {
        current: () => found,
        start: () => {
            asked ??= (async () => {
                found = await probe();
            })();

            return asked;
        },
    };
};

/** The app's scopes: asked for once in a run. */
export const agentScopes = onceProbed(async () => await probeAgentScopes());
