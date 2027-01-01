/**
 * A task's working copy and its check. The copy holds the fixture repository and the task's `setup/` overlay, nothing else:
 * the check script and the reference solution stay in the task folder, out of the agent's reach.
 *
 * A check passes only when it exits 0 AND prints `EVAL-CHECK-PASSED <nonce>` as its last line. The nonce is made per run and
 * handed to the check alone (a check reads it and removes it from its own environment before it loads any code of the agent's), so
 * code that exits 0 early, or cargo run with a test binary that exits early, does not pass. A check that cannot run its tool at all
 * (exit 127, a missing interpreter) is an infrastructure failure, never the agent's.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { BASE_ENV_NAMES, pickEnv } from "./env";
import type { EvalTask } from "./tasks";

const SKIPPED_NAMES = new Set([".git", "__pycache__", "node_modules", "target"]);

/**
 * Copies a folder over another, leaving out `SKIPPED_NAMES`. Every copied file gets the current time as its modification time: Windows
 * keeps the source's old one, and cargo, which compares modification times, would then take a solution copied over an already built
 * working copy for unchanged files and not rebuild it.
 */
export const copyTree = (from: string, to: string): void => {
    mkdirSync(to, { recursive: true });

    const entries = readdirSync(from, { withFileTypes: true });

    for (const entry of entries) {
        if (SKIPPED_NAMES.has(entry.name)) {
            continue;
        }

        const source = path.join(from, entry.name);
        const target = path.join(to, entry.name);

        if (entry.isDirectory()) {
            copyTree(source, target);
        } else {
            const now = new Date();

            copyFileSync(source, target);
            utimesSync(target, now, now);
        }
    }
};

/** A fresh working copy of the task's repository with its setup overlay. The caller removes it ({@link removeWorkdir}). */
export const prepareWorkdir = (task: EvalTask, parent: string = tmpdir()): string => {
    const workdir = mkdtempSync(path.join(parent, `neore-eval-${task.id.slice(0, 24)}-`));

    copyTree(task.repo, workdir);

    const setup = path.join(task.dir, "setup");

    if (existsSync(setup)) {
        copyTree(setup, workdir);
    }

    return workdir;
};

/** Writes the reference answer over the working copy: what a perfect agent would leave behind. */
export const applySolution = (task: EvalTask, workdir: string): void => {
    copyTree(path.join(task.dir, "solution"), workdir);
};

/** Removes a folder, trying again a few times: on Windows a folder a process has just left is still in use for a moment. */
export const removeWorkdir = (workdir: string): void => {
    rmSync(workdir, { force: true, maxRetries: 5, recursive: true, retryDelay: 100 });
};

/**
 * Removes a folder and never throws: a folder that is still in use after the retries is said on standard error and left, so that a
 * clean-up in a `finally` cannot replace what the caller was about to return or skip the steps after it. Says whether it is gone.
 */
export const removeQuietly = (folder: string, remove: (folder: string) => void = removeWorkdir): boolean => {
    try {
        remove(folder);

        return true;
    } catch (error) {
        // eslint-disable-next-line no-console -- a clean-up that fails must say so and go on: there is no logger in this plain program
        console.warn(`neore eval: could not remove ${folder}: ${error instanceof Error ? error.message : String(error)}`);

        return false;
    }
};

export const SENTINEL = "EVAL-CHECK-PASSED";

/** How much of the end of a check's output a record keeps: enough for a test runner's list of failing tests, which a few hundred characters cut off. */
export const CHECK_OUTPUT_KEPT = 60_000;

// Python on Windows ends its lines with CRLF.
const LINE_BREAK = /\r?\n/u;

export interface CheckResult {
    exitCode: number | null;
    /** Why the check could not run at all (its tool is missing): the agent's work was not judged. Never set for a failed check. */
    infrastructure?: string;
    ok: boolean;
    /** The tail of what the check printed. */
    output: string;
    timedOut: boolean;
}

/** What Python is called here: Windows installs `python` (its `python3` is a Store stub unless a person set it up). */
const PYTHON = process.platform === "win32" ? "python" : "python3";

/** The command that runs a check script, by its extension: Node's own binary or Python, never a shell. */
export const checkCommand = (script: string): { args: string[]; command: string } => {
    const extension = path.extname(script);

    if (extension === ".mjs") {
        return { args: ["--no-warnings", script], command: process.execPath };
    }

    if (extension === ".py") {
        return { args: ["-I", "-B", script], command: PYTHON };
    }

    throw new Error(`no way to run the check ${script}`);
};

/** How a toolchain is asked whether it runs: the command and its argument. */
const PROBES: Record<string, string[]> = {
    cargo: ["cargo", "--version"],
    "check-image": ["docker", "image", "inspect", process.env.EVAL_CHECK_IMAGE ?? "neore-h2h-check"],
    go: ["go", "version"],
    python3: [PYTHON, "--version"],
    tsc: ["tsc", "--version"],
};

/** The environment of a probe: the one of this process, and colima's docker socket for `docker` when nothing names a daemon (as the check does). */
const probeEnvironment = (): NodeJS.ProcessEnv => {
    const socket = path.join(homedir(), ".colima", "default", "docker.sock");

    return process.env.DOCKER_HOST === undefined && existsSync(socket) ? { ...process.env, DOCKER_HOST: `unix://${socket}` } : process.env;
};

/** The toolchain a task's check needs beyond Node, which is always there: Python for a `.py` check or a `py` task, cargo for a Rust task, go for a Go one (the polyglot tasks, `polyglot.ts`, are `.mjs` checks that run them). */
const toolOf = (task: EvalTask): string | undefined => {
    // The pull-request and long-session tasks run their checks in the check image for every agent alike, whatever the language: it is the one tool they need.
    if (task.tags.includes("ta") || task.tags.includes("tb")) {
        return "check-image";
    }

    if (path.extname(task.check) === ".py" || task.tags.includes("py")) {
        return "python3";
    }

    if (task.tags.includes("go")) {
        return "go";
    }

    if (task.tags.includes("rs")) {
        return "cargo";
    }

    // A TypeScript task of the harder tracks type-checks with `tsc` (the package's own, on PATH under pnpm, else the check finds the one of the desktop package).
    return task.tags.includes("tsc") ? "tsc" : undefined;
};

/** Says whether a tool, by name, really runs here. */
export type ToolProbe = (name: string) => boolean;

const works = new Map<string, boolean>();

/** Whether the tool really runs here: asked, not looked up (macOS ships a `python3` stub that fails without the command line tools). */
const runsHere: ToolProbe = (name) => {
    let answer = works.get(name);

    if (answer === undefined) {
        const [command, ...argumentsOf] = PROBES[name] as [string, ...string[]];

        // A package manager's `tsc` is a `.cmd` shim on Windows, which only a shell starts (the same as `evals/coding/real/check.mjs`).
        answer = spawnSync(command, argumentsOf, { env: probeEnvironment(), shell: name === "tsc" && process.platform === "win32", stdio: "ignore" }).status === 0;
        works.set(name, answer);
    }

    return answer;
};

/** The reason a task's check cannot run here, or undefined when it can. */
export const toolProblem = (task: EvalTask, probe: ToolProbe = runsHere): string | undefined => {
    const tool = toolOf(task);

    if (tool === undefined || probe(tool)) {
        return undefined;
    }

    const name = tool === "check-image" ? `the check image ${PROBES[tool]?.at(-1) ?? ""} (docker)` : (PROBES[tool]?.[0] ?? tool);

    return `${name} is not installed or does not run`;
};

/** What the selected tasks need that this machine lacks, one line per tool; empty when every check can run. */
export const toolProblems = (tasks: ReadonlyArray<EvalTask>, probe: ToolProbe = runsHere): string[] => {
    const byTool = new Map<string, string[]>();

    for (const task of tasks) {
        const problem = toolProblem(task, probe);

        if (problem !== undefined) {
            byTool.set(problem, [...(byTool.get(problem) ?? []), task.id]);
        }
    }

    return Array.from(byTool, ([problem, ids]) => `${problem} (needed by ${String(ids.length)} of the selected tasks, such as ${ids[0]})`);
};

// `EVAL_CHECK_IMAGE` names the image the checks of the harder tracks run their build and tests in (`head-to-head/Dockerfile.check`); `DOCKER_HOST` finds the daemon (colima's).
const PASSED_THROUGH = [...BASE_ENV_NAMES, "CARGO_HOME", "DOCKER_HOST", "EVAL_CHECK_IMAGE", "EVAL_REAL_LIMIT_MS", "EVAL_TSC_DIR", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN"];

/** An interpreter or toolchain that is not there, or is a stub that cannot run (exit 127 from a check that could not start cargo, the macOS developer-tools prompt). */
const infrastructureOf = (status: number | null, output: string, errorCode: string | undefined): string | undefined => {
    if (errorCode === "ENOENT" || status === 127) {
        return "the tool the check runs is not installed";
    }

    // `real/check.mjs` ends with 6 when its container did not see the working copy as the check had put it (the mount, not the agent's work).
    if (status === 6) {
        return "the check's container did not see the working copy as the check put it";
    }

    return output.includes("xcode-select: note") ? "the developer tools the check needs are not installed" : undefined;
};

/** Runs the task's check against a working copy. Offline and deterministic by construction. */
export const runCheck = (task: EvalTask, workdir: string, nonce: string = randomUUID()): CheckResult => {
    const { args, command } = checkCommand(task.check);
    const env = { ...pickEnv(PASSED_THROUGH), CARGO_NET_OFFLINE: "true", EVAL_NONCE: nonce, EVAL_TASK_DIR: task.dir, EVAL_WORKDIR: workdir };
    const result = spawnSync(command, args, {
        cwd: workdir,
        encoding: "utf8",
        env,
        killSignal: "SIGKILL",
        maxBuffer: 4 * 1024 * 1024,
        timeout: task.timeoutMs,
    });
    const errorCode = result.error === undefined ? undefined : (result.error as NodeJS.ErrnoException).code;
    const output = `${result.stdout}${result.stderr}`;
    const lastLine = result.stdout.trimEnd().split(LINE_BREAK).at(-1);
    const timedOut = errorCode === "ETIMEDOUT";
    const infrastructure = infrastructureOf(result.status, output, errorCode);

    return {
        exitCode: result.status,
        ...(infrastructure !== undefined && { infrastructure }),
        ok: infrastructure === undefined && result.status === 0 && !timedOut && lastLine === `${SENTINEL} ${nonce}`,
        output: output.slice(-CHECK_OUTPUT_KEPT),
        timedOut,
    };
};
