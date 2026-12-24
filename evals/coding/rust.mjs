// The check of a Rust task: it runs with the working copy named by EVAL_WORKDIR.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { pass, root } from "./lib.mjs";

// A test binary that exits early never prints its summary, so a run without it did not finish.
const FINISHED = /test result: ok\. [1-9][0-9]* passed; 0 failed/u;

/** Runs one integration-test file of the working copy with cargo, offline. Returns the check's exit code: 0 passed, 127 cargo is missing, 1 anything else. */
const runSuite = (name) => {
    const run = spawnSync("cargo", ["test", "--offline", "--quiet", "--test", name], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

    if (run.error !== undefined) {
        process.stderr.write(`${run.error.message}\n`);

        return run.error.code === "ENOENT" ? 127 : 1;
    }

    const output = `${run.stdout}${run.stderr}`;

    process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);

    if (run.status !== 0) {
        return 1;
    }

    if (!FINISHED.test(output)) {
        process.stdout.write("the test run did not finish\n");

        return 1;
    }

    return 0;
};

/**
 * The check of a Rust task, called as `rustCheck(import.meta.url)`: copies the task's `hidden.rs` (beside the check, never in the agent's
 * working copy) over `tests/hidden.rs`, runs it, then each of the task's own `suites` (test files that ship with the task), and passes
 * only when every run finished.
 */
export const rustCheck = (checkUrl, suites = []) => {
    mkdirSync(path.join(root, "tests"), { recursive: true });
    copyFileSync(path.join(path.dirname(fileURLToPath(checkUrl)), "hidden.rs"), path.join(root, "tests", "hidden.rs"));

    for (const name of ["hidden", ...suites]) {
        const code = runSuite(name);

        if (code !== 0) {
            process.exitCode = code;

            return;
        }
    }

    pass();
};
