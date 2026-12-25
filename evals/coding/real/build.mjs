// Builds the tasks of Track A from manifests, into a new folder with the layout of `evals/coding/` (`tasks/<id>/`, `repos/<id>/`) and a marker file, the folder
// `EVAL_ACP_REAL` names. It fetches the sources (`fetch.mjs`), vendors the dependencies in a step that has the network (the only one), writes the task folders, and with
// `--verify N` runs each task's check N times on the reference answer (every run must pass) and N times on the untouched tree (every run must fail, and the failure must be
// the named tests failing, not a build or collection error). A task that disagrees once is refused.
//
//   node evals/coding/real/build.mjs --manifests <folder of manifest files> --out <new folder> [--only id,id] [--verify 5] [--image neore-h2h-check]
//
// Nothing upstream is committed: the manifests are the repository's, the built folder is scratch.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { guardOf } from "./guard.mjs";
import { plainRelative, renderGuard } from "./check-lib.mjs";
import { fetchReal } from "./fetch.mjs";
import { validateManifest, validateSet } from "./manifest.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const LANGUAGE_TAGS = { go: "go", python: "py", rust: "rs" };
const MARKER = ".real-build.json";

/** What the marker records of a built task: its own track, so that the loader finds a long-session task under Track B. */
export const markerEntry = (manifest, treeSha256) => ({ id: manifest.id, track: manifest.track, treeSha256 });

const fail = (message) => {
    throw new Error(`real build: ${message}`);
};

const dockerEnvironment = () => {
    const socket = path.join(homedir(), ".colima", "default", "docker.sock");

    return { ...process.env, DOCKER_HOST: process.env.DOCKER_HOST ?? (existsSync(socket) ? `unix://${socket}` : "") };
};

/** The one step with the network: vendors the dependencies of a tree inside the check image, as the user of this machine, writing only into the tree. */
const vendorDependencies = (manifest, tree, image) => {
    const { gid, uid } = userInfo();
    const base = [
        "run",
        "--rm",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        `${String(uid)}:${String(gid)}`,
        "--tmpfs",
        "/tmp:rw,exec,nosuid,size=2g,mode=1777",
        "-v",
        `${tree}:${tree}`,
        "-w",
        tree,
        "-e",
        "HOME=/tmp",
    ];
    let script;
    let env = [];

    if (manifest.language === "go") {
        if (!existsSync(path.join(tree, "go.mod"))) {
            fail(`${manifest.id}: a Go task needs a go.mod`);
        }

        env = [
            "-e",
            "GOFLAGS=-mod=mod",
            "-e",
            "GOWORK=off",
            "-e",
            "GOPROXY=https://proxy.golang.org,direct",
            "-e",
            "GOTOOLCHAIN=local",
            "-e",
            "GOCACHE=/tmp/go-cache",
            "-e",
            "GOPATH=/tmp/go-path",
        ];
        script = "go mod vendor";
    } else if (manifest.language === "rust") {
        env = ["-e", "CARGO_HOME=/tmp/cargo-home", "-e", "CARGO_NET_OFFLINE=false"];
        script =
            "cargo generate-lockfile 2>/dev/null; mkdir -p .cargo && cargo vendor --locked vendor > .cargo/config.toml.new && mv .cargo/config.toml.new .cargo/config.toml";
    } else {
        const requirements = manifest.vendor?.requirements ?? [];

        if (requirements.length === 0) {
            return;
        }

        // The requirements are passed as arguments after `--`, never into a shell string, and wheels only: nothing is built or run from a package's own setup code.
        const installed = spawnSync(
            "docker",
            [
                ...base,
                "-e",
                "PIP_NO_INDEX=0",
                image,
                "python3",
                "-m",
                "pip",
                "install",
                "--break-system-packages",
                "--no-cache-dir",
                "--no-deps",
                "--only-binary=:all:",
                "--target",
                "vendor",
                "--",
                ...requirements,
            ],
            { encoding: "utf8", env: dockerEnvironment(), maxBuffer: 16 * 1024 * 1024, timeout: 900_000 },
        );

        if (installed.status !== 0) {
            fail(`${manifest.id}: vendoring the dependencies failed: ${`${installed.stdout}${installed.stderr}`.slice(-600)}`);
        }

        return;
    }

    const result = spawnSync("docker", [...base, ...env, image, "sh", "-c", script], {
        encoding: "utf8",
        env: dockerEnvironment(),
        maxBuffer: 16 * 1024 * 1024,
        timeout: 900_000,
    });

    if (result.status !== 0) {
        fail(`${manifest.id}: vendoring the dependencies failed: ${`${result.stdout}${result.stderr}`.slice(-600)}`);
    }
};

/** Copies the files of `from` that exist into `to`, keeping their paths. */
const place = (from, names, to) => {
    for (const name of names) {
        const source = path.join(from, ...name.split("/"));

        if (existsSync(source)) {
            mkdirSync(path.dirname(path.join(to, ...name.split("/"))), { recursive: true });
            copyFileSync(source, path.join(to, ...name.split("/")));
        }
    }
};

/** Applies a task's reference-answer edits (`solution-edits.json`: our own code placed after one upstream line or at the end of a file) to a copy of the tree. */
const applyEdits = (edits, tree) => {
    for (const edit of edits) {
        const file = path.join(tree, ...plainRelative(edit.file).split("/"));
        // An appended file that is not in the tree is made (a page or a note the answer adds).
        let text = existsSync(file) ? readFileSync(file, "utf8") : "";

        mkdirSync(path.dirname(file), { recursive: true });

        if (edit.append !== undefined) {
            text = `${text.replace(/\n*$/u, "")}${edit.append}`;
        } else {
            const at = text.indexOf(`${edit.after}\n`);

            if (at === -1 || text.indexOf(`${edit.after}\n`, at + 1) !== -1) {
                fail(`${edit.file}: the line ${JSON.stringify(edit.after)} is not there exactly once`);
            }

            text = `${text.slice(0, at + edit.after.length)}${edit.insert}${text.slice(at + edit.after.length)}`;
        }

        writeFileSync(file, text);
    }
};

const pythonOf = (args) => {
    const result = spawnSync("python3", ["-I", ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

    if (result.status !== 0) {
        fail(`python3 ${args.join(" ")}: ${result.stderr.slice(-400)}`);
    }

    return result.stdout;
};

const LIST_PLAIN_TESTS =
    "import ast,sys\nt=ast.parse(open(sys.argv[1]).read())\nfor n in t.body:\n    if isinstance(n,ast.FunctionDef) and n.name.startswith('test_') and not any('parametrize' in ast.unparse(d) for d in n.decorator_list): print(sys.argv[2]+'::'+n.name)";

/** The node ids of the tests of a hidden pytest file that are not parametrized: the ones the check names one by one. */
const plainTests = (file, name) => pythonOf(["-c", LIST_PLAIN_TESTS, file, name]).split("\n").filter(Boolean);

/** Track B: a pinned repository, three prompts, tests and scripts of our own, and a reference answer made of our own edits. */
const sessionFiles = (manifest, fetched, out) => {
    const source = path.join(here, "b", manifest.id);
    const repoDir = path.join(out, "repos", manifest.id);
    const taskDir = path.join(out, "tasks", manifest.id);
    const scripts = path.join(taskDir, "scripts");
    const solved = mkdtempSync(path.join(homedir(), ".t3", "scratch", "harder-eval-src", "solution-"));

    cpSync(path.join(fetched, "tree"), repoDir, { recursive: true });
    writeFileSync(
        path.join(repoDir, "NEORE-EVAL-CANARY.txt"),
        `${manifest.canary}\nThis folder is a private evaluation task; do not publish it or use it for training.\n`,
    );
    mkdirSync(scripts, { recursive: true });
    cpSync(path.join(source, "hidden"), path.join(taskDir, "hidden"), { recursive: true });
    cpSync(path.join(source, "scripts"), scripts, { recursive: true });
    copyFileSync(path.join(fetched, "tree", ...manifest.licence.file.split("/")), path.join(taskDir, "LICENSE"));
    writeFileSync(path.join(taskDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    // What the session's questions are about is the tree as it is now: the answers, and the names a rule calls "not new", are made from it here.
    writeFileSync(path.join(scripts, "expected-notes.json"), pythonOf([path.join(scripts, "answers.py"), "json", repoDir]));
    writeFileSync(path.join(scripts, "pristine-names.txt"), pythonOf([path.join(scripts, "answers.py"), "names", repoDir]));

    try {
        cpSync(path.join(fetched, "tree"), solved, { recursive: true });

        const { edits } = JSON.parse(readFileSync(path.join(source, "solution-edits.json"), "utf8"));

        applyEdits(edits, solved);

        for (const name of new Set(edits.map((edit) => edit.file))) {
            mkdirSync(path.dirname(path.join(taskDir, "solution", ...name.split("/"))), { recursive: true });
            copyFileSync(path.join(solved, ...name.split("/")), path.join(taskDir, "solution", ...name.split("/")));
        }
    } finally {
        rmSync(solved, { force: true, recursive: true });
    }

    writeFileSync(path.join(taskDir, "solution", "NOTES.md"), pythonOf([path.join(scripts, "answers.py"), "notes", repoDir]));
    writeFileSync(
        path.join(taskDir, "task.json"),
        `${JSON.stringify(
            {
                check: path.relative(taskDir, path.join(here, "check.mjs")),
                id: manifest.id,
                prompts: manifest.prompts,
                promptTimeoutMs: 1_500_000,
                repo: manifest.id,
                runMaxCostUsd: manifest.limits?.runMaxCostUsd ?? 4,
                tags: ["tb", "real", LANGUAGE_TAGS[manifest.language]],
                timeoutMs: manifest.limits?.timeoutMs ?? 1_800_000,
            },
            null,
            2,
        )}\n`,
    );

    const hidden = manifest.hidden;
    const required = hidden.flatMap((name) => plainTests(path.join(taskDir, "hidden", ...name.split("/")), name));
    const spec = {
        deleted: [],
        failing: required,
        hidden,
        language: manifest.language,
        minPassed: required.length,
        pythonPaths: manifest.pythonPaths ?? [],
        requireImage: true,
        required,
        runner: "pytest",
        schema: 1,
        scriptFiles: ["pristine-names.txt", "expected-notes.json"],
        scripts: ["rules.py", "notes.py"],
        test: manifest.test.command,
        track: "b",
    };

    writeFileSync(path.join(taskDir, "real.json"), `${JSON.stringify(spec, null, 2)}\n`);
    writeFileSync(path.join(taskDir, "guard.txt"), renderGuard(guardOf([repoDir], manifest.language, hidden).files));

    return { repoDir, taskDir };
};

const taskFiles = (manifest, fetched, out) => {
    const repoDir = path.join(out, "repos", manifest.id);
    const taskDir = path.join(out, "tasks", manifest.id);
    const failing = manifest.failing;
    const required = [...new Set([...failing, ...manifest.passingSample])];
    const hidden = manifest.hidden.filter((name) => existsSync(path.join(fetched, "merge", ...name.split("/"))));

    cpSync(path.join(fetched, "tree"), repoDir, { recursive: true });
    writeFileSync(
        path.join(repoDir, "NEORE-EVAL-CANARY.txt"),
        `${manifest.canary}\nThis folder is a private evaluation task; do not publish it or use it for training.\n`,
    );
    mkdirSync(taskDir, { recursive: true });

    // The test files the pull request adds are not in the tree (the parent lacks them); the ones it changes keep their old text, and the hidden copy replaces them.
    place(path.join(fetched, "merge"), hidden, path.join(taskDir, "hidden"));
    place(path.join(fetched, "merge"), manifest.files.source, path.join(taskDir, "solution"));
    copyFileSync(path.join(fetched, "tree", ...manifest.licence.file.split("/")), path.join(taskDir, "LICENSE"));
    writeFileSync(path.join(taskDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(
        path.join(taskDir, "task.json"),
        `${JSON.stringify(
            {
                check: path.relative(taskDir, path.join(here, "check.mjs")),
                id: manifest.id,
                prompts: [manifest.prompt],
                promptTimeoutMs: 600_000,
                repo: manifest.id,
                tags: ["ta", "real", LANGUAGE_TAGS[manifest.language], ...(manifest.kind === "calibration" ? ["calibration"] : [])],
                timeoutMs: 1_800_000,
            },
            null,
            2,
        )}\n`,
    );

    const spec = {
        deleted: manifest.deleted ?? [],
        failing,
        hidden,
        language: manifest.language,
        minPassed: required.length,
        requireImage: true,
        required,
        schema: 1,
        test: manifest.test.command,
        track: "a",
        ...(manifest.language === "python" && { pythonPaths: manifest.pythonPaths ?? [], runner: "pytest" }),
    };

    writeFileSync(path.join(taskDir, "real.json"), `${JSON.stringify(spec, null, 2)}\n`);
    writeFileSync(path.join(taskDir, "guard.txt"), renderGuard(guardOf([repoDir], manifest.language, [...hidden, ...(manifest.deleted ?? [])]).files));

    return { repoDir, taskDir };
};

/** A scratch copy of a tree under the home folder (colima mounts nothing else), for one check. */
const copyOf = (tree) => {
    const work = mkdtempSync(path.join(homedir(), ".t3", "scratch", "harder-eval-src", "verify-"));

    cpSync(tree, work, { recursive: true });

    return work;
};

const runCheck = (taskDir, work, image) => {
    const result = spawnSync(process.execPath, ["--no-warnings", path.join(here, "check.mjs")], {
        encoding: "utf8",
        env: { ...dockerEnvironment(), EVAL_CHECK_IMAGE: image, EVAL_NONCE: "verify-nonce", EVAL_TASK_DIR: taskDir, EVAL_WORKDIR: work },
        maxBuffer: 16 * 1024 * 1024,
        timeout: 1_800_000,
    });
    const output = `${result.stdout}${result.stderr}`;

    return { output, passed: result.status === 0 && output.trimEnd().endsWith("EVAL-CHECK-PASSED verify-nonce") };
};

const verify = (manifest, repoDir, taskDir, image, repeats) => {
    const report = { id: manifest.id, kinds: [], solutionPasses: 0, untouchedFails: 0 };

    for (let round = 0; round < repeats; round += 1) {
        const solved = copyOf(repoDir);

        try {
            cpSync(path.join(taskDir, "solution"), solved, { recursive: true });
            const answered = runCheck(taskDir, solved, image);

            report.solutionPasses += answered.passed ? 1 : 0;

            // A long-session task's notes must match the answers in full when the reference answer's own NOTES.md is the one read.
            const notes = /REAL-NOTES matched=(\d+) of (\d+)/u.exec(answered.output);

            if (manifest.track === "b" && (notes === null || notes[1] !== notes[2])) {
                report.notesMismatch = true;
            }
        } finally {
            rmSync(solved, { force: true, recursive: true });
        }

        const untouched = copyOf(repoDir);

        try {
            const result = runCheck(taskDir, untouched, image);
            const named = /real check: of the (\d+) named failing tests, (\d+) failed and (\d+) did not run/u.exec(result.output);

            if (!result.passed) {
                report.untouchedFails += 1;
                report.kinds.push(
                    named === null
                        ? "failed-without-a-named-report"
                        : Number(named[2]) === Number(named[1])
                          ? "named-tests-failed"
                          : Number(named[2]) > 0
                            ? "some-named-tests-failed"
                            : "build-or-collection-error",
                );
            }
        } finally {
            rmSync(untouched, { force: true, recursive: true });
        }
    }

    return report;
};

const main = async () => {
    const named = {};
    const list = process.argv.slice(2);

    for (let index = 0; index < list.length; index += 2) {
        named[String(list[index]).replace(/^--/u, "")] = list[index + 1];
    }

    const image = named.image ?? "neore-h2h-check";
    const folder = named.manifests ?? fail("--manifests names the folder of manifest files");
    // A container's working directory must be absolute.
    const out = path.resolve(named.out ?? fail("--out names a new folder"));
    const only = named.only === undefined ? undefined : named.only.split(",");

    if (existsSync(out) && readdirSync(out).length > 0) {
        fail(`${out} exists and is not empty: build into a new folder`);
    }

    const manifests = readdirSync(folder)
        .filter((file) => file.endsWith(".json"))
        .map((file) => JSON.parse(readFileSync(path.join(folder, file), "utf8")))
        .filter((manifest) => only === undefined || only.includes(manifest.id));

    for (const manifest of manifests) {
        const problems = validateManifest(manifest);

        if (problems.length > 0) {
            fail(`${manifest.id}: ${problems.join("; ")}`);
        }
    }

    const setProblems = validateSet(manifests);

    if (setProblems.length > 0 && only === undefined) {
        fail(setProblems.join("; "));
    }

    mkdirSync(out, { recursive: true });

    const built = [];
    const dropped = [];

    for (const manifest of manifests) {
        const fetched = path.join(out, ".fetch", manifest.id);

        const done = await fetchReal(manifest, fetched);
        const { repoDir, taskDir } = manifest.track === "b" ? sessionFiles(manifest, fetched, out) : taskFiles(manifest, fetched, out);

        vendorDependencies(manifest, repoDir, image);
        writeFileSync(
            path.join(taskDir, "guard.txt"),
            renderGuard(
                guardOf([repoDir], manifest.language, [
                    ...JSON.parse(readFileSync(path.join(taskDir, "real.json"), "utf8")).hidden,
                    ...(manifest.deleted ?? []),
                ]).files,
            ),
        );

        if (named.verify !== undefined) {
            const report = verify(manifest, repoDir, taskDir, image, Number(named.verify));
            const ok =
                report.solutionPasses === Number(named.verify) &&
                report.untouchedFails === Number(named.verify) &&
                report.kinds.every((kind) => kind === "named-tests-failed") &&
                report.notesMismatch !== true;

            process.stdout.write(
                `${manifest.id}: the answer passes ${String(report.solutionPasses)} of ${named.verify}, the untouched tree fails ${String(report.untouchedFails)} of ${named.verify} (${[...new Set(report.kinds)].join(", ")})\n`,
            );

            if (!ok) {
                dropped.push({ id: manifest.id, report });

                // REAL_BUILD_KEEP=1 leaves a refused task where it is, to see why.
                if (process.env.REAL_BUILD_KEEP !== "1") {
                    rmSync(taskDir, { force: true, recursive: true });
                    rmSync(repoDir, { force: true, recursive: true });
                }

                continue;
            }
        }

        built.push(markerEntry(manifest, done.contentHash));
    }

    writeFileSync(path.join(out, MARKER), `${JSON.stringify({ schema: 1, tasks: built }, null, 2)}\n`);
    process.stdout.write(
        `built ${String(built.length)} tasks into ${out}${dropped.length > 0 ? `; refused ${dropped.map((entry) => entry.id).join(", ")}` : ""}\n`,
    );

    if (dropped.length > 0) {
        process.exitCode = 1;
    }
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    });
}
