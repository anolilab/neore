/**
 * Starts one of the developer tools and waits for it. Always a program by its absolute path with a list of arguments, never a line of
 * shell, with a clean environment, a deadline and a cap on what it may print.
 */
import { execFile, spawn } from "node:child_process";
import path from "node:path";

import { SimulatorError } from "./simulator-error.js";

export interface ToolCall {
    args: string[];
    /** Added to the clean environment. */
    env?: Record<string, string>;
    file: string;
    /** Written to its standard input, for what must not stand in the process list. */
    input?: string;
    maxBytes?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
}

export interface ToolAnswer {
    /** `null` when it was ended: too slow, too long an answer, or stopped. */
    code: number | null;
    stderr: string;
    stdout: Buffer;
}

export type RunTool = (call: ToolCall) => Promise<ToolAnswer>;

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

/** What the tools need to find their files and nothing else: a variable of the app's own (a token, a proxy) is not theirs. */
const KEPT = [
    "ANDROID_AVD_HOME",
    "ANDROID_EMULATOR_HOME",
    "ANDROID_USER_HOME",
    "DISPLAY",
    "HOME",
    "LOCALAPPDATA",
    "SystemRoot",
    "TEMP",
    "TMP",
    "TMPDIR",
    "USERPROFILE",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
];

export const toolEnvironment = (from: NodeJS.ProcessEnv, extra: Record<string, string> = {}): Record<string, string> => {
    const kept = KEPT.flatMap((name) => {
        const value = from[name];

        return value === undefined ? [] : [[name, value] as const];
    });

    return { ...Object.fromEntries(kept), LANG: "en_US.UTF-8", PATH: process.platform === "win32" ? "" : "/usr/bin:/bin:/usr/sbin:/sbin", ...extra };
};

/** The top of the drive: nothing a tool looks up "here" can have been put there by a project. */
const neutralFolder = (file: string): string => path.parse(file).root;

export const runTool: RunTool = async ({ args, env, file, input, maxBytes = DEFAULT_MAX_BYTES, signal, timeoutMs = DEFAULT_TIMEOUT_MS }) => {
    if (!path.isAbsolute(file)) {
        throw new SimulatorError("A tool has to be named by its whole path.");
    }

    return await new Promise((resolve) => {
        const child = execFile(
            file,
            args,
            {
                cwd: neutralFolder(file),
                encoding: "buffer",
                env: toolEnvironment(process.env, env),
                killSignal: "SIGKILL",
                maxBuffer: maxBytes,
                signal,
                timeout: timeoutMs,
                windowsHide: true,
            },
            (error, stdout, stderr) => {
                const code = error === null ? 0 : error.code;

                resolve({ code: typeof code === "number" ? code : null, stderr: stderr.toString("utf8").slice(0, 4000), stdout });
            },
        );

        // A tool that ends without reading what it was given closes the pipe; that is its answer, not a crash of ours.
        child.stdin?.on("error", () => {});
        child.stdin?.end(input ?? "");
    });
};

/** A tool that failed is an error in our words; its own may quote a path or a device. */
export const must = ({ code }: ToolAnswer, message: string): void => {
    if (code !== 0) {
        throw new SimulatorError(message);
    }
};

/** `onEnd` is told when a program that was running has ended. */
export type StartTool = (call: Pick<ToolCall, "args" | "env" | "file">, onEnd: () => void) => Promise<void>;

const EARLY_END_MS = 2500;

/** Starts a program that goes on by itself, an emulator. Rejects when it ends at once, which is how it says that it cannot start. */
export const startTool: StartTool = async ({ args, env, file }, onEnd) => {
    await new Promise<void>((resolve, reject) => {
        const child = spawn(file, args, { cwd: neutralFolder(file), detached: true, env: toolEnvironment(process.env, env), stdio: "ignore", windowsHide: true });
        const timer = setTimeout(() => {
            child.unref();
            child.once("exit", onEnd);
            resolve();
        }, EARLY_END_MS);
        const fail = (): void => {
            clearTimeout(timer);
            reject(new SimulatorError("The emulator could not start. Start it from Android Studio once to see why."));
        };

        child.once("error", fail);
        child.once("exit", fail);
    });
};
