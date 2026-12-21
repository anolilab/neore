import { spawn } from "node:child_process";
import { devNull } from "node:os";
import path from "node:path";

import { gitEnvironment } from "../git-env";

export class GitError extends Error {
    /** git is not installed (or not on the PATH this app sees). */
    public readonly missing: boolean;

    /** git's exit code, when it ran and said no (`check-ignore` says 1 for "nothing is ignored"). */
    public readonly code: number | undefined;

    public readonly timedOut: boolean;

    public constructor(message: string, flags: { code?: number; missing?: boolean; timedOut?: boolean } = {}) {
        super(message);
        this.code = flags.code;
        this.missing = flags.missing === true;
        this.timedOut = flags.timedOut === true;
    }
}

export interface GitOptions {
    /** Bytes for git's standard input. */
    input?: Buffer | string;
    /** Longest output kept; more fails the call. */
    maxBytes?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
}

/** Runs one git command in a store and returns its standard output. A failure is a {@link GitError} whose message is fixed text, never git's own. */
export type RunGit = (args: ReadonlyArray<string>, options?: GitOptions) => Promise<Buffer>;

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * The settings every git step of a store runs under, on top of `gitEnvironment` (no `GIT_*` from the person, no prompt): the person's own
 * and the system's configuration are not read, no hook, filter monitor or attributes file runs, nothing is converted on its way in or out,
 * and no remote protocol is allowed. The store has its own git directory and index, never the folder's `.git`.
 */
export const storeConfig = (): string[] => [
    "-c",
    "core.hooksPath=",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.safecrlf=false",
    "-c",
    "core.quotepath=off",
    "-c",
    "core.attributesFile=",
    "-c",
    "core.excludesFile=",
    "-c",
    "protocol.allow=never",
    "-c",
    "gc.auto=0",
];

export const storeEnvironment = (base: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
 return {
    ...gitEnvironment(base),
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    ...extra,
};
};

export interface GitTarget {
    env: NodeJS.ProcessEnv;
    gitDir: string;
    /** Where git believes the work tree is. For the rules scratch folder it is that folder; no step of a store reads the person's folder through git except by absolute path. */
    workTree: string | undefined;
}

export const createGit = (target: GitTarget): RunGit => async (args, options = {}) =>
    await new Promise<Buffer>((resolve, reject) => {
        const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
        // `git` is the person's own, found on their PATH like the agents they run; every argument is a fixed flag or a path this module made.
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- see above
        const child = spawn("git", ["--git-dir", target.gitDir, ...(target.workTree === undefined ? [] : ["--work-tree", target.workTree]), ...storeConfig(), ...args], {
            cwd: target.workTree ?? path.dirname(target.gitDir),
            env: target.env,
            signal: options.signal,
            stdio: ["pipe", "pipe", "ignore"],
            windowsHide: true,
        });
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
        }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

        const settle = (action: () => void): void => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            action();
        };

        child.stdout.on("data", (chunk: Buffer) => {
            size += chunk.length;

            if (size > maxBytes) {
                child.kill("SIGKILL");
                settle(() => reject(new GitError("git answered with more than was asked for")));

                return;
            }

            chunks.push(chunk);
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
            settle(() => {
                if (error.code === "ENOENT") {
                    reject(new GitError("git is not installed on this computer", { missing: true }));
                } else if (options.signal?.aborted === true) {
                    reject(new GitError("the capture was stopped", { timedOut: true }));
                } else {
                    reject(new GitError("git could not run"));
                }
            });
        });
        child.on("close", (code) => {
            settle(() => {
                if (timedOut) {
                    reject(new GitError("git did not finish in time", { timedOut: true }));
                } else if (code === 0) {
                    resolve(Buffer.concat(chunks));
                } else {
                    reject(new GitError(`git stopped with code ${String(code)}`, { code: code ?? undefined }));
                }
            });
        });
        // A git that exits before reading its input closes the pipe: the exit code says why, so a broken pipe is not a second error.
        child.stdin.on("error", () => undefined);
        child.stdin.end(options.input);
    });
