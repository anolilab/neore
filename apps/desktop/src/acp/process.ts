/**
 * Starting and stopping an agent process. The only way in is a `SpawnPlan` from the Rust core, which decided
 * the command, the folder and the environment; nothing here reads the app's own environment.
 *
 * Unix agents run in their own process group, so stopping one stops the shells and tools it started. A tool that left the group
 * (`setsid`, `nohup … &`) is found and ended by the core (`AgentRuns`, `device-core/src/agent_run.rs`).
 * Windows has no process groups and Node has no Job Object API, so only Neore's own agent runs there (`agentSupported`,
 * `agent-platform.ts`): a real executable, started without a shell, that puts ITSELF in a kill-on-close Job Object as its
 * first act, so everything it starts dies when it does, whether it is stopped, killed, or the desktop crashes (the handle
 * to the job lives in the agent alone, and its stdin closing makes it exit). Third-party agents stay unsupported there:
 * their `.cmd` shims need a shell and nothing holds their tree.
 *
 * On Linux an agent also gets a systemd scope of its own where one can be had, with limits on its memory (`agent-scope.ts`).
 *
 * A crash or a kill of the app takes the agent with it: on Unix a lifeline ({@link LIFELINE}) ends its group, on Windows its own job does.
 *
 * An agent runs at a lower priority than the app, and on Linux is the first the kernel's out-of-memory killer takes:
 * a build or a test run an agent starts must not make the desktop sluggish, or cost the person the window.
 */
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { getPriority, setPriority } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { requireSupported } from "./agent-platform";
import type { AgentScopes } from "./agent-scope";
import { hasOomKill, scopedLaunch, sweepScope } from "./agent-scope";
import type { GatewayGrant } from "./gateway-token";
import type { SpawnPlan } from "./types";

/** How long a polite stop waits before the group is killed. */
const TERM_GRACE_MS = 2000;

/** How long a Windows stop waits after each forceful step (`taskkill`, then a kill) for the agent to be gone. */
const KILL_WAIT_MS = 3000;

/** How long a denied signal waits to learn whether its leader was in fact already exiting. */
const DENIAL_SETTLE_MS = 500;

/** What is kept of an agent's stderr, for an error message. */
export const STDERR_KEEP_BYTES = 4096;
/** Secrets shorter than this are not worth scrubbing: they would garble ordinary text. */
const MIN_SCRUBBED_LENGTH = 4;

/** Whether the platform runs coding agents in general (third-party ones included). False on Windows. */
export const acpSupported = process.platform !== "win32";

/** How an agent ended. */
export interface AgentExit {
    readonly code: number | null;
    /** The kernel killed the agent for lack of memory, in its own scope or because the machine had none left. Never set for an end the app asked for. */
    readonly outOfMemory?: boolean;
    readonly signal: string | null;
}

export interface AgentProcess {
    /** Settles once the agent has exited and what it left running has ended too. */
    readonly exited: Promise<AgentExit>;
    /** Settles once the agent itself has exited, before {@link exited}: what it left running may still be ending. */
    readonly gone: Promise<AgentExit>;
    /** Whether the kernel has killed any process of the agent's scope for lack of memory. Absent where an agent has no scope. */
    readonly hadOomKill?: () => boolean;
    /** SIGKILL to the group, now and without waiting (the app is quitting). */
    killNow: () => void;
    readonly pid: number | undefined;
    /** The text with the values of the variables the user set (and the first-party agent's keys) replaced: safe to put in an error or show in the window. */
    scrub: (text: string) => string;
    /** Length of the longest value `scrub` replaces; 0 when it replaces nothing. A value split across two chunks of text is caught by holding back this much of the tail. */
    readonly secretLength: number;
    stderrTail: () => string;
    readonly stdin: Writable;
    readonly stdout: Readable;
    /** SIGTERM to the group, then SIGKILL after a grace period. Resolves with `exited`. */
    stop: () => Promise<void>;
}

/**
 * Starts the agent `agentKey` as planned. The plan alone says what to run; the key tells a spawner that runs agents elsewhere which of its own to ask for.
 * `gateway` is a minted token for a server's agent: this computer's plan already holds it (in `secrets` and `secretsLine`), a server's does not.
 */
export type Spawner = (plan: SpawnPlan, agentKey: string, gateway?: GatewayGrant) => AgentProcess;

/**
 * The values `scrub` replaces: those of the variables the user set that are in the environment, and every value of `plan.secrets` (Neore's own agent's keys, which
 * are not in `env` any more). Only values, never names: `HOME` and the like are not secrets.
 */
type Masked = Pick<SpawnPlan, "env" | "secretNames" | "secrets">;

const secretValues = (plan: Masked): string[] => {
    const values = [...plan.secretNames.map((name) => plan.env[name]), ...Object.values(plan.secrets ?? {})];

    return values.filter((value): value is string => value !== undefined && value.length >= MIN_SCRUBBED_LENGTH);
};

/**
 * Replaces every occurrence of a variable the user set, in the environment or on the first line of the agent's input. Agents sometimes echo their environment, and a key
 * that was handed over on standard input can be echoed just the same. The built variables (`HOME`, `PATH`, …) are not secrets and stay readable, or every path in a message
 * would be garbled. Longest first: a shorter value that is a prefix of a longer one would otherwise leave the longer one's tail.
 */
export const scrub = (text: string, plan: Masked): string => {
    // `sort` on the list this call built: the desktop's tsconfig `lib` predates `toSorted`.
    // eslint-disable-next-line unicorn/no-array-sort
    const longestFirst = secretValues(plan).sort((a, b) => b.length - a.length);
    let result = text;

    for (const value of longestFirst) {
        result = result.split(value).join("***");
    }

    return result;
};

/** The length of the longest value `scrub` replaces; 0 when it replaces nothing. */
export const longestSecret = (plan: Masked): number => Math.max(0, ...secretValues(plan).map((value) => value.length));

/** How much nicer than the app an agent runs: its niceness is the app's plus this, capped at {@link MAX_NICE}. */
export const AGENT_NICE_DELTA = 10;
export const MAX_NICE = 19;

/** How much the out-of-memory score (Linux, -1000 to 1000) of an agent is raised above the app's, which is never taken below 0. */
export const AGENT_OOM_SCORE_DELTA = 500;
export const MAX_OOM_SCORE_ADJ = 1000;

const NICE_PATH = "/usr/bin/nice";
const SH_PATH = "/bin/sh";
const OOM_SCORE_FILE = "/proc/self/oom_score_adj";

/** The niceness an agent gets when the app runs at `host`: lower than the app's, and never below it. */
export const agentNiceness = (host: number): number => Math.min(host + AGENT_NICE_DELTA, MAX_NICE);

/** The out-of-memory score an agent gets when the app has `host`: higher than the app's, and never below it. */
export const agentOomScoreAdj = (host: number): number => Math.min(Math.max(host, 0) + AGENT_OOM_SCORE_DELTA, MAX_OOM_SCORE_ADJ);

/** What the app itself runs with, and what the machine offers to start an agent already lowered. */
export interface HostPriority {
    readonly hasNice: boolean;
    readonly hasSh: boolean;
    readonly nice: number;
    readonly oomScoreAdj: number;
    readonly platform: NodeJS.Platform;
}

export interface AgentLaunch {
    readonly args: string[];
    readonly command: string;
    /** The environment to spawn with: the plan's, except that a plan's `PWD` rides under {@link LAUNCH_PWD} until `sh` puts it back. */
    readonly env: Record<string, string>;
    /** Whether the command starts the {@link LIFELINE}, which reads descriptor {@link LIFELINE_FD}: the spawn must open it as a pipe the app holds. */
    readonly lifeline: boolean;
    /** Still to do after the spawn because no wrapper could do it before: the agent is then unlowered for its first instants. */
    readonly lowerAfterSpawn: { readonly nice: boolean; readonly oomScoreAdj: boolean };
}

/** The descriptor the lifeline reads: the first one after the agent's own three. */
export const LIFELINE_FD = 3;

/**
 * What ends the agent when the app is gone, however it went (a crash or a kill that no handler sees): a subshell in the agent's own group
 * reads a pipe whose other end only the app holds. At its end the group is asked to end, and killed two seconds later, the grace a stop
 * gives it. It is forked twice, so it is no child the agent would wait for; it holds none of the agent's input or output; and the
 * agent does not get the descriptor. The same as `LIFELINE_WATCHDOG` in `device-core/src/shell.rs`, which ends an agent's terminals.
 *
 * It relies on the agent leading a group of its own ({@link TreeControl.detached}): `kill 0` ends the group it is in. Not covered: what
 * left the group (`setsid`), which only a running app finds (`AgentRuns`).
 */
const LIFELINE = `( ( trap '' TERM; read -r _ <&${String(LIFELINE_FD)}; kill -s TERM 0; /bin/sleep 2 || sleep 2; kill -s KILL 0 ) </dev/null & ) >/dev/null 2>&1; exec ${String(LIFELINE_FD)}<&-`;

/** `command` with the {@link LIFELINE}: the spawn must lead a group of its own and open {@link LIFELINE_FD} as a pipe the app holds. */
export const withLifeline = (command: string, args: ReadonlyArray<string>): { args: string[]; command: string } => {
    return { args: ["-c", `${LIFELINE}; exec "$@"`, "sh", command, ...args], command: SH_PATH };
};

/** Carries a plan's `PWD` past `sh`, which rewrites `PWD` at start; an argument would show it in the world-readable cmdline. */
// eslint-disable-next-line sonarjs/no-hardcoded-passwords -- the name of an environment variable, not a credential
const LAUNCH_PWD = "NEORE_LAUNCH_PWD";

/**
 * The command that starts the agent already lowered, so nothing it forks in its first instants keeps full priority, and with its
 * {@link LIFELINE}. A `sh` starts the lifeline, on Linux writes the out-of-memory score into `/proc/self`, and `exec`s on (same pid, so the
 * agent inherits it; `PWD`, which `sh` adds to the environment, is dropped again, or restored from the environment when the plan sets
 * it); `nice -n DELTA` sets the niceness. The plan's command and arguments travel as separate argv entries, never through a shell
 * string. Without `nice` or `sh` the matching value is set after the spawn instead, and without `sh` there is no lifeline.
 */
export const agentLaunch = (plan: Partial<Pick<SpawnPlan, "env">> & Pick<SpawnPlan, "args" | "command">, host: HostPriority): AgentLaunch => {
    let { args, command } = plan;
    let env = plan.env ?? {};
    const delta = agentNiceness(host.nice) - host.nice;
    const niceInline = host.hasNice && host.platform !== "win32";

    if (niceInline) {
        // `--` ends nice's options, so a command whose name starts with `-` is still the command.
        args = ["-n", String(delta), "--", command, ...args];
        command = NICE_PATH;
    }

    const oomInline = host.platform === "linux" && host.hasSh;
    const lifeline = host.platform !== "win32" && host.hasSh;

    if (lifeline) {
        // A refused write (a read-only /proc) must not stop the agent: the score is only a preference. Before the lifeline, which gets it too.
        const score = oomInline ? `{ echo ${String(agentOomScoreAdj(host.oomScoreAdj))} > ${OOM_SCORE_FILE}; } 2>/dev/null; ` : "";
        const first = `${score}${LIFELINE}`;
        // A PWD the plan sets is put back as given, from the environment, never through the script or argv.
        const { PWD: pwd, ...rest } = env;

        if (pwd === undefined) {
            args = ["-c", `${first}; unset PWD; exec "$@"`, "sh", command, ...args];
        } else {
            env = { ...rest, [LAUNCH_PWD]: pwd };
            args = ["-c", `${first}; export PWD="$${LAUNCH_PWD}"; unset ${LAUNCH_PWD}; exec "$@"`, "sh", command, ...args];
        }

        command = SH_PATH;
    }

    return { args, command, env, lifeline, lowerAfterSpawn: { nice: !niceInline, oomScoreAdj: host.platform === "linux" && !oomInline } };
};

const readHostOomScoreAdj = (): number => {
    try {
        const value = Number(readFileSync(OOM_SCORE_FILE, "utf8").trim());

        return Number.isNaN(value) ? 0 : value;
    } catch {
        return 0;
    }
};

const warned = new Set<string>();

/** The app's own niceness, or undefined where the machine will not tell (a container may deny the query). */
const readHostNice = (): number | undefined => {
    try {
        return getPriority(0);
    } catch (error) {
        if (!warned.has("priority")) {
            warned.add("priority");
            console.warn(`[neore-desktop] cannot read the app's priority, starting agents without lowering it: ${(error as Error).message}`);
        }

        return undefined;
    }
};

const hostPriority = (): HostPriority => {
    const nice = readHostNice();

    return {
        // Lowering is best effort: without a reading there is nothing to lower relative to, so no wrapper.
        hasNice: nice !== undefined && existsSync(NICE_PATH),
        hasSh: existsSync(SH_PATH),
        nice: nice ?? 0,
        oomScoreAdj: process.platform === "linux" ? readHostOomScoreAdj() : 0,
        platform: process.platform,
    };
};

/**
 * Lowers the priority of the agent `pid`, the leader of its group, for the parts {@link agentLaunch} could not do before
 * the start. Best effort — an agent at the normal priority is better than none, and `/proc` may be read-only in a
 * container. What it starts afterwards inherits both values.
 */
export const lowerAgentPriority = (pid: number, host: HostPriority, remaining: AgentLaunch["lowerAfterSpawn"]): void => {
    if (remaining.nice) {
        try {
            setPriority(pid, agentNiceness(host.nice));
        } catch {
            // The process is already gone, or the platform has no such call.
        }
    }

    if (remaining.oomScoreAdj) {
        try {
            writeFileSync(`/proc/${String(pid)}/oom_score_adj`, String(agentOomScoreAdj(host.oomScoreAdj)));
        } catch {
            // No /proc, or the agent ended in between.
        }
    }
};

/** Whether the leader `pid` is known to be gone: its exit was seen, or the system no longer has the pid. */
const leaderGone = (child: ChildProcess, pid: number): boolean => {
    if (child.exitCode !== null || child.signalCode !== null) {
        return true;
    }

    try {
        process.kill(pid, 0);

        return false;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
};

/**
 * Signals a whole process group. A group that is already gone (ESRCH) is the goal, not an error. EPERM is the same
 * only once the leader has exited: macOS answers it for a group whose only member is an exited leader not yet reaped
 * (a command `nice` cannot run ends that way). While the leader lives it is a real denial and surfaces.
 */
const signalGroup = (child: ChildProcess, signal: NodeJS.Signals): void => {
    const { pid } = child;

    if (pid === undefined) {
        return;
    }

    try {
        process.kill(-pid, signal);
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException;

        if (code === "ESRCH" || (code === "EPERM" && leaderGone(child, pid))) {
            return;
        }

        throw error;
    }
};

/** `taskkill` by its absolute path: a bare name would be looked up on a `PATH` an agent's folder could influence. */
export const taskkillPath = (env: NodeJS.ProcessEnv = process.env): string => path.win32.join(env.SystemRoot ?? env.windir ?? String.raw`C:\Windows`, "System32", "taskkill.exe");

/** The arguments that end a process and everything it started (the backstop; the agent's own job is the first line). */
export const taskkillArguments = (pid: number): string[] => ["/T", "/F", "/PID", String(pid)];

/** Runs `taskkill` on `pid` and resolves when it is done; its failure (the process is already gone) is not an error. */
export const taskkill = async (pid: number): Promise<void> => {
    await new Promise<void>((resolve) => {
        const killer = spawn(taskkillPath(), taskkillArguments(pid), { stdio: "ignore", windowsHide: true });

        killer.once("error", () => {
            resolve();
        });
        killer.once("exit", () => {
            resolve();
        });
    });
};

type Exited = Promise<AgentExit>;

/** What a shell that stands before the agent exits with when its agent was killed. */
const KILLED_EXIT_CODE = 128 + 9;

/** Whether `promise` settled within `ms`, without leaving the timer running. */
const settledWithin = async (promise: Promise<unknown>, ms: number): Promise<boolean> => {
    const timer = new AbortController();
    const done = (async () => {
        await promise;

        return true;
    })();
    const settled = await Promise.race([done, delay(ms, false, { signal: timer.signal })]);

    timer.abort();

    return settled;
};

/** How an agent's tree is held and ended on one platform: the one place that differs between a Unix group and a Windows job. */
export interface TreeControl {
    /** Runs once the agent has exited: whatever it left behind goes too. */
    afterExit: (child: ChildProcess) => void;
    /** Whether the agent starts in a process group of its own. */
    readonly detached: boolean;
    /** Ends the tree now and without waiting (the app is quitting). */
    killNow: (child: ChildProcess) => void;
    /** Ends the agent and its tree, politely and then by force; resolves once it has exited, and never hangs on a process that will not. */
    stop: (child: ChildProcess, exited: Exited) => Promise<void>;
}

/** Unix: the agent leads a group of its own, and a signal to the group reaches every tool. */
export const unixGroup: TreeControl = {
    afterExit: (child) => {
        try {
            signalGroup(child, "SIGKILL");
        } catch {
            // Nothing more can be done for a group we may not signal.
        }
    },
    detached: true,
    killNow: (child) => {
        try {
            signalGroup(child, "SIGKILL");
        } catch (error) {
            // The app is quitting and cannot wait or retry; say that something may be left running.
            console.warn(`[neore-desktop] could not kill the agent's process group; a descendant may remain: ${(error as Error).message}`);
        }
    },
    stop: async (child, exited) => {
        try {
            signalGroup(child, "SIGTERM");
        } catch (error) {
            // An exited leader that is not yet reaped answers EPERM on macOS, and its exit follows within moments.
            // If it does not exit, the denial is real: report it rather than wait for a process we cannot signal.
            if (!(await settledWithin(exited, DENIAL_SETTLE_MS))) {
                throw error;
            }
        }

        const timer = setTimeout(() => {
            try {
                signalGroup(child, "SIGKILL");
            } catch {
                // A group we may not signal cannot be helped from a timer; the exit below still ends the wait.
            }
        }, TERM_GRACE_MS);

        await exited;
        clearTimeout(timer);
        // The leader is gone; anything it left behind in the group goes too.
        signalGroup(child, "SIGKILL");
    },
};

/** What a Windows stop waits for at each step, and what it runs; a test replaces them. */
export interface WindowsTreeOptions {
    graceMs?: number;
    killWaitMs?: number;
    taskkill?: (pid: number) => Promise<void>;
    warn?: (message: string) => void;
}

/**
 * Windows: the agent's own kill-on-close job holds its tools, so a stop is the end of its input, then `taskkill /T /F`, then
 * `TerminateProcess` on the agent (which closes the job). Every step is bounded: an agent that survives all three is
 * reported and left, never waited for.
 */
export const windowsTree = (options: WindowsTreeOptions = {}): TreeControl => {
    const { graceMs = TERM_GRACE_MS, killWaitMs = KILL_WAIT_MS, taskkill: run = taskkill, warn = (message: string) => console.warn(message) } = options;

    return {
        // The job already took them when the leader went.
        afterExit: () => {},
        // No groups here, and a detached start would only give the agent a console window.
        detached: false,
        // TerminateProcess on the agent closes its job, which ends everything it started, and the app is quitting.
        killNow: (child) => {
            child.kill();
        },
        stop: async (child, exited) => {
            const { pid } = child;

            if (pid === undefined) {
                return;
            }

            child.stdin?.end();

            if (await settledWithin(exited, graceMs)) {
                return;
            }

            // The backstop. Its failure (the process is already gone, or taskkill could not run) is no reason to stop trying.
            await settledWithin(
                (async () => {
                    try {
                        await run(pid);
                    } catch {
                        // Already gone, or taskkill could not run: the steps after this one say whether it mattered.
                    }
                })(),
                killWaitMs,
            );

            if (await settledWithin(exited, killWaitMs)) {
                return;
            }

            child.kill();

            if (!(await settledWithin(exited, killWaitMs))) {
                warn(`[neore-desktop] the agent (pid ${String(pid)}) did not end after its input closed, taskkill and a kill; it may still be running`);
            }
        },
    };
};

/** The control of this platform. */
const platformTree = (): TreeControl => (process.platform === "win32" ? windowsTree() : unixGroup);

/** The core's hold on what an agent starts, also once that left the agent's group and tree. */
export interface AgentRuns {
    /** The agent is gone: ends what it left running, politely and then by force. */
    end: (mark: string) => Promise<void>;
    /** A new mark, and the variable that carries it into everything the agent starts; `null` where the platform needs none. */
    mark: () => { mark: string; name: string; value: string } | null;
    /** The agent `pid` was started with `mark`. */
    watch: (pid: number, mark: string) => void;
}

/** A spawner that holds and ends its agents' trees with `tree`, and what left them with `runs`. With `scopes`, each agent gets one. */
export const createSpawner = (tree: TreeControl, runs?: AgentRuns, scopes?: () => AgentScopes | undefined): Spawner => (plan) => {
        requireSupported(plan);

        let child: ChildProcess;
        const host = hostPriority();
        const unscoped = agentLaunch(plan, host);
        // A scope's environment is put right by a `sh`, so where there is none (and no lifeline) there is no scope either.
        const scope = unscoped.lifeline ? scopes?.()?.() : undefined;
        const launch = scope === undefined ? unscoped : scopedLaunch(unscoped, scope);
        const run = runs?.mark() ?? undefined;

        try {
            child = spawn(launch.command, launch.args, {
                cwd: plan.cwd,
                detached: tree.detached,
                // Not inherited: the plan's environment is the whole environment.
                env: { ...launch.env, ...(run !== undefined && { [run.name]: run.value }) },
                // The fourth is the lifeline's: nothing is ever written to it, and it closes with this process.
                stdio: ["pipe", "pipe", "pipe", ...(launch.lifeline ? (["pipe"] as const) : [])],
                windowsHide: true,
            });
        } catch (error) {
            // Node names the offending value in some argument errors; say what failed, not what it held. The error
            // itself is not kept as a cause for the same reason.
            // eslint-disable-next-line preserve-caught-error -- the cause can quote an environment value
            throw new Error(`could not start ${plan.command}: ${scrub((error as Error).message, plan)}`);
        }

        if (run !== undefined && child.pid !== undefined) {
            runs?.watch(child.pid, run.mark);
        }

        if (child.pid !== undefined && (launch.lowerAfterSpawn.nice || launch.lowerAfterSpawn.oomScoreAdj)) {
            lowerAgentPriority(child.pid, host, launch.lowerAfterSpawn);
        }

        let stderr = "";
        let endedHere = false;
        let oomKilled = false;
        // Kept once seen: the scope, and its counters, are gone soon after its last process.
        const hadOomKill = (): boolean => {
            oomKilled ||= scope !== undefined && hasOomKill(scope.eventsFile);

            return oomKilled;
        };

        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
            // Scrubbed before it is cut, so a cut cannot leave the tail of a value that the scrub would no longer match.
            stderr = scrub(stderr + chunk, plan).slice(-STDERR_KEEP_BYTES);
        });

        const gone: Exited = new Promise((resolve) => {
            // `error` is a failed spawn (ENOENT, EACCES): the process never ran.
            child.once("error", (error) => {
                stderr = scrub(`${stderr}${error.message}`, plan).slice(-STDERR_KEEP_BYTES);
                resolve({ code: null, signal: null });
            });
            child.once("exit", (code, signal) => {
                // Read before `afterExit`: the lifeline is still in the scope, so its counters are still there.
                const outOfMemory = hadOomKill() && !endedHere && (signal === "SIGKILL" || code === KILLED_EXIT_CODE);

                // The leader is gone, and a crash leaves its shells and tools running in the group. They go with it.
                tree.afterExit(child);
                resolve({ code, signal, ...(outOfMemory && { outOfMemory }) });
            });
        });
        const exited: Exited = (async () => {
            const end = await gone;

            if (scope !== undefined) {
                sweepScope(scope);
            }

            if (run !== undefined) {
                try {
                    await runs?.end(run.mark);
                } catch (error) {
                    console.warn(`[neore-desktop] what an agent left running could not be ended: ${(error as Error).message}`);
                }
            }

            return end;
        })();

        // Without a listener a failed spawn would be an uncaught exception.
        child.on("error", () => {});
        child.stdin?.on("error", () => {});
        child.stdio[LIFELINE_FD]?.on("error", () => {});

        // Neore's own agent's keys are the first line of its input, finished by the core (an empty object too: the agent reads a line and
        // refuses to go on without one). Written on the child's own pipe ahead of the session's frames and never through the session, so
        // no recording or log holds it.
        if (plan.secretsLine !== undefined) {
            child.stdin?.write(plan.secretsLine);
        }

        return {
            exited,
            gone,
            ...(scope !== undefined && { hadOomKill }),
            killNow: () => {
                // Once it has exited its group was ended with it, and the number may be another group's by now.
                if (child.exitCode !== null || child.signalCode !== null) {
                    return;
                }

                endedHere = true;
                tree.killNow(child);
            },
            pid: child.pid,
            scrub: (text) => scrub(text, plan),
            secretLength: longestSecret(plan),
            stderrTail: () => scrub(stderr, plan),
            stdin: child.stdin as Writable,
            stdout: child.stdout as Readable,
            stop: async () => {
                if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
                    endedHere = true;
                    await tree.stop(child, gone);
                }

                await exited;
            },
        };
    };

/** The spawner of this platform. The app passes `scopes` (`agentScopes.current`); without it an agent gets none. */
export const agentSpawner = (runs?: AgentRuns, scopes?: () => AgentScopes | undefined): Spawner => createSpawner(platformTree(), runs, scopes);

export const spawnAgent: Spawner = (plan, agentKey) => agentSpawner()(plan, agentKey);
