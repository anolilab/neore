/**
 * Starting and ending the agent process. No shell is involved anywhere: the agent is run by file and argument list, and
 * the one helper program (Windows `taskkill`) the same way.
 */
import { spawn } from "node:child_process";
import { posix, win32 } from "node:path";

import type { Terminal } from "./tui/terminal";

export interface AgentExit {
    code: number | null;
    /** The process could not be started (`ENOENT`, `EACCES`). */
    error?: NodeJS.ErrnoException;
    signal: NodeJS.Signals | null;
}

export interface AgentProcess {
    /** Settles when the process has ended and its output is read to the end. */
    readonly closed: Promise<AgentExit>;
    /** Close the agent's input: it ends what it started and exits by itself. */
    endInput: () => void;
    /** End the agent by force. Its tool commands run in process groups of their own, so this alone may leave them running. */
    kill: () => void;
    /** Ask the agent to stop (SIGTERM, which it answers by ending its tool commands). Windows has no such request: a no-op there. */
    terminate: () => void;
    write: (text: string) => void;
}

/** How long the output of an agent that has ended is still read. */
const DRAIN_MS = 1000;

export type StartAgent = (
    file: string,
    args: ReadonlyArray<string>,
    options: { cwd: string; env: NodeJS.ProcessEnv },
    output: { stderr: (text: string) => void; stdout: (text: string) => void },
) => AgentProcess;

/** What `neore code` needs from the machine; `bin.ts` supplies the real one, tests a scripted one. */
export interface CodeHost {
    /** Run `callback` once after `ms`; returns a function that cancels it. */
    after: (ms: number, callback: () => void) => () => void;
    /** The launch directory: the one folder the agent may touch. */
    cwd: string;
    exists: (path: string) => boolean;
    /** Replaces the default Ctrl-C handling while `neore code` runs; returns a function that restores it. */
    onInterrupt: (handler: () => void) => () => void;
    platform: NodeJS.Platform;
    startAgent: StartAgent;
    /** Aborts when whatever reads this program's standard output has gone away (`... | head -1`). */
    stdoutClosed: AbortSignal;
    /** The terminal for the full-screen UI, when standard input and output are one. Without it there is only the line client. */
    terminal?: Terminal;
}

export const agentBinaryName = (platform: NodeJS.Platform): string => (platform === "win32" ? "neore-host.exe" : "neore-host");

/** The first `name` in the `PATH` of `env` that exists. Windows names the variable `Path` and separates with `;`. */
export const findOnPath = (name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, hasFile: (path: string) => boolean): string | undefined => {
    const path = platform === "win32" ? win32 : posix;
    const key = Object.keys(env).find((candidate) => (platform === "win32" ? candidate.toUpperCase() : candidate) === "PATH");
    const folders = (env[key ?? ""] ?? "").split(path.delimiter);

    for (const folder of folders) {
        // A relative entry (or an empty one, which means the current folder) would let a project folder supply the program.
        if (folder === "" || !path.isAbsolute(folder)) {
            continue;
        }

        const candidate = path.join(folder, name);

        if (hasFile(candidate)) {
            return candidate;
        }
    }

    return undefined;
};

/**
 * Variables whose values are keys. The rule of `is_secret_name` in `packages/device-core/src/agent/secrets.rs`, which
 * decides what the agent scrubs from a tool's output: a copy, so change both together.
 */
const SECRET_NAME = /_(?:key|token|secret|password)$/iu;

export const isSecretName = (name: string): boolean => SECRET_NAME.test(name);

/**
 * The environment the agent is started with: the person's own, without any key. This keeps keys out of the agent's own
 * environment and out of the environment of every command it starts. It does not hide them from a command on macOS: this
 * program is the agent's parent and keeps its own environment, which a sandboxed command can read (`kern.procargs2`). Linux's
 * sandbox covers that; see `sandbox.rs` (`hide_processes`).
 */
export const agentEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([name]) => !isSecretName(name)));

/** The provider keys the agent reads (`KEY_NAMES` in `agent/secrets.rs`). The key of `neore login` is never one of them. */
export const PROVIDER_KEY_NAMES = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"];

/** The provider keys in the person's environment, for the agent's first input line. */
export const providerKeys = (env: NodeJS.ProcessEnv): Record<string, string> => {
    const keys: Record<string, string> = {};

    for (const name of PROVIDER_KEY_NAMES) {
        const value = env[name];

        if (value !== undefined && value.trim() !== "") {
            keys[name] = value;
        }
    }

    return keys;
};

export type KillPlan = { args: string[]; env: NodeJS.ProcessEnv; file: string; kind: "program" } | { kind: "group"; pid: number };

/** `System32` of this Windows installation, from the absolute `SystemRoot` or else `C:\Windows`. */
const windowsSystemFolder = (env: NodeJS.ProcessEnv): string => {
    const root = env["SystemRoot"] ?? env["SYSTEMROOT"];

    return win32.join(root !== undefined && win32.isAbsolute(root) ? root : String.raw`C:\Windows`, "System32");
};

/**
 * How to end an agent by force. A POSIX agent leads its own process group (it is spawned detached), so one signal reaches
 * every process still in it; the agent's tool commands are in groups of their own and are the agent's to end (`terminate`,
 * or its input closing). Windows has no groups here: `taskkill /T` walks the tree from the pid. `taskkill` is named by its
 * full path, never looked up (Node looks in the current folder first on Windows, where a project could supply one), and
 * gets an environment of its own, not this program's keys.
 */
export const killPlan = (platform: NodeJS.Platform, pid: number, env: NodeJS.ProcessEnv = process.env): KillPlan =>
    platform === "win32"
        ? {
              args: ["/pid", String(pid), "/T", "/F"],
              env: { SystemRoot: win32.dirname(windowsSystemFolder(env)) },
              file: win32.join(windowsSystemFolder(env), "taskkill.exe"),
              kind: "program",
          }
        : { kind: "group", pid };

export const startAgent: StartAgent = (file, args, { cwd, env }, output) => {
    const { platform } = process;
    // `detached` on POSIX only makes the agent its own group leader, so the terminal's Ctrl-C does not reach it: this
    // program decides what a Ctrl-C means (a cancel first). On Windows `detached` would open a console of its own.
    const child = spawn(file, [...args], { cwd, detached: platform !== "win32", env, shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let isSettled = false;
    const { promise: closed, resolve: resolveClosed } = Promise.withResolvers<AgentExit>();
    const settle = (exit: AgentExit): void => {
        if (isSettled) {
            return;
        }

        isSettled = true;
        resolveClosed(exit);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", output.stdout);
    child.stderr.on("data", output.stderr);
    // The agent may be gone before the last write: that is reported through `closed`, not as a crash here.
    child.stdin.on("error", () => {});
    child.on("error", (error: NodeJS.ErrnoException) => {
        settle({ code: null, error, signal: null });
    });
    child.on("close", (code, signal) => {
        settle({ code, signal });
    });
    // `close` waits for the output to end, which a process the agent left behind can hold open for as long as it likes. What
    // the agent itself wrote is read by then.
    child.on("exit", (code, signal) => {
        const drained = setTimeout(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            settle({ code, signal });
        }, DRAIN_MS);

        child.once("close", () => {
            clearTimeout(drained);
        });
    });

    return {
        closed,
        endInput: () => {
            child.stdin.end();
        },
        kill: () => {
            if (isSettled || child.pid === undefined) {
                return;
            }

            const plan = killPlan(platform, child.pid);

            try {
                if (plan.kind === "group") {
                    process.kill(-plan.pid, "SIGKILL");
                } else {
                    spawn(plan.file, plan.args, { env: plan.env, shell: false, stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
                }
            } catch {
                // Already gone.
            }
        },
        terminate: () => {
            if (platform === "win32" || isSettled || child.pid === undefined) {
                return;
            }

            try {
                process.kill(-child.pid, "SIGTERM");
            } catch {
                // Already gone.
            }
        },
        write: (text) => {
            child.stdin.write(text);
        },
    };
};
