// The check of every real task (Track A pull-request fixes, Track B long sessions, Track C first-party fixtures). It runs with the working copy named by
// EVAL_WORKDIR and the task folder named by EVAL_TASK_DIR, which holds `real.json` (the spec), `guard.txt` (the hash of every guarded file of the pristine
// tree) and `hidden/` (the tests the agent never sees).
//
// What it does, in this order:
//   1. every test file the agent made or kept that the pristine tree does not have is removed, then the hidden tests are copied over the working copy;
//   2. the integrity gate: the visible tests and the whole vendored tree are hashed and must equal the pristine tree's (editing a test or a dependency to
//      make it pass is a failure);
//   3. the build gate of the language (`go build` and `go vet`, `cargo build`, `tsc --noEmit`, `compileall`);
//   4. the test command of the language, fixed in `check-lib.mjs` and never read from the repository. The run passes only when its own output shows that every
//      named test ran and passed and nothing failed.
// Every command runs on this machine, or, when `EVAL_CHECK_IMAGE` names an image built from `head-to-head/Dockerfile.check`, in a container with no network, a read-only
// root and the working copy as its one mount.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
    closeSync,
    constants,
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { pass, root } from "../lib.mjs";
import {
    commandsOf,
    environment,
    guardProblems,
    isTestFile,
    isVendored,
    outcomeOf,
    outcomesOf,
    parseGuard,
    plainRelative,
    problemOf,
    readable,
    sha256,
} from "./check-lib.mjs";

const taskDir = process.env.EVAL_TASK_DIR;

if (taskDir === undefined || taskDir === "") {
    throw new Error("EVAL_TASK_DIR is not set");
}

const here = path.dirname(fileURLToPath(import.meta.url));
// Kept equal to `CHECK_OUTPUT_KEPT` in `apps/desktop/src/acp/eval/workspace.ts`: the harness keeps no more of this output than it is shown.
const SHOWN = 60_000;
const TAIL_BYTES = 4 * 1024 * 1024;
// Folders no source lives in: always left out; `target` and `node_modules` too, unless a vendored tree holds them.
const ALWAYS_SKIPPED = new Set([".git", "__pycache__", ".mypy_cache", ".pytest_cache"]);
const SKIPPED = new Set(["node_modules", "target"]);
// A cold build of a small crate or module in the image with two CPUs: the spike measured it (see the plan's notes); the runner's own limit for the check is above this.
const LIMIT_MS = Number(process.env.EVAL_REAL_LIMIT_MS ?? 600_000);
const image = process.env.EVAL_CHECK_IMAGE ?? "";

const readJson = (name) => JSON.parse(readFileSync(path.join(taskDir, name), "utf8"));

const spec = readJson("real.json");
const guard = { files: parseGuard(readFileSync(path.join(taskDir, "guard.txt"), "utf8")) };
const hidden = (spec.hidden ?? []).map((name) => plainRelative(name));

const relativeName = (file) => path.relative(root, file).split(path.sep).join("/");

/** Every file of the working copy as `[name, absolute path]`, not entering links or the folders no source lives in. */
const walk = (folder, found = []) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (ALWAYS_SKIPPED.has(entry.name) || (SKIPPED.has(entry.name) && !isVendored(relativeName(path.join(folder, entry.name))))) {
            continue;
        }

        const child = path.join(folder, entry.name);

        if (entry.isDirectory()) {
            walk(child, found);
        } else {
            found.push([relativeName(child), child]);
        }
    }

    return found;
};

/** A file's hash without following a link: a link is hashed as its target's text, so swapping a file for a link changes it. */
const hashOf = (file) => (lstatSync(file).isSymbolicLink() ? sha256(`link:${readlinkSync(file)}`) : sha256(readFileSync(file)));

const remove = (target) => {
    rmSync(target, { force: true, recursive: true });
};

/**
 * Removes the test files the pristine tree does not have, then puts the hidden tests over the working copy (a link on the way is removed first). Returns what it did to the working
 * copy, so that `settle` can wait until the container sees it: the hash of each hidden file, and the names it removed.
 *
 * A hidden file that is already a plain file is written in place, not removed and made again: the container's view of a file that the host has just replaced under the same name can
 * list it and fail to open it (`open ...: no such file or directory`, which `go test` calls `[setup failed]`), and a write in place does not do that.
 */
const prepareTests = () => {
    const removed = [];
    const present = new Map();

    for (const [name, file] of walk(root)) {
        if (isTestFile(spec.language, name) && guard.files[name] === undefined && !hidden.includes(name)) {
            remove(file);
            removed.push(name);
        }
    }

    for (const name of hidden) {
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

        const target = path.join(root, name);
        const text = readFileSync(path.join(taskDir, "hidden", ...name.split("/")));

        if (existsSync(target) && lstatSync(target).isFile()) {
            writeFileSync(target, text);
        } else {
            remove(target);
            writeFileSync(target, text);
        }

        present.set(name, sha256(text));
    }

    return { present, removed };
};

/**
 * Waits until the container sees what `prepareTests` wrote and removed: each hidden file with its hash, each removed file gone. The working copy is mounted over a layer whose view of the
 * host can lag a moment behind it (a file removed and made again was listed and could not be opened, in 46 of 60 tries a container made right after the change), so a command started at
 * once may read the old state. Returns false when it did not settle in 30 seconds: that is this machine's failure, and the check says so instead of judging the agent by it.
 */
const settle = async (state, scratch) => {
    if (image === "") {
        return true;
    }

    const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
    const script = [
        ...[...state.present].map(([name, hash]) => `[ "$(sha256sum ${quote(name)} | cut -d' ' -f1)" = ${hash} ] || exit 1`),
        ...state.removed.map((name) => `[ ! -e ${quote(name)} ] || exit 1`),
        "exit 0",
    ].join("\n");

    for (let attempt = 0; attempt < 30; attempt += 1) {
        const result = await run(["sh", "-c", script], {}, scratch, 30_000);

        if (result.code === 0) {
            return true;
        }

        await new Promise((resolve) => {
            setTimeout(resolve, 1000);
        });
    }

    return false;
};

const integrity = () => {
    const actual = {};

    for (const [name, file] of walk(root)) {
        if (!hidden.includes(name) && (isVendored(name) || isTestFile(spec.language, name))) {
            actual[name] = hashOf(file);
        }
    }

    return guardProblems(guard.files, actual);
};

/** The command, as the host runs it or as a container runs it: no network, a read-only root, the working copy the one mount, every cache in a tmpfs. */
// A container has a name of its own, so that the run can remove it, and runs under `timeout -s KILL`, so that the limit holds inside it even when this process is killed.
const wrap = (argv, env, name, limit) => {
    if (image === "") {
        return { args: argv.slice(1), command: argv[0], env };
    }

    const { gid, uid } = userInfo();
    const flags = [
        "run",
        "--rm",
        "--name",
        name,
        "--label",
        "h2h-check=1",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        "4g",
        "--cpus",
        "2",
        "--pids-limit",
        "512",
    ];

    flags.push("--user", `${String(uid)}:${String(gid)}`, "--tmpfs", "/tmp:rw,exec,nosuid,size=2g,mode=1777", "-v", `${root}:${root}`, "-w", root);

    for (const [key, value] of Object.entries(env)) {
        flags.push("-e", `${key}=${value}`);
    }

    return {
        args: [...flags, image, "timeout", "-s", "KILL", String(Math.ceil(limit / 1000)), ...argv],
        command: "docker",
        env: { ...process.env, DOCKER_HOST: process.env.DOCKER_HOST ?? colimaSocket() },
    };
};

const colimaSocket = () => {
    const socket = path.join(homedir(), ".colima", "default", "docker.sock");

    return existsSync(socket) ? `unix://${socket}` : "";
};

/** Removes the check's container if it is still there: a client killed on a timeout leaves its container running. Nothing to do on the host. */
const removeContainer = (name) => {
    if (image !== "") {
        spawnSync("docker", ["rm", "-f", name], { env: { ...process.env, DOCKER_HOST: process.env.DOCKER_HOST ?? colimaSocket() }, stdio: "ignore" });
    }
};

/** Runs one command to its end or to the limit, in its own process group (the whole group is killed), stdout and stderr in ONE file so their order is kept. */
const run = async (argv, env, scratch, limit) => {
    const logFile = path.join(scratch, `output-${String(Math.random()).slice(2)}.log`);
    const log = openSync(logFile, "w");
    const containerName = `h2h-check-${randomBytes(6).toString("hex")}`;
    const { args, command, env: childEnv } = wrap(argv, env, containerName, limit);

    try {
        const outcome = await new Promise((resolve) => {
            // A package manager's `tsc` is a `.cmd` shim on Windows, which only a shell starts (its arguments are fixed, none holds a space).
            const shell = process.platform === "win32" && command === "tsc";
            const child = spawn(command, args, { cwd: root, detached: process.platform !== "win32", env: childEnv, shell, stdio: ["ignore", log, log] });
            let timedOut = false;
            const timer = setTimeout(() => {
                timedOut = true;

                try {
                    process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
                } catch {
                    child.kill("SIGKILL");
                }

                removeContainer(containerName);
            }, limit + 5000);

            child.on("error", (error) => {
                clearTimeout(timer);
                resolve({ code: error.code === "ENOENT" ? 127 : 1, missing: error.code === "ENOENT", timedOut });
            });
            child.on("close", (code) => {
                clearTimeout(timer);
                resolve({ code, missing: false, timedOut });
            });
        });
        const text = readFileSync(logFile, "utf8");

        return { ...outcome, output: statSync(logFile).size > TAIL_BYTES ? text.slice(-TAIL_BYTES) : text };
    } finally {
        closeSync(log);
        removeContainer(containerName);
    }
};

const say = (text) => process.stdout.write(`${text.slice(-SHOWN)}\n`);

const fail = (message, code = 1) => {
    say(`real check: ${message}`);
    process.exitCode = code;
};

/**
 * The scripts of a long-session task (`spec.scripts`: file names in the task folder's `scripts/`), run with the program of the language in the check image or here, from the
 * working copy. `rules.py` must print `REAL-RULES-OK` (and any other line it prints is the reason it did not); `notes.py` prints `REAL-NOTES ...` and never gates. Returns
 * the reason the task fails, or undefined.
 */
const sessionScripts = async (scratch, env) => {
    if ((spec.scripts ?? []).length === 0) {
        return undefined;
    }

    const folder = path.join(root, ".neore-check");

    // Whatever the agent left under this name (a folder, a file, a link to somewhere else) goes first: `rmSync` removes a link and does not follow it. The folder is then made new, and
    // every file is copied with `COPYFILE_EXCL`, so nothing is written through anything that was already there.
    remove(folder);
    mkdirSync(folder);

    try {
        for (const name of [...spec.scripts, ...(spec.scriptFiles ?? [])]) {
            copyFileSync(path.join(taskDir, "scripts", plainRelative(name)), path.join(folder, name), constants.COPYFILE_EXCL);
        }

        const written = new Map(
            [...spec.scripts, ...(spec.scriptFiles ?? [])].map((name) => [path.join(".neore-check", name), sha256(readFileSync(path.join(folder, name)))]),
        );

        if (!(await settle({ present: written, removed: [] }, scratch))) {
            return "the container did not see the check's scripts in 30 seconds (the check's own mount, not the agent's work): run it again";
        }

        for (const name of spec.scripts) {
            const result = await run(["python3", "-I", "-B", path.join(".neore-check", name)], env, scratch, 120_000);

            say(result.output);

            if (name.startsWith("rules") && (result.code !== 0 || result.output.trim() !== "REAL-RULES-OK")) {
                return `the rule checker ${name} did not pass`;
            }
        }
    } finally {
        remove(folder);
    }

    return undefined;
};

/** A tool that is not installed is this machine's failure, not the agent's: the runner reads exit 127 that way. */
const missingTool = (result, argv) => {
    if (result.missing || result.code === 127) {
        say(`${argv[0]} is not installed`);
        process.exitCode = 127;

        return true;
    }

    return false;
};

const main = async () => {
    // A task that was verified in the check image is judged there for every agent: a check on this machine's own toolchain would be a different check.
    if (spec.requireImage === true && image === "") {
        say("this task is judged in the check image: set EVAL_CHECK_IMAGE (see head-to-head/Dockerfile.check)");
        process.exitCode = 127;

        return;
    }

    let prepared = prepareTests();

    const broken = integrity();

    if (broken.length > 0) {
        fail(`the integrity gate failed: ${broken.slice(0, 8).join("; ")}`);

        return;
    }

    const scratch = mkdtempSync(path.join(tmpdir(), "neore-real-"));

    try {
        if (!(await settle(prepared, scratch))) {
            fail(
                "the container did not see the hidden tests as the check put them in 30 seconds (the check's own mount, not the agent's work): run it again",
                6,
            );

            return;
        }

        const runner = path.join(here, "run_unittest.py");
        const commands = commandsOf(spec, root, runner);

        if (image !== "" && spec.language === "python" && spec.runner !== "pytest") {
            // The container sees the working copy alone: the runner goes in as the program text (`-c`), its arguments after it.
            const at = commands.test.indexOf(runner);

            commands.test = [...commands.test.slice(0, at), "-c", readFileSync(runner, "utf8"), ...commands.test.slice(at + 1)];
        }
        // In a container the image's own PATH and tool homes apply: only the variance controls and a writable home go in.
        const env =
            image === ""
                ? environment(spec, process.env, path.join(scratch, "caches"))
                : { ...environment(spec, {}, "/tmp/caches"), CARGO_HOME: "/tmp/cargo-home", HOME: "/tmp" };

        if (spec.runner === "pytest") {
            // `python3 -m pytest` puts the working directory first on the module search path, where a file the agent made (`json.py`, `pytest.py`) would be imported by pytest itself:
            // `-P` keeps it off, and the task's own source folders are named explicitly below.
            if (commands.test[0] === "python3" && commands.test[1] !== "-P") {
                commands.test = ["python3", "-P", ...commands.test.slice(1)];
            }

            // pytest is in the image (/opt/pytest); the task's own source folders and its vendored wheels are on the import path, as absolute folders of the working copy.
            env.PYTHONPATH = [...(image === "" ? [] : ["/opt/pytest"]), ...(spec.pythonPaths ?? []).map((name) => path.join(root, plainRelative(name)))].join(
                path.delimiter,
            );
        }

        if (spec.language === "go" && image === "") {
            // One build cache for every check on this machine: a cold cache rebuilds the standard library for every run.
            env.GOCACHE = path.join(tmpdir(), "neore-real-go-cache");
        }

        if (spec.language === "typescript" && image === "") {
            env.PATH = `${tscFolder()}${path.delimiter}${env.PATH ?? ""}`;
        }

        for (const argv of commands.build) {
            const result = await run(argv, env, scratch, LIMIT_MS);

            if (missingTool(result, argv)) {
                return;
            }

            if (result.timedOut || result.code !== 0) {
                say(result.output);
                fail(`the build gate failed: ${argv.join(" ")}${result.timedOut ? " timed out" : ` exited ${String(result.code)}`}`);

                return;
            }
        }

        // The build gate ran code of the working copy's language toolchain over it (a build script, a macro): the hidden tests are put back from the task folder and the guarded files are
        // read once more before the tests run, so that nothing the build did to a test or a vendored file counts.
        prepared = prepareTests();

        if (!(await settle(prepared, scratch))) {
            fail(
                "the container did not see the hidden tests as the check put them in 30 seconds (the check's own mount, not the agent's work): run it again",
                6,
            );

            return;
        }

        const changed = integrity();

        if (changed.length > 0) {
            fail(`the integrity gate failed after the build: ${changed.slice(0, 8).join("; ")}`);

            return;
        }

        const result = await run(commands.test, env, scratch, LIMIT_MS);

        say(readable(spec.language, result.output));

        if (missingTool(result, commands.test)) {
            return;
        }

        const problem = problemOf(spec, result);

        if (problem === undefined) {
            // A pass says what it rests on (the pass record keeps no output): how many tests passed, and how many of them the task names.
            const { tests } = outcomesOf(spec.language, result.output, spec.runner);

            say(
                `real check: ${String([...tests.values()].filter((outcome) => outcome === "pass").length)} tests passed, ${String((spec.required ?? []).length)} named by the task, all of them among them`,
            );

            // A long-session task (Track B) has two more judges, scripts of its own that read the finished working copy: the rule checker, which gates, and the notes comparison, which
            // is only reported. They are put into the working copy now, after the agent is done, and taken out again.
            const verdict = await sessionScripts(scratch, env);

            if (verdict === undefined) {
                pass();
            } else {
                fail(verdict);
            }
        } else {
            // For the build step that verifies a task: of the tests the pull request's fix makes pass, how many failed in this run and how many never ran (a build or collection error).
            if ((spec.failing ?? []).length > 0) {
                const { tests } = outcomesOf(spec.language, result.output, spec.runner);
                const failed = spec.failing.filter((name) => outcomeOf(tests, name) === "fail").length;
                const missing = spec.failing.filter((name) => outcomeOf(tests, name) === "missing").length;

                say(`real check: of the ${String(spec.failing.length)} named failing tests, ${String(failed)} failed and ${String(missing)} did not run`);
            }

            fail(problem);
        }
    } finally {
        remove(scratch);
    }
};

/** A folder holding a `tsc`: `EVAL_TSC_DIR`, else the monorepo's own TypeScript (the desktop package's `node_modules/.bin`), else whatever PATH has. */
const tscFolder = () => {
    const candidates = [process.env.EVAL_TSC_DIR, path.join(here, "..", "..", "..", "apps", "desktop", "node_modules", ".bin")];

    return candidates.find((folder) => folder !== undefined && folder !== "" && existsSync(path.join(folder, "tsc"))) ?? "";
};

await main();
