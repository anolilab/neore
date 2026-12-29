import { spawn } from "node:child_process";

import type { GitOptions, GitResult } from "./commit";
import type { AgentExit } from "./process";
import { unixGroup, windowsTree } from "./process";

/** How long the output of a git that has ended is waited for: a program that left the group can hold it open for good. */
const DRAIN_MS = 1000;

/**
 * Runs git as the leader of a process group of its own, and ends all of it: at a stop, at the deadline, and what git left behind when it is done. For a step
 * that talks to a remote, where git starts others (ssh, a credential helper) that do not end with it. The group has no terminal, so none of them can ask there.
 * Answers `"late"` or `"stopped"` when it was ended, once it has.
 */
export const runInGroup = async (
    program: string,
    args: ReadonlyArray<string>,
    { cwd, env, maxOutputBytes, signal, timeoutMs }: Pick<GitOptions, "cwd" | "env" | "signal" | "timeoutMs"> & { maxOutputBytes: number },
): Promise<GitResult | "late" | "stopped"> => {
    const tree = process.platform === "win32" ? windowsTree({ graceMs: 0 }) : unixGroup;
    const child = spawn(program, [...args], { cwd, detached: tree.detached, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const output = { stderr: "", stdout: "" };
    let ended: "late" | "stopped" | undefined;
    let overflow = false;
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

        try {
            await tree.stop(child, exited);
        } catch {
            // It never started, or is not ours to signal any more: its exit is what is waited for.
        }
    };

    for (const name of ["stderr", "stdout"] as const) {
        child[name].setEncoding("utf8");
        child[name].on("data", (chunk: string) => {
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
            child.stdout.destroy();
            child.stderr.destroy();
        }, DRAIN_MS);

        await closed;
        clearTimeout(drain);

        if (ended !== undefined) {
            return ended;
        }

        return overflow ? { code: 1, overflow: true, stdout: "" } : { code: code ?? 1, ...output, ...(by !== null && { signal: by }) };
    } finally {
        clearTimeout(limit);
        signal?.removeEventListener("abort", stop);
    }
};
