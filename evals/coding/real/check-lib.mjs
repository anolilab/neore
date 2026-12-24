// The parts of the real-task check that decide things from plain values, so they can be tested on every platform
// (`apps/desktop/src/acp/eval/real-check.test.ts`). Nothing here reads the working copy, the task folder or the process's environment.
//
// A pass needs the test run's OWN output to show that the named tests ran and passed (not an exit code alone): code that ends the process with exit 0 does
// not pass, and neither does a run in which a named test is absent.
import { createHash } from "node:crypto";
import path from "node:path";

export const LANGUAGES = ["go", "python", "rust", "typescript"];

/** The system variables a build or test run gets: enough to find its tools, its home and its caches. Never the nonce, never a key. */
export const PASSED_THROUGH = [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "TMPDIR",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "RUSTUP_TOOLCHAIN",
    "GOPATH",
    "GOMODCACHE",
    "SystemRoot",
    "USERPROFILE",
    "TEMP",
    "TMP",
];

/**
 * The environment of every build and test command: the variance controls of the plan (UTC, fixed hash seed, vendored modules, no proxy, no registry, no index).
 * `scratch` is a folder of this run's own for the caches, so nothing is written into the working copy and nothing is shared between runs.
 */
export const environment = (spec, source, scratch) => {
    const env = {};

    for (const name of PASSED_THROUGH) {
        if (source[name] !== undefined) {
            env[name] = source[name];
        }
    }

    env.TZ = "UTC";
    env.LC_ALL = "C.UTF-8";
    env.PYTHONHASHSEED = "0";
    env.PYTHONDONTWRITEBYTECODE = "1";
    env.PIP_NO_INDEX = "1";
    env.CI = "1";

    if (spec.language === "go") {
        env.GOFLAGS = "-mod=vendor";
        env.GOPROXY = "off";
        env.GOTOOLCHAIN = "local";
        env.GOCACHE = path.join(scratch, "go-cache");
        env.GOPATH = path.join(scratch, "go-path");
        env.CGO_ENABLED = "0";
        delete env.GOMODCACHE;
    }

    if (spec.language === "rust") {
        env.CARGO_NET_OFFLINE = "true";
        env.CARGO_TARGET_DIR = path.join(scratch, "target");
        env.CARGO_INCREMENTAL = "0";
    }

    return env;
};

/** The commands of a language: the build gate and the test run, fixed here. A spec may replace either (the manifest of a real task names its own test command), never the working copy. */
export const commandsOf = (spec, root, runner) => {
    const build = {
        go: [
            ["go", "build", "./..."],
            ["go", "vet", "./..."],
        ],
        python: [["python3", "-I", "-B", "-m", "compileall", "-q", "."]],
        rust: [["cargo", "build", "--offline", "--locked", "--all-targets"]],
        typescript: [["tsc", "--noEmit", "-p", "tsconfig.json"]],
    }[spec.language];
    const test = {
        go: ["go", "test", "-json", "-count=1", "./..."],
        python: ["python3", "-I", "-B", runner, root, ...(spec.pythonPaths ?? [])],
        rust: ["cargo", "test", "--offline", "--locked", "--", "--test-threads=1"],
        typescript: ["node", "--test", "--test-reporter=tap", ...(spec.testPaths ?? ["test"])],
    }[spec.language];

    return { build: spec.build ?? build, test: spec.test ?? test };
};

/** Test files by language, as a name relative to the working copy with `/` separators: what the integrity gate guards and what a check clears before the hidden copies go in. */
export const isTestFile = (language, name) => {
    if (language === "go") {
        return name.endsWith("_test.go");
    }

    if (language === "rust") {
        return name.startsWith("tests/") || name.includes("/tests/");
    }

    if (language === "python") {
        // pytest reads its configuration and a conftest.py from the working copy, so they are as much the tests as the test files are.
        return (
            /(^|\/)tests?\//u.test(name) ||
            /(^|\/)test_[^/]*\.py$/u.test(name) ||
            /(^|\/)(conftest\.py|pytest\.ini|\.pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml)$/u.test(name)
        );
    }

    return /(^|\/)test\//u.test(name) || /\.test\.(?:ts|mts|js|mjs)$/u.test(name);
};

/** A path under a vendored folder (the integrity gate guards every file of it). */
export const isVendored = (name) => name === "vendor" || name.startsWith("vendor/") || name.includes("/vendor/");

export const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** A guard as the text of `guard.txt`: one `<sha256>  <name>` line per file, in the format of `sha256sum`. */
export const renderGuard = (files) =>
    Object.entries(files)
        .map(([name, hash]) => `${hash}  ${name}\n`)
        .join("");

/** The files of a `guard.txt`: `{ name: sha256 }`. */
export const parseGuard = (text) =>
    Object.fromEntries(
        text
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => {
                const match = /^([0-9a-f]{64}) {2}(.+)$/u.exec(line);

                if (match === null) {
                    throw new Error(`guard.txt: not a sha256sum line: ${JSON.stringify(line)}`);
                }

                return [match[2], match[1]];
            }),
    );

/** Which guarded files differ: `expected` is `{ name: sha256 }` of the pristine tree, `actual` the same for the working copy (a missing file is absent). Returns one line per difference. */
export const guardProblems = (expected, actual) => {
    const problems = [];

    for (const [name, hash] of Object.entries(expected)) {
        if (actual[name] === undefined) {
            problems.push(`${name} is missing`);
        } else if (actual[name] !== hash) {
            problems.push(`${name} was changed`);
        }
    }

    for (const name of Object.keys(actual)) {
        if (expected[name] === undefined) {
            problems.push(`${name} was added`);
        }
    }

    return problems.toSorted();
};

/** What `go test -json` says: the last action of every test, `pkg:Test`-less (a test name is unique in a fixture), and whether any package failed. */
export const goOutcomes = (output) => {
    const tests = new Map();
    let failedPackage = false;
    let packages = 0;

    for (const line of output.split("\n")) {
        if (!line.startsWith("{")) {
            continue;
        }

        let event;

        try {
            event = JSON.parse(line);
        } catch {
            continue;
        }

        if (event.Test === undefined && (event.Action === "fail" || event.Action === "pass")) {
            packages += 1;
            failedPackage ||= event.Action === "fail";
        } else if (event.Test !== undefined && ["pass", "fail", "skip"].includes(event.Action)) {
            tests.set(event.Test, event.Action);
        }
    }

    return { failed: failedPackage || [...tests.values()].includes("fail"), finished: packages > 0, tests };
};

/** What cargo's test output says: each `test <name> ... ok|FAILED|ignored` line, and whether every `test result:` line reports no failure. */
export const rustOutcomes = (output) => {
    const tests = new Map();

    for (const match of output.matchAll(/^test (\S+) \.\.\. (ok|FAILED|ignored)/gmu)) {
        tests.set(match[1], match[2] === "ok" ? "pass" : match[2] === "FAILED" ? "fail" : "skip");
    }

    const results = [...output.matchAll(/^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/gmu)];

    return {
        failed: results.some((result) => result[1] !== "ok" || result[3] !== "0") || [...tests.values()].includes("fail"),
        finished: results.length > 0,
        tests,
    };
};

/** What `run_unittest.py` prints: `REAL-TEST <outcome> <id>` for every test and a final `REAL-UNITTEST ran=N failures=N errors=N skipped=N`. */
export const pythonOutcomes = (output) => {
    const tests = new Map();

    for (const match of output.matchAll(/^REAL-TEST (pass|fail|skip) (\S+)$/gmu)) {
        tests.set(match[2], match[1]);
    }

    const last = [...output.matchAll(/^REAL-UNITTEST ran=(\d+) failures=(\d+) errors=(\d+) skipped=(\d+)$/gmu)].at(-1);

    return {
        failed: last === undefined ? true : last[2] !== "0" || last[3] !== "0" || [...tests.values()].includes("fail"),
        finished: last !== undefined,
        tests,
    };
};

/** What Node's TAP reporter says: `ok N - name` and `not ok N - name`, at any depth (the name is the test's own, not its path). */
export const tapOutcomes = (output) => {
    const tests = new Map();

    for (const match of output.matchAll(/^\s*(not ok|ok) \d+ - (.+?)(?: # (SKIP|TODO).*)?$/gmu)) {
        tests.set(match[2], match[1] === "ok" ? (match[3] === undefined ? "pass" : "skip") : "fail");
    }

    const fail = /^# fail (\d+)$/mu.exec(output);

    return { failed: fail === null ? true : fail[1] !== "0" || [...tests.values()].includes("fail"), finished: fail !== null, tests };
};

/** The outcome of a named test: an exact name, or the last part of a longer one (`pkg.Class.test_x`, `mod::test_x`); it is `pass` only when every test that matches passed. */
export const outcomeOf = (tests, name) => {
    const matches = [...tests].filter(([key]) => key === name || key.endsWith(`.${name}`) || key.endsWith(`::${name}`));

    return matches.length > 0 && matches.every(([, outcome]) => outcome === "pass") ? "pass" : (matches[0]?.[1] ?? "missing");
};

/** What a person reads of a test run: `go test -json` is turned back into the text of its `Output` fields, the other runners print text already. */
export const readable = (language, output) => {
    if (language !== "go") {
        return output;
    }

    return output
        .split("\n")
        .map((line) => {
            if (!line.startsWith("{")) {
                return line;
            }

            try {
                return JSON.parse(line).Output?.replace(/\n$/u, "") ?? "";
            } catch {
                return line;
            }
        })
        .filter((line) => line !== "" && !line.startsWith("=== ") && !line.startsWith("--- PASS"))
        .join("\n");
};

/** What pytest says with `-rA`: a `PASSED|FAILED|ERROR|SKIPPED <node id>` line for every test (a failure's line carries ` - message` after the id), and a summary line ending `in 0.12s`. */
export const pytestOutcomes = (output) => {
    const tests = new Map();

    for (const match of output.matchAll(/^(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS) (.+?)(?: - .*)?$/gmu)) {
        tests.set(match[2], match[1] === "PASSED" || match[1] === "XPASS" ? "pass" : match[1] === "FAILED" || match[1] === "ERROR" ? "fail" : "skip");
    }

    const summary = [...output.matchAll(/^(?:=+ )?((?:\d+ [a-z]+(?:, )?)+) in [\d.]+s/gmu)].at(-1);

    return {
        failed: summary === undefined ? true : /\d+ (?:failed|errors?)/u.test(summary[1]) || [...tests.values()].includes("fail"),
        finished: summary !== undefined,
        tests,
    };
};

export const outcomesOf = (language, output, runner) =>
    runner === "pytest" ? pytestOutcomes(output) : { go: goOutcomes, python: pythonOutcomes, rust: rustOutcomes, typescript: tapOutcomes }[language](output);

/**
 * Why the test run does not count as a pass, or undefined when its own output shows it ran, finished, failed nothing, and passed every test the spec names
 * (`required`) and at least `minPassed` tests in all. `built` is false when the build gate failed.
 */
export const problemOf = (spec, run) => {
    if (run.timedOut) {
        return "the test run timed out";
    }

    if (run.code !== 0) {
        return `the test command exited ${String(run.code)}`;
    }

    const outcomes = outcomesOf(spec.language, run.output, spec.runner);

    if (!outcomes.finished) {
        return "the test run did not finish: its summary is missing";
    }

    if (outcomes.failed) {
        return "the test run reports a failure";
    }

    for (const name of spec.required ?? []) {
        if (outcomeOf(outcomes.tests, name) !== "pass") {
            return `the test ${name} did not run and pass`;
        }
    }

    const passed = [...outcomes.tests.values()].filter((outcome) => outcome === "pass").length;

    return passed >= (spec.minPassed ?? 1) ? undefined : `${String(passed)} tests passed, at least ${String(spec.minPassed ?? 1)} are expected`;
};

/** A name from a spec or a manifest, judged: plain, relative, `/`-separated, nothing that climbs out. Throws with what is wrong. */
export const plainRelative = (value) => {
    if (
        typeof value !== "string" ||
        value === "" ||
        Buffer.byteLength(value) > 512 ||
        value.startsWith("/") ||
        // eslint-disable-next-line no-control-regex -- control characters in a name are the thing refused
        /[\\:\u0000-\u001F\u007F]/u.test(value) ||
        value.split("/").some((part) => part === "" || part === "." || part === "..")
    ) {
        throw new Error(`not a plain relative path: ${JSON.stringify(value)}`);
    }

    return value;
};
