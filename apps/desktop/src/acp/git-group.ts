import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import type { GitOptions, GitResult } from "./commit";
import type { AgentExit, TreeControl } from "./process";
import { taskkill, unixGroup, windowsTree, withLifeline } from "./process";

/** How long the output of a git that has ended is waited for: a program that left the group can hold it open for good. */
export const DRAIN_MS = 1000;

/** How a system holds a git and what it started. */
interface Hold {
    /** Begins to end the whole tree before it returns, where a stop of `tree` waits first: the app may be quitting. */
    killTree?: (pid: number) => Promise<void>;
    tree: TreeControl;
}

const systemHold = (): Hold => (process.platform === "win32" ? { killTree: taskkill, tree: windowsTree({ graceMs: 0 }) } : { tree: unixGroup });

/**
 * Runs git as the leader of a process group of its own, and ends all of it: at a stop, at the deadline, and what git left behind when it is done. For a step
 * that talks to a remote, where git starts others (ssh, a credential helper) that do not end with it. The group has no terminal, so none of them can ask there.
 * On Windows a crash of the app leaves it running until its own end. Answers `"late"` or `"stopped"` when it was ended, once it has.
 */
export const runInGroup = async (
    program: string,
    args: ReadonlyArray<string>,
    { cwd, env, maxOutputBytes, signal, timeoutMs }: Pick<GitOptions, "cwd" | "env" | "signal" | "timeoutMs"> & { maxOutputBytes: number },
    { killTree, tree }: Hold = systemHold(),
): Promise<GitResult | "late" | "stopped"> => {
    // With a group of its own it also ends with this app, however that goes.
    const launch = tree.detached ? withLifeline(program, args) : { args: [...args], command: program };
    const child = spawn(launch.command, launch.args, { cwd, detached: tree.detached, env, stdio: ["ignore", "pipe", "pipe", "pipe"], windowsHide: true });
    // Open as asked for above, which the types of a list of four do not say.
    const streams = { stderr: child.stderr as Readable, stdout: child.stdout as Readable };
    const output = { stderr: "", stdout: "" };
    let ended: "late" | "stopped" | undefined;
    let overflow = false;
    let treeGone: Promise<void> | undefined;
    const exited = new Promise<AgentExit>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, by) => {
            resolve({ code, signal: by });
        });
    });
    const closed = new Promise<void>((resolve) => {
        child.once("close", () => {
            resolve();
        });
    });
    const end = async (why?: "late" | "stopped"): Promise<void> => {
        ended ??= why;

        if (child.pid !== undefined) {
            treeGone ??= killTree?.(child.pid);
        }

        try {
            await tree.stop(child, exited);
        } catch {
            // It never started, or is not ours to signal any more: its exit is what is waited for.
        }
    };

    for (const name of ["stderr", "stdout"] as const) {
        streams[name].setEncoding("utf8");
        streams[name].on("data", (chunk: string) => {
            output[name] += chunk;

            if (!overflow && output[name].length > maxOutputBytes) {
                overflow = true;
                void end();
            }
        });
    }

    const stop = (): void => {
        void end("stopped");
    };
    const limit = setTimeout(() => {
        void end("late");
    }, timeoutMs);

    signal?.addEventListener("abort", stop, { once: true });

    if (signal?.aborted === true) {
        stop();
    }

    try {
        const { code, signal: by } = await exited;

        tree.afterExit(child);

        const drain = setTimeout(() => {
            streams.stdout.destroy();
            streams.stderr.destroy();
        }, DRAIN_MS);

        await closed;
        clearTimeout(drain);
        // What git started can outlive it by a moment, and its folder is removed next.
        await Promise.race([treeGone, delay(DRAIN_MS, undefined, { ref: false })]);

        if (ended !== undefined) {
            return ended;
        }

        return overflow ? { code: 1, overflow: true, stdout: "" } : { code: code ?? 1, ...output, ...(by !== null && { signal: by }) };
    } finally {
        clearTimeout(limit);
        signal?.removeEventListener("abort", stop);
    }
};
