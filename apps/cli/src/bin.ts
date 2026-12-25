/**
 * Process entry: wires the real terminal, network and filesystem into `run`.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";

import { run } from "./cli";
import { startAgent } from "./code/process";
import { TtyTerminal } from "./code/tui/terminal";
import type { Context } from "./commands";
import { configPath } from "./config";
import { readLineFrom } from "./read-line";

const readLine: Context["readLine"] = async (prompt, options) => await readLineFrom(process.stdin, process.stderr, prompt, options);

const readStdin: Context["readStdin"] = async () => {
    if (process.stdin.isTTY) {
        return null;
    }

    const chunks: Buffer[] = [];

    for await (const chunk of process.stdin) {
        chunks.push(chunk as Buffer);
    }

    return Buffer.concat(chunks).toString("utf8");
};

// `neore threads show … | head` closes the pipe early; that is the reader
// being done, not an error worth a stack trace. Stop writing, abort whatever
// is still downloading (a streamed reply), and let the process end with 0 on
// its own rather than cutting it off with `process.exit`.
const pipeClosed = new AbortController();

process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    // EIO: the terminal hung up (an SSH connection that dropped).
    if (error.code === "EPIPE" || error.code === "EIO" || (pipeClosed.signal.aborted && error.code === "ERR_STREAM_DESTROYED")) {
        if (!pipeClosed.signal.aborted) {
            pipeClosed.abort();
            process.stdout.destroy();
        }

        return;
    }

    throw error;
});

/** `fetch`, cut short once the reader has gone. */
const fetchUntilPipeCloses: typeof fetch = async (input, init) =>
    await fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, pipeClosed.signal]) : pipeClosed.signal });

// Ctrl-C mid-stream: end the line cleanly and exit with the conventional 130. `neore code` takes it over while it
// runs: a first Ctrl-C there cancels the agent's turn instead.
const interrupt: { handler?: () => void } = {};

process.on("SIGINT", () => {
    if (interrupt.handler) {
        interrupt.handler();

        return;
    }

    process.stderr.write("\n");
    process.exit(130);
});

const code = await run(process.argv.slice(2), {
    code: {
        // Unref'd: a grace period never keeps a finished command alive.
        after: (ms, callback) => {
            const timer = setTimeout(callback, ms);

            timer.unref();

            return () => {
                clearTimeout(timer);
            };
        },
        cwd: process.cwd(),
        exists: existsSync,
        onInterrupt: (handler) => {
            interrupt.handler = handler;

            return () => {
                interrupt.handler = undefined;
            };
        },
        platform: process.platform,
        startAgent,
        stdoutClosed: pipeClosed.signal,
        ...(process.stdin.isTTY && process.stdout.isTTY && { terminal: new TtyTerminal(process.stdin, process.stdout) }),
    },
    configFile: configPath(),
    fetch: fetchUntilPipeCloses,
    hostname: hostname(),
    io: { env: process.env, stderr: process.stderr, stdout: process.stdout },
    now: () => Date.now(),
    readFile: async (path) => new Uint8Array(await readFile(path)),
    readLine,
    readStdin,
    sleep: async (ms) => {
        await new Promise((resolve) => {
            setTimeout(resolve, ms);
        });
    },
    stdinIsTTY: process.stdin.isTTY === true,
}).catch((error: unknown) => {
    // The abort above surfaces here when the reader left mid-download.
    if (pipeClosed.signal.aborted) {
        return 0;
    }

    throw error;
});

process.exitCode = pipeClosed.signal.aborted ? 0 : code;
