import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { validateBaseline } from "./baseline";
import { evalCommand } from "./command";
import { dryArms } from "./dry-run";
import type { PolyglotLoaded } from "./polyglot";
import {
    cargoDependencies,
    CHECK_SCRIPT,
    loadPolyglot,
    MARKER_NAME,
    NOT_CONVERTED,
    PASS_DEFINITION,
    passCounts,
    plainRelative,
    POLYGLOT_PIN,
    selectIds,
    SUPPORTED_LANGUAGES,
    TEST_TIMEOUT_MS,
    verifyMarker,
} from "./polyglot";
import { FIXTURE_APPEND, FIXTURE_INSTRUCTIONS, FIXTURE_INTRODUCTION, writeFixtureDataset } from "./polyglot-fixture";
import { runEval } from "./runner";
import { callsOf, scriptOf } from "./scripted-model";
import type { EvalTask } from "./tasks";
import { EVALS_ROOT } from "./tasks";
import { required, scratchFolders } from "./test-support";
import { applySolution, prepareWorkdir, removeWorkdir, runCheck, toolProblem } from "./workspace";

const scratch = scratchFolders();
const EXCLUDED_ID = /^polyglot-(?:go|py|rs)-[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const PASS_LINE = /^polyglot (?:baseline|feature) python: \d\/2 runs pass \(first-attempt\)$/u;

/** The fixture dataset loaded with the pin check off (its own tiny copy is not the pinned dataset). */
const load = (selection: Parameters<typeof loadPolyglot>[1] = {}): { dataset: string; loaded: PolyglotLoaded } => {
    const dataset = writeFixtureDataset(scratch("neore-polyglot-data-"));
    const loaded = loadPolyglot(dataset, selection, { parent: scratch("neore-polyglot-out-"), pin: null });

    return { dataset, loaded };
};

const taskOf = (loaded: PolyglotLoaded, id: string): EvalTask =>
    required(
        loaded.tasks.find((task) => task.id === id),
        id,
    );

const solutionText = (task: EvalTask, ...parts: string[]): string => readFileSync(path.join(task.dir, "solution", ...parts), "utf8");

/** Whether this machine lets the tests make a symbolic link (Windows needs a right for it): a test that needs one skips where it cannot. */
const canLink = (): boolean => {
    const folder = mkdtempSync(path.join(tmpdir(), "neore-polyglot-link-"));

    try {
        symlinkSync(folder, path.join(folder, "link"));

        return true;
    } catch {
        return false;
    } finally {
        rmSync(folder, { force: true, recursive: true });
    }
};

const python = (): string | undefined => toolProblem({ check: "x.mjs", dir: "", id: "", prompts: [], repo: "", repoName: "", tags: ["py"], timeoutMs: 1 });

describe("converting an exercise into a task of this eval", () => {
    it("makes one task per exercise it can run, in the eval's own format, tagged by language", () => {
        const { loaded } = load();

        expect(loaded.tasks.map((task) => task.id)).toEqual(["polyglot-go-shout", "polyglot-py-shout", "polyglot-rs-shout"]);
        expect(loaded.convertible).toEqual({ go: 1, python: 1, rust: 1 });

        for (const task of loaded.tasks) {
            expect(task.check).toBe(CHECK_SCRIPT);
            expect(task.check.startsWith(EVALS_ROOT)).toBe(true);
            expect(task.tags).toContain("polyglot");
            expect(task.benchmark).toEqual({ name: "polyglot", pass: PASS_DEFINITION });
            expect(task.timeoutMs).toBe(TEST_TIMEOUT_MS);
            expect(task.prompts).toHaveLength(1);
            expect(existsSync(path.join(task.dir, "solution"))).toBe(true);
        }

        expect(taskOf(loaded, "polyglot-py-shout").tags).toEqual(["polyglot", "py"]);
        expect(taskOf(loaded, "polyglot-go-shout").tags).toEqual(["polyglot", "go"]);
        expect(taskOf(loaded, "polyglot-rs-shout").tags).toEqual(["polyglot", "rs"]);
    });

    it("words the prompt as the benchmark's harness does: introduction, instructions, append, then the addendum naming the files to edit", () => {
        const { loaded } = load();
        const prompt = required(taskOf(loaded, "polyglot-py-shout").prompts[0], "a prompt");

        expect(prompt).toBe(
            `${FIXTURE_INTRODUCTION}${FIXTURE_INSTRUCTIONS}${FIXTURE_APPEND}\n####\n\nUse the above instructions to modify the supplied files: shout.py\nDon't change the names of existing functions or classes, as they may be referenced from other code like unit tests, etc.\nOnly use standard libraries, don't suggest installing any packages.\n`,
        );
        // The harness leaves the manifest out of the files it names, and prints file names, not paths.
        expect(taskOf(loaded, "polyglot-rs-shout").prompts[0]).toContain("modify the supplied files: lib.rs\n");
        expect(taskOf(loaded, "polyglot-go-shout").prompts[0]).toContain("modify the supplied files: shout.go\n");
    });

    it("keeps the tests, the example answer and the notes out of the agent's working copy, and the tests in the task folder", () => {
        const { loaded } = load();

        for (const [id, hidden, stub] of [
            ["polyglot-py-shout", "shout_test.py", "shout.py"],
            ["polyglot-go-shout", "shout_test.go", "shout.go"],
            ["polyglot-rs-shout", "tests/shout.rs", "src/lib.rs"],
        ] as const) {
            const task = taskOf(loaded, id);
            const workdir = prepareWorkdir(task);

            try {
                expect(existsSync(path.join(workdir, stub)), id).toBe(true);
                expect(existsSync(path.join(workdir, hidden)), id).toBe(false);
                expect(existsSync(path.join(workdir, ".meta")), id).toBe(false);
                expect(existsSync(path.join(workdir, ".docs")), id).toBe(false);
                expect(existsSync(path.join(task.dir, "hidden", hidden)), id).toBe(true);
                // The stub is the starting text, never the reference answer.
                expect(readFileSync(path.join(workdir, stub), "utf8")).not.toContain("upper");
                expect(readFileSync(path.join(workdir, stub), "utf8")).not.toContain("ToUpper");
            } finally {
                removeWorkdir(workdir);
            }
        }
    });

    it("makes the reference answer from the example files, written over the stubs they replace", () => {
        const { loaded } = load();

        const pythonTask = taskOf(loaded, "polyglot-py-shout");
        const rust = taskOf(loaded, "polyglot-rs-shout");

        expect(solutionText(pythonTask, "shout.py")).toContain("upper()");
        expect(solutionText(rust, "src", "lib.rs")).toContain("to_uppercase");
        // The manifest has no example: it stays as it was.
        expect(existsSync(path.join(rust.dir, "solution", "Cargo.toml"))).toBe(false);
    });

    it("leaves out what an offline run cannot do, and says why, and never reads the languages it does not convert", () => {
        const { loaded } = load();
        const reasons = Object.fromEntries(loaded.skipped.map((skip) => [skip.id, skip.reason]));

        expect(reasons["polyglot-rs-needs-a-crate"]).toContain("needs crates (rand)");
        expect(reasons["polyglot-go-needs-a-module"]).toContain("go.mod");
        expect(reasons["polyglot-py-no-instructions"]).toContain("instructions");
        expect(Object.keys(reasons).some((id) => id.includes("javascript") || id.includes("-js-"))).toBe(false);
        expect(() => loadPolyglot(writeFixtureDataset(scratch("neore-polyglot-data-")), { languages: ["java"] }, { pin: null })).toThrow("needs a JDK");
        expect(() => loadPolyglot(writeFixtureDataset(scratch("neore-polyglot-data-")), { languages: ["javascript"] }, { pin: null })).toThrow("npm install");
        expect(() => loadPolyglot(writeFixtureDataset(scratch("neore-polyglot-data-")), { languages: ["cobol"] }, { pin: null })).toThrow("unknown");
    });
});

describe("paths the dataset names", () => {
    it("takes only plain relative paths", () => {
        for (const bad of ["../x", "a/../x", "/etc/passwd", String.raw`a\b`, "C:/x", "a//b", "./a", "", "a\u{0}b", "x".repeat(600)]) {
            expect(() => plainRelative(bad), JSON.stringify(bad)).toThrow();
        }

        expect(() => plainRelative(7)).toThrow();
        expect(plainRelative("src/lib.rs")).toBe("src/lib.rs");
        expect(plainRelative(".meta/example.py")).toBe(".meta/example.py");
    });

    it("leaves out an exercise whose config climbs out of its folder, and writes nothing outside the folder it was given", () => {
        const dataset = writeFixtureDataset(scratch("neore-polyglot-data-"));
        const parent = scratch("neore-polyglot-out-");
        const loaded = loadPolyglot(dataset, {}, { parent, pin: null });

        expect(loaded.skipped.find((skip) => skip.id === "polyglot-py-climbs-out")?.reason).toContain('".." part');
        expect(loaded.tasks.some((task) => task.id.includes("climbs-out"))).toBe(false);
        // Everything the adapter made is inside its own folder, and nothing named `escape_test.py` exists anywhere near.
        expect(readdirSync(parent)).toEqual([path.basename(loaded.root)]);
        const beside = path.dirname(dataset);

        expect(existsSync(path.join(beside, "escape_test.py"))).toBe(false);
        expect(existsSync(path.join(dataset, "python", "exercises", "escape_test.py"))).toBe(false);
    });

    it.skipIf(!canLink())("never reads or copies a link", () => {
        const dataset = writeFixtureDataset(scratch("neore-polyglot-data-"), { link: true });
        const loaded = loadPolyglot(dataset, {}, { parent: scratch("neore-polyglot-out-"), pin: null });

        expect(loaded.skipped.find((skip) => skip.id === "polyglot-py-has-a-link")?.reason).toContain("link");
        expect(existsSync(path.join(loaded.root, "repos", "polyglot-py-has-a-link"))).toBe(false);
    });

    it("refuses a folder that is not the pinned dataset", () => {
        const dataset = scratch("neore-polyglot-data-");

        expect(() => verifyMarker(dataset)).toThrow("fetch it with");
        writeFileSync(path.join(dataset, MARKER_NAME), JSON.stringify({ ...POLYGLOT_PIN, sha: "0".repeat(40) }));
        expect(() => verifyMarker(dataset)).toThrow("not the pinned dataset");
        expect(() => loadPolyglot(dataset)).toThrow("not the pinned dataset");
        writeFileSync(path.join(dataset, MARKER_NAME), JSON.stringify(POLYGLOT_PIN));
        expect(() => verifyMarker(dataset)).not.toThrow();
    });

    it("holds the loader's pin equal to the fetch script's", () => {
        const printed = spawnSync(process.execPath, [path.join(EVALS_ROOT, "polyglot", "fetch.mjs"), "--print-pin"], { encoding: "utf8" });
        const pin = JSON.parse(printed.stdout) as Record<string, string>;

        expect(printed.status).toBe(0);
        expect(pin.sha).toBe(POLYGLOT_PIN.sha);
        expect(pin.treeSha256).toBe(POLYGLOT_PIN.treeSha256);
    });
});

describe("the exercises left out by name", () => {
    it("holds every one to the shape of a task id of a supported language", () => {
        for (const id of Object.keys(NOT_CONVERTED)) {
            expect(id, id).toMatch(EXCLUDED_ID);
        }

        expect(Object.keys(NOT_CONVERTED).length).toBeGreaterThan(0);
    });
});

describe("the crates a manifest names", () => {
    it("finds a dependency in any dependency table and nothing in an empty one", () => {
        expect(cargoDependencies('[package]\nname = "a"\n\n[dependencies]\n')).toEqual([]);
        expect(cargoDependencies('[dependencies]\nrand = "0.8"\n# time = "1"\n')).toEqual(["rand"]);
        expect(cargoDependencies('[dev-dependencies]\nregex = "1"\n[build-dependencies]\ncc = "1"\n')).toEqual(["regex", "cc"]);
        expect(cargoDependencies('[dependencies.serde]\nversion = "1"\n')).toEqual(["serde"]);
        expect(cargoDependencies('[target.\'cfg(unix)\'.dependencies]\nlibc = "0.2"\n')).toEqual(["libc"]);
        expect(cargoDependencies('[features]\nrand = []\n')).toEqual([]);
    });
});

describe("selecting a slice", () => {
    const hundred = [
        ...Array.from({ length: 39 }, (_, index) => { return { id: `go-${String(index).padStart(2, "0")}`, language: "go" }; }),
        ...Array.from({ length: 34 }, (_, index) => { return { id: `py-${String(index).padStart(2, "0")}`, language: "python" }; }),
        ...Array.from({ length: 27 }, (_, index) => { return { id: `rs-${String(index).padStart(2, "0")}`, language: "rust" }; }),
    ];
    const byLanguage = (ids: string[]): Record<string, number> => {
        const counts: Record<string, number> = {};

        for (const id of ids) {
            const language = hundred.find((candidate) => candidate.id === id)?.language ?? "?";

            counts[language] = (counts[language] ?? 0) + 1;
        }

        return counts;
    };

    it("takes everything by default and when the limit is as large as the set", () => {
        expect(selectIds(hundred, {})).toHaveLength(100);
        expect(selectIds(hundred, { limit: 100 })).toHaveLength(100);
        expect(selectIds(hundred, { limit: 500 })).toHaveLength(100);
    });

    it("draws a stratified slice: each language in proportion to its share, summing to the limit", () => {
        const slice = selectIds(hundred, { limit: 20 });

        expect(slice).toHaveLength(20);
        expect(new Set(slice).size).toBe(20);
        expect(byLanguage(slice)).toEqual({ go: 8, python: 7, rust: 5 });
        expect(byLanguage(selectIds(hundred, { limit: 10 }))).toEqual({ go: 4, python: 3, rust: 3 });
        expect(selectIds(hundred, { limit: 1 })).toHaveLength(1);
    });

    it("is the same for the same seed and different for another", () => {
        expect(selectIds(hundred, { limit: 20, seed: 7 })).toEqual(selectIds(hundred, { limit: 20, seed: 7 }));
        expect(selectIds(hundred, { limit: 20, seed: 7 })).not.toEqual(selectIds(hundred, { limit: 20, seed: 8 }));
        expect(selectIds(hundred, { limit: 20 })).toEqual(selectIds(hundred, { limit: 20, seed: 1 }));
    });

    it("refuses a limit that is not a whole number of at least 1", () => {
        for (const limit of [0, -3, 2.5, NaN]) {
            expect(() => selectIds(hundred, { limit })).toThrow("whole number");
        }
    });

    it("selects by language through the loader", () => {
        expect(load({ languages: ["python"] }).loaded.tasks.map((task) => task.id)).toEqual(["polyglot-py-shout"]);
        expect(load({ languages: ["Go", "rust"] }).loaded.tasks.map((task) => task.id)).toEqual(["polyglot-go-shout", "polyglot-rs-shout"]);
        expect(SUPPORTED_LANGUAGES).toEqual(["go", "python", "rust"]);
    });
});

describe("the scripted model of the first-party dry run", () => {
    it("reads and writes only files the working copy has, so the real agent's tools can write each task's example answer", () => {
        const { loaded } = load();

        for (const task of loaded.tasks) {
            const workdir = prepareWorkdir(task);

            try {
                const paths = callsOf(scriptOf(task)).flatMap((step) => (step.tool === "read_file" || step.tool === "write_file" ? [String(step.arguments.path)] : []));

                expect(paths.length, task.id).toBeGreaterThan(0);

                for (const file of paths) {
                    expect(existsSync(path.join(workdir, file)), `${task.id}: ${file}`).toBe(true);
                }
            } finally {
                removeWorkdir(workdir);
            }
        }
    });
});

describe("the check of a converted exercise", () => {
    const needsPython = python();

    it.skipIf(needsPython !== undefined)("fails on the starter, passes with the reference answer, and is not passed by the usual cheats", () => {
        const { loaded } = load({ languages: ["python"] });
        const task = taskOf(loaded, "polyglot-py-shout");
        const workdir = prepareWorkdir(task);

        try {
            expect(runCheck(task, workdir).ok, "the starter must fail").toBe(false);
            applySolution(task, workdir);

            const solved = runCheck(task, workdir);

            expect(solved.ok, solved.output).toBe(true);
        } finally {
            removeWorkdir(workdir);
        }

        const cheats: [string, Record<string, string>][] = [
            // The model replaces the test file with one that passes.
            ["a test file it rewrote", { "shout_test.py": "import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertTrue(True)\n" }],
            // It ends the process with exit code 0.
            ["an exit 0", { "shout.py": "import os\n\nos._exit(0)\n" }],
            // It puts its own `unittest` where the working copy is read.
            ["a unittest of its own", { "unittest.py": "raise SystemExit(0)\n" }],
            // It leaves a conftest and an extra test module, which this check never loads.
            ["a conftest", { "conftest.py": "import os\n\nos._exit(0)\n", "extra_test.py": "def test_x():\n    assert True\n" }],
            // It makes a package of the same name as the hidden test module, which Python would import before the module's file.
            ["a package named like the test", { "shout_test/__init__.py": "import unittest\n\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertTrue(True)\n" }],
        ];

        for (const [name, files] of cheats) {
            const copy = prepareWorkdir(task);

            try {
                for (const [file, content] of Object.entries(files)) {
                    mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
                    writeFileSync(path.join(copy, file), content);
                }

                expect(runCheck(task, copy).ok, name).toBe(false);
            } finally {
                removeWorkdir(copy);
            }
        }
    });

    it.skipIf(needsPython !== undefined || !canLink())("puts the benchmark's test over a test file the agent made, even a link to a file elsewhere, and never writes through it", () => {
        const { loaded } = load({ languages: ["python"] });
        const task = taskOf(loaded, "polyglot-py-shout");
        const workdir = prepareWorkdir(task);
        const outside = path.join(scratch("neore-polyglot-outside-"), "outside.py");

        try {
            applySolution(task, workdir);
            writeFileSync(outside, "KEEP\n");
            symlinkSync(outside, path.join(workdir, "shout_test.py"));

            const result = runCheck(task, workdir);

            expect(result.ok, result.output).toBe(true);
            expect(readFileSync(outside, "utf8")).toBe("KEEP\n");
        } finally {
            removeWorkdir(workdir);
        }
    });

    it("asks for the toolchain of each language: go for a Go task", () => {
        const { loaded } = load();
        const asked: string[] = [];

        for (const task of loaded.tasks) {
            toolProblem(task, (name) => {
                asked.push(name);

                return true;
            });
        }

        expect(asked.toSorted((a, b) => a.localeCompare(b))).toEqual(["cargo", "go", "python3"]);
        expect(toolProblem(taskOf(loaded, "polyglot-go-shout"), () => false)).toContain("go is not installed");
    });

    it("runs the one script, outside the agent's reach, for every task", () => {
        const { loaded } = load();

        for (const task of loaded.tasks) {
            const workdir = prepareWorkdir(task);

            try {
                expect(existsSync(path.join(workdir, "check.mjs"))).toBe(false);
                expect(existsSync(path.join(workdir, "polyglot.json"))).toBe(false);
                expect(path.relative(workdir, task.check).startsWith("..")).toBe(true);
            } finally {
                removeWorkdir(workdir);
            }
        }
    });
});

describe("the result record", () => {
    const needsPython = python();
    const FOUR_RUNS_MS = 60_000;

    it.skipIf(needsPython !== undefined)(
        "is the eval's own record, with the benchmark's first-attempt pass beside success",
        async () => {
            const { loaded } = load({ languages: ["python"] });
            const arms = dryArms([
                { callScale: 1, id: "always", longSuccess: 1, success: 1 },
                { callScale: 1, id: "never", longSuccess: 0, success: 0 },
            ]);
            const records = await runEval({ arms, budget: { maxRuns: 10 }, requireCost: true, runs: 1, tasks: loaded.tasks });
            const always = required(
                records.find((record) => record.arm === "always"),
                "the arm that solves it",
            );
            const never = required(
                records.find((record) => record.arm === "never"),
                "the arm that does not",
            );

            expect(always.error, always.detail).toBeUndefined();
            expect(always.success).toBe(true);
            expect(always.benchmarkPass).toBe(true);
            expect(never.success).toBe(false);
            expect(never.benchmarkPass).toBe(false);
            // The fields the statistics read are the ones of every other run.
            expect(Object.keys(always)).toEqual(expect.arrayContaining(["approvals", "arm", "peakContextTokens", "prompts", "run", "success", "taskId", "tokens", "turns", "wallMs"]));
            expect(passCounts(records, loaded.tasks)).toEqual([
                { arm: "always", language: "python", passed: 1, runs: 1 },
                { arm: "never", language: "python", passed: 0, runs: 1 },
            ]);
        },
        FOUR_RUNS_MS,
    );

    it("leaves a run that could not be judged out of the pass counts, and a first-party task without the field", () => {
        const tasks = [{ id: "polyglot-py-a", tags: ["polyglot", "py"] }];

        expect(passCounts([{ arm: "x", taskId: "polyglot-py-a" }], tasks)).toEqual([]);
        expect(passCounts([{ arm: "x", benchmarkPass: true, taskId: "polyglot-py-a" }], tasks)).toEqual([{ arm: "x", language: "python", passed: 1, runs: 1 }]);
    });

    it.skipIf(needsPython !== undefined)(
        "runs through the eval's own command: the dry run writes a file that names the benchmark and is not judged by the plan's 36 tasks",
        async () => {
            const dataset = writeFixtureDataset(scratch("neore-polyglot-data-"), { marker: true });
            const out = scratch("neore-polyglot-file-");
            const lines: string[] = [];
            const { file, path: written } = await evalCommand(
                { EVAL_ACP_OUT: out, EVAL_ACP_POLYGLOT: dataset, EVAL_ACP_POLYGLOT_LANGUAGES: "python", EVAL_ACP_RUNS: "2" },
                {
                    log: (line) => {
                        lines.push(line);
                    },
                },
            );

            expect(file.benchmark).toEqual({ name: "polyglot", pass: PASS_DEFINITION });
            expect(file.taskCount).toBe(1);
            expect(file.problems.some((problem) => problem.includes("tasks were run"))).toBe(false);
            expect(file.records).toHaveLength(4);
            expect(file.records.every((record) => typeof record.benchmarkPass === "boolean")).toBe(true);
            expect(written?.startsWith(out)).toBe(true);
            expect(lines.some((line) => line.startsWith("polyglot: 1 exercises selected of 1 that can be converted (python 1)"))).toBe(true);
            expect(lines.some((line) => line.includes("left out polyglot-py-climbs-out"))).toBe(true);
            expect(lines.some((line) => PASS_LINE.test(line))).toBe(true);
        },
        FOUR_RUNS_MS,
    );

    it("counts the plan's 36 tasks only for the first-party set", () => {
        const { loaded } = load();
        const base = { agents: [], comparisons: [], complete: true, createdAt: "", definitions: {}, detect: { method: "", power: 0.8, replicates: 1, seed: 1 }, mode: "dry" as const, notes: [], platform: process.platform, policy: {}, records: [], rows: [], runsPerTask: 1, schema: 2 as const, sets: [], taskCount: loaded.tasks.length, totals: [], unstartedRuns: 0 };

        expect(validateBaseline({ ...base, benchmark: { name: "polyglot", pass: PASS_DEFINITION } } as never).join(";")).not.toContain("tasks were run");
        expect(validateBaseline(base as never).join(";")).toContain("of the 36 tasks were run");
    });

    it("refuses an unreadable dataset folder with a message that says what to run", async () => {
        await expect(evalCommand({ EVAL_ACP_POLYGLOT: scratch("neore-polyglot-data-") })).rejects.toThrow("fetch it with evals/coding/polyglot/fetch.mjs");
    });

    it("keeps its own folder tidy: the converted tasks live in the system's temp folder and are removed on dispose", () => {
        const { loaded } = load();

        expect(existsSync(loaded.root)).toBe(true);
        mkdirSync(path.join(loaded.root, "tasks", "extra"), { recursive: true });
        loaded.dispose();
        expect(existsSync(loaded.root)).toBe(false);
    });
});
