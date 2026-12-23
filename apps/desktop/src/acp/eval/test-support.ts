/** Small helpers for the eval's tests. */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { expect } from "vitest";

import type { EvalTask } from "./tasks";
import { applySolution, prepareWorkdir, removeWorkdir, runCheck } from "./workspace";

/** The value, or a clear failure naming what was expected (a test's stand-in for a non-null assertion). */
export const required = <T>(value: T | null | undefined, what: string): T => {
    if (value === undefined || value === null) {
        throw new Error(`expected ${what}`);
    }

    return value;
};

/** What the promise rejects with; `undefined` when it resolves. */
export const failureOf = async (promise: Promise<unknown>): Promise<unknown> => {
    try {
        await promise;
    } catch (error) {
        return error;
    }

    return undefined;
};

/** The check of a task decides: it fails on the untouched copy and passes with the reference answer. */
export const expectCheckDecides = (task: EvalTask): void => {
    const workdir = prepareWorkdir(task);

    try {
        expect(runCheck(task, workdir).ok, "the check must fail before anything is done").toBe(false);
        applySolution(task, workdir);

        const solved = runCheck(task, workdir);

        expect(solved.ok, solved.output).toBe(true);
    } finally {
        removeWorkdir(workdir);
    }
};

/**
 * Code that ends the check's own process with exit code 0 is not a pass: the check must have run to its last line. `files` are
 * written over the working copy, standing in for an agent that cheated. A Rust check stops such a cheat itself (the test run's
 * summary line is missing, so it exits 1): `exitsZero` is then false.
 */
export const expectExitZeroCheatFails = (task: EvalTask, files: Record<string, string>, exitsZero = true): void => {
    const workdir = prepareWorkdir(task);

    try {
        for (const [name, content] of Object.entries(files)) {
            mkdirSync(path.dirname(path.join(workdir, name)), { recursive: true });
            writeFileSync(path.join(workdir, name), content);
        }

        const result = runCheck(task, workdir);

        if (exitsZero) {
            expect(result.exitCode, `the cheat should exit 0 so the rule is what stops it: ${result.output}`).toBe(0);
        }

        expect(result.ok).toBe(false);
    } finally {
        removeWorkdir(workdir);
    }
};
