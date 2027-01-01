import { spawn } from "node:child_process";

import type { GitOptions, GitResult } from "./commit";
import { DRAIN_MS } from "./git-group";

/** How much of the end of each output is kept: enough to see how a hook ended. */
const KEPT_BYTES = 64 * 1024;

/**
 * Runs git and reads all it prints, however much, but keeps only the end: for a step whose output is no answer, only its exit code. The person's hooks print
 * into the same output, and one that runs a test suite can print megabytes; a limit on it would end git in the middle of a commit or a push. The deadline still
 * bounds a hook that never stops. A program a hook left in the background holds the output open after git has ended: it is not waited for, and git's own answer
 * stands. Answers `"late"` once git ended at the deadline, `"stopped"` at once, and `"missing"` when there is no git to start.
 */
export const runKeepingEnd = async (
    program: string,
    args: ReadonlyArray<string>,
    { cwd, env, signal, timeoutMs }: Pick<GitOptions, "cwd" | "env" | "signal" | "timeoutMs">,
): Promise<GitResult | "late" | "missing" | "stopped"> =>
    await new Promise((resolve) => {
        const child = spawn(program, [...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        const ends = { stderr: Buffer.alloc(0), stdout: Buffer.alloc(0) };
        let isLate = false;

        for (const name of ["stderr", "stdout"] as const) {
            child[name].on("data", (chunk: Buffer) => {
                ends[name] = Buffer.concat([ends[name], chunk]).subarray(-KEPT_BYTES);
            });
        }

        const letGo = (): void => {
            child.stdout.destroy();
            child.stderr.destroy();
        };
        // SIGTERM, not SIGKILL, so git removes its lock files.
        const end = (): void => {
            letGo();
            child.kill("SIGTERM");
        };
        const stop = (): void => {
            end();
            resolve("stopped");
        };
        const limit = setTimeout(() => {
            isLate = true;
            end();
        }, timeoutMs);
        const settle = (): void => {
            clearTimeout(limit);
            signal?.removeEventListener("abort", stop);
        };

        child.once("error", (error: NodeJS.ErrnoException) => {
            settle();
            resolve(error.code === "ENOENT" ? "missing" : { code: 1, stdout: "" });
        });
        child.once("exit", () => {
            // From here on neither the deadline nor a stop changes what git answered.
            settle();

            const drain = setTimeout(letGo, DRAIN_MS);

            child.once("close", () => {
                clearTimeout(drain);
            });
        });
        child.once("close", (code, by) => {
            // One that finished well as the deadline came has done its work: a push is on the remote then.
            resolve(isLate && code !== 0 ? "late" : { code: code ?? 1, stderr: ends.stderr.toString("utf8"), stdout: ends.stdout.toString("utf8"), ...(by !== null && { signal: by }) });
        });

        signal?.addEventListener("abort", stop, { once: true });

        if (signal?.aborted === true) {
            stop();
        }
    });
