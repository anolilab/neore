// The check of every polyglot task (`apps/desktop/src/acp/eval/polyglot.ts` writes the task folders this reads): it runs with the working copy named by
// EVAL_WORKDIR and the task folder named by EVAL_TASK_DIR, which holds `polyglot.json` and `hidden/`, the benchmark's own test files.
//
// The agent never sees the tests: they are copied over the working copy here, just before the run, as the benchmark's harness copies them before each of its test
// runs, so a test file the agent made or changed is replaced, and any other test file it left (Go: every `*_test.go`; Rust: the whole `tests/` folder) is removed first.
// The test command is the benchmark's, by language, fixed in this file and never read from the dataset:
//   python  `pytest`                                 -> the standard library's unittest on the test modules (the exercises' tests are unittest classes; nothing to install)
//   go      `go test ./...`                          -> the same, with `-v -count=1` so the run proves it ran tests
//   rust    `cargo test -- --include-ignored`        -> the same, with `--offline`
// A run passes only when the command exits 0 AND its own output shows the hidden tests ran and passed: code that ends the process with exit 0 does not pass.
import { spawn } from "node:child_process";
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { pass, root } from "../lib.mjs";
import { environment, problemOf } from "./check-lib.mjs";

const taskDir = process.env.EVAL_TASK_DIR;

if (taskDir === undefined || taskDir === "") {
    throw new Error("EVAL_TASK_DIR is not set");
}

// The benchmark's own limit for one test run (3 minutes), inside the runner's limit for a check (200 s): this script ends its tests itself, so no process outlives it.
const LIMIT_MS = 180_000;
const TAIL_BYTES = 4 * 1024 * 1024;
const SHOWN = 3000;

const plain = (value) => {
    if (
        typeof value !== "string" ||
        value === "" ||
        value.startsWith("/") ||
        /[\\:\u0000-\u001F]/u.test(value) ||
        value.split("/").some((part) => part === "" || part === "." || part === "..")
    ) {
        throw new Error(`not a plain relative path: ${JSON.stringify(value)}`);
    }

    return value;
};

const readSpec = () => {
    const spec = JSON.parse(readFileSync(path.join(taskDir, "polyglot.json"), "utf8"));

    if (spec.schema !== 1 || !["go", "python", "rust"].includes(spec.language) || !Array.isArray(spec.hidden) || spec.hidden.length === 0) {
        throw new Error("polyglot.json is not a task of this check");
    }

    for (const name of spec.hidden) {
        plain(name);
    }

    return spec;
};

/** Removes a name from the working copy without ever following a link (`rm` of a link removes the link). */
const remove = (target) => {
    rmSync(target, { force: true, recursive: true });
};

/** Every file below the working copy by name, not entering links, for the removal of test files the agent left behind. */
const walk = (folder, found = []) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const child = path.join(folder, entry.name);

        if (entry.isDirectory()) {
            walk(child, found);
        } else {
            found.push(child);
        }
    }

    return found;
};

const clearTests = (spec) => {
    if (spec.language === "rust") {
        remove(path.join(root, "tests"));
    } else if (spec.language === "go") {
        for (const file of walk(root)) {
            if (file.endsWith("_test.go")) {
                remove(file);
            }
        }
    } else {
        // Python imports a package, or a compiled module, before the source file of the same name: whatever the agent left under a test module's name goes.
        for (const entry of readdirSync(root)) {
            if (spec.modules.some((name) => entry === name || (entry.startsWith(`${name}.`) && entry !== `${name}.py`))) {
                remove(path.join(root, entry));
            }
        }
    }
};

/** Puts the hidden tests over the working copy: a link anywhere on the way is removed first, so nothing is written outside the working copy. */
const placeTests = (spec) => {
    for (const name of spec.hidden) {
        const target = path.join(root, ...name.split("/"));
        let folder = root;

        for (const part of path
            .dirname(name)
            .split("/")
            .filter((segment) => segment !== ".")) {
            folder = path.join(folder, part);

            if (existsSync(folder) && lstatSync(folder).isSymbolicLink()) {
                remove(folder);
            }

            mkdirSync(folder, { recursive: true });
        }

        remove(target);
        copyFileSync(path.join(taskDir, "hidden", ...name.split("/")), target);
    }
};

const commandOf = (spec) => {
    if (spec.language === "python") {
        return {
            args: ["-I", "-B", path.join(path.dirname(fileURLToPath(import.meta.url)), "run_unittest.py"), root, ...spec.modules],
            command: process.platform === "win32" ? "python" : "python3",
        };
    }

    if (spec.language === "go") {
        return { args: ["test", "-v", "-count=1", "./..."], command: "go" };
    }

    return { args: ["test", "--offline", "--", "--include-ignored"], command: "cargo" };
};

/** Runs the command to its end or to the time limit, in its own process group where there is one (the whole group is killed), with stdout and stderr in ONE file so their order is kept. */
const run = async ({ args, command }, makeEnvironment) => {
    const folder = mkdtempSync(path.join(tmpdir(), "neore-polyglot-"));
    const logFile = path.join(folder, "output.log");
    const log = openSync(logFile, "w");
    const env = makeEnvironment(folder);

    try {
        const outcome = await new Promise((resolve) => {
            const child = spawn(command, args, { cwd: root, detached: process.platform !== "win32", env, stdio: ["ignore", log, log] });
            let timedOut = false;
            const timer = setTimeout(() => {
                timedOut = true;

                try {
                    process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
                } catch {
                    child.kill("SIGKILL");
                }
            }, LIMIT_MS);

            child.on("error", (error) => {
                clearTimeout(timer);
                resolve({ code: error.code === "ENOENT" ? 127 : 1, missing: error.code === "ENOENT", timedOut });
            });
            child.on("close", (code) => {
                clearTimeout(timer);
                resolve({ code, missing: false, timedOut });
            });
        });
        const size = statSync(logFile).size;
        const text = readFileSync(logFile, "utf8");

        return { ...outcome, output: size > TAIL_BYTES ? text.slice(-TAIL_BYTES) : text };
    } finally {
        closeSync(log);
        remove(folder);
    }
};

const spec = readSpec();

clearTests(spec);
placeTests(spec);

const result = await run(commandOf(spec), (scratch) => environment(spec, process.env, process.platform, tmpdir(), scratch));

process.stdout.write(`${result.output.slice(-SHOWN)}\n`);

if (result.missing) {
    // A tool that is not installed: the runner reads exit 127 as this machine's failure, not the agent's.
    process.stdout.write(`${commandOf(spec).command} is not installed\n`);
    process.exitCode = 127;
} else {
    const problem = problemOf(spec, result);

    if (problem === undefined) {
        pass();
    } else {
        process.stdout.write(`polyglot check: ${problem}\n`);
        process.exitCode = 1;
    }
}
