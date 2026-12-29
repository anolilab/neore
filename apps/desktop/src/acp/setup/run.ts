/**
 * Runs a checkout's `.neore/setup` as a process of the same kind as an agent (`process.ts`): its own group, lowered priority, the lifeline
 * that ends it with the app, the core's hold on what leaves the group, and only the environment it is given. Nothing of its output leaves
 * this computer; the last of it is returned for a log.
 */
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

import type { AgentProcess, Spawner } from "../process";
import { SETUP_PATH } from "./script";

export const SETUP_TIMEOUT_MS = 5 * 60_000;
/** The last bytes of the output that are kept. */
export const SETUP_OUTPUT_KEEP_BYTES = 1024 * 1024;
/** How long the output of an ended script is waited for. */
const DRAIN_MS = 1000;

/**
 * `bash ./.neore/setup` from the worktree's root, as the cloud runs it, so a script sees itself in `$0` and `BASH_SOURCE`. The outer bash only
 * folds standard error into standard output, in the order it was written. bash reads the file as it goes, so what was checked can be changed
 * under it by whatever may write the worktree as the person, which could run its own code as the person anyway.
 */
const RUN = `exec 2>&1; exec "$BASH" ./${SETUP_PATH}`;

export type SetupOutcome =
    | { code: number | null; status: "failed" }
    | { status: "finished" }
    | { status: "not_started" }
    | { status: "stopped" }
    | { status: "timeout" };

export interface SetupRequest {
    /** The new worktree. */
    cwd: string;
    env: Record<string, string>;
    /** Ends the run now: a Stop, the app quitting, or an approval that was withdrawn. */
    signal: AbortSignal;
    spawn: Spawner;
    timeoutMs?: number;
}

/** The last {@link SETUP_OUTPUT_KEEP_BYTES} of what was pushed. */
const tail = (): { push: (chunk: Buffer) => void; read: () => Buffer } => {
    const chunks: Buffer[] = [];
    let size = 0;

    return {
        push: (chunk) => {
            chunks.push(chunk);
            size += chunk.length;

            while (chunks.length > 1 && size - (chunks[0] as Buffer).length >= SETUP_OUTPUT_KEEP_BYTES) {
                size -= (chunks.shift() as Buffer).length;
            }
        },
        read: () => Buffer.concat(chunks).subarray(-SETUP_OUTPUT_KEEP_BYTES),
    };
};

/** Waits for the rest of an ended script's output, briefly: something it left holding the pipe must not hold the run. */
const drain = async (output: Readable): Promise<void> => {
    const waited = new AbortController();

    try {
        await Promise.race([finished(output), delay(DRAIN_MS, undefined, { signal: waited.signal })]);
    } catch {
        // The stream broke: what arrived is what there is.
    } finally {
        waited.abort();
    }
};

/** Ends a script and what it started, politely and then by force. */
const end = async (child: AgentProcess): Promise<void> => {
    try {
        await child.stop();
    } catch {
        child.killNow();
    }
};

/** Starts the worktree's script before it returns its promise, unless `signal` has ended the run already. */
export const runSetupScript = async ({ cwd, env, signal, spawn, timeoutMs = SETUP_TIMEOUT_MS }: SetupRequest): Promise<{ outcome: SetupOutcome; output: Buffer }> => {
    if (signal.aborted) {
        return { outcome: { status: "stopped" }, output: Buffer.alloc(0) };
    }

    let child: AgentProcess;

    try {
        child = spawn(
            { args: ["-c", RUN], command: "bash", cwd, env, firstParty: false, gatewayRoute: false, scratch: false, secretNames: [] },
            "worktree-setup",
        );
    } catch (error) {
        return { outcome: { status: "not_started" }, output: Buffer.from((error as Error).message) };
    }

    const output = tail();
    let timedOut = false;
    // Synchronous: a quit cannot wait.
    const kill = (): void => child.killNow();
    const timer = setTimeout(() => {
        timedOut = true;
        void end(child);
    }, timeoutMs);

    signal.addEventListener("abort", kill, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
        output.push(chunk);
    });
    // Nothing is typed: a command that asks gets the end of its input.
    child.stdin.end();

    try {
        const { code } = await child.exited;

        await drain(child.stdout);

        // What the wrappers in front of bash said, when it never ran.
        output.push(Buffer.from(child.stderrTail()));

        let outcome: SetupOutcome = { code, status: "failed" };

        if (signal.aborted) {
            outcome = { status: "stopped" };
        } else if (timedOut) {
            outcome = { status: "timeout" };
        } else if (code === 0) {
            outcome = { status: "finished" };
        }

        return { outcome, output: output.read() };
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", kill);
        child.stdout.destroy();
    }
};
