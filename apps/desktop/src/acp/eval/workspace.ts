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
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { pickEnv } from "./env";
import type { EvalTask } from "./tasks";

const SKIPPED_NAMES = new Set([".git", "__pycache__", "node_modules", "target"]);

const copyTree = (from: string, to: string): void => {
    cpSync(from, to, { filter: (source) => !SKIPPED_NAMES.has(path.basename(source)), force: true, recursive: true });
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

export const removeWorkdir = (workdir: string): void => {
    rmSync(workdir, { force: true, recursive: true });
};

export const SENTINEL = "EVAL-CHECK-PASSED";

export interface CheckResult {
    exitCode: number | null;
    /** Why the check could not run at all (its tool is missing): the agent's work was not judged. Never set for a failed check. */
    infrastructure?: string;
    ok: boolean;
    /** The tail of what the check printed. */
    output: string;
    timedOut: boolean;
}

/** The command that runs a check script, by its extension. */
export const checkCommand = (script: string): { args: string[]; command: string } => {
    const extension = path.extname(script);

    if (extension === ".mjs") {
        return { args: ["--no-warnings", script], command: process.execPath };
    }

    if (extension === ".py") {
        return { args: ["-I", "-B", script], command: "python3" };
    }

    if (extension === ".sh") {
        return { args: [script], command: "sh" };
    }

    throw new Error(`no way to run the check ${script}`);
};

/** How a toolchain is asked whether it runs: the command and its argument. */
const PROBES: Record<string, [string, string]> = { cargo: ["cargo", "--version"], python3: ["python3", "--version"] };

/** The toolchain a task's check needs beyond Node, which is always there. */
const toolOf = (task: EvalTask): string | undefined => {
    const extension = path.extname(task.check);

    if (extension === ".py") {
        return "python3";
    }

    return extension === ".sh" ? "cargo" : undefined;
};

/** Says whether a tool, by name, really runs here. */
export type ToolProbe = (name: string) => boolean;

const works = new Map<string, boolean>();

/** Whether the tool really runs here: asked, not looked up (macOS ships a `python3` stub that fails without the command line tools). */
const runsHere: ToolProbe = (name) => {
    let answer = works.get(name);

    if (answer === undefined) {
        const [command, argument] = PROBES[name];

        answer = spawnSync(command, [argument], { stdio: "ignore" }).status === 0;
        works.set(name, answer);
    }

    return answer;
};

/** The reason a task's check cannot run here, or undefined when it can. */
export const toolProblem = (task: EvalTask, probe: ToolProbe = runsHere): string | undefined => {
    const tool = toolOf(task);

    return tool === undefined || probe(tool) ? undefined : `${tool} is not installed or does not run`;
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

const PASSED_THROUGH = ["PATH", "HOME", "USER", "LANG", "TMPDIR", "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN"];

/** An interpreter or toolchain that is not there, or is a stub that cannot run (exit 127 from `sh`, the macOS developer-tools prompt). */
const infrastructureOf = (status: number | null, output: string, errorCode: string | undefined): string | undefined => {
    if (errorCode === "ENOENT" || status === 127) {
        return "the tool the check runs is not installed";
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
    const lastLine = result.stdout.trimEnd().split("\n").at(-1);
    const timedOut = errorCode === "ETIMEDOUT";
    const infrastructure = infrastructureOf(result.status, output, errorCode);

    return {
        exitCode: result.status,
        ...(infrastructure !== undefined && { infrastructure }),
        ok: infrastructure === undefined && result.status === 0 && !timedOut && lastLine === `${SENTINEL} ${nonce}`,
        output: output.slice(-2000),
        timedOut,
    };
};
