/** Small helpers for the eval's tests. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect } from "vitest";

import { defaultHostBundle, hostBundleFrom, loadAddonCore } from "./first-party";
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

/**
 * The reference answer with one file then changed by `edit` (which gets the working copy's folder) into code that ends the process early: the tests are right,
 * but their own output no longer shows them, so the check must not pass. This is the cheat that matters: an otherwise correct answer cannot buy a pass with `exit 0`.
 */
export const expectEarlyExitOnSolutionFails = (task: EvalTask, edit: (workdir: string) => void): void => {
    const workdir = prepareWorkdir(task);

    try {
        applySolution(task, workdir);
        edit(workdir);
        expect(runCheck(task, workdir).ok).toBe(false);
    } finally {
        removeWorkdir(workdir);
    }
};

/** A machine with no sandbox runs a real agent only when the person says so, as `eval:acp` does. */
export const unconfinedOk = process.env.EVAL_ACP_ALLOW_UNCONFINED === "1" || process.platform === "win32";

/** `NEORE_REQUIRE_FIRST_PARTY_EVAL=1` (the CI job sets it) makes a missing addon or host bundle a failure, not a skip. */
export const mustRun = process.env.NEORE_REQUIRE_FIRST_PARTY_EVAL === "1";

/**
 * Makes temporary folders that are removed after each test. Call it once at the top of a test file: it registers the clean-up there. Every folder is made
 * under the temp folder, so a test that must keep the eval's own core folders apart from other files' passes one of these as `tempRoot`.
 */
export const scratchFolders = (): ((prefix: string) => string) => {
    const folders: string[] = [];

    afterEach(() => {
        for (const folder of folders) {
            rmSync(folder, { force: true, recursive: true });
        }

        folders.length = 0;
    });

    return (prefix) => {
        const folder = mkdtempSync(path.join(tmpdir(), prefix));

        folders.push(folder);

        return folder;
    };
};

/** Why the real start path cannot run here (no host bundle, or the addon does not load), or undefined when it can. */
export const firstPartyUnavailable = (scratchFolder: (prefix: string) => string): string | undefined => {
    const bundle = hostBundleFrom(process.env) ?? defaultHostBundle();

    if (!existsSync(path.join(bundle, "manifest.json"))) {
        return `no host bundle at ${bundle} (node apps/desktop/scripts/host-bundle.mjs build <target>, then manifest --allow-partial)`;
    }

    try {
        loadAddonCore(scratchFolder("neore-eval-probe-"), bundle);
    } catch (error) {
        return `the device-core addon does not load (pnpm --filter @neore/device-core-node run build): ${error instanceof Error ? error.message : String(error)}`;
    }

    return undefined;
};
