/**
 * `pnpm --filter @neore/desktop eval:acp:verify`: the checks of every task, with the toolchains they need. Each check must fail on
 * the untouched copy and pass with the reference answer, and must not be passed by code that ends its own process with exit code 0.
 * The Python and cargo checks are cold builds, so they are here and not in the ordinary test run (`tasks.test.ts` runs the Node
 * ones); CI and reviewers run this. A task whose toolchain is missing is skipped, and its name says which, unless
 * `NEORE_REQUIRE_EVAL_TOOLS=1` is set (the CI job sets it): then a toolchain that does not run fails the file, so a job cannot go green
 * without running the checks it names.
 *
 * It runs under Vitest with no time limit (`vitest.eval.config.ts`): cargo's first build and the slow-process tasks take a while.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { loadPolyglot } from "./polyglot";
import { writeFixtureDataset } from "./polyglot-fixture";
import { loadTasks } from "./tasks";
import { expectCheckDecides, expectEarlyExitOnSolutionFails, expectExitZeroCheatFails, required } from "./test-support";
import { toolProblem, toolProblems } from "./workspace";

const tasks = loadTasks(undefined, { tracks: true });

describe("the toolchains", () => {
    it.runIf(process.env.NEORE_REQUIRE_EVAL_TOOLS === "1")("every toolchain the checks need runs here, so no task is skipped", () => {
        expect(toolProblems(tasks)).toEqual([]);
    });
});

describe.concurrent("every check decides", () => {
    for (const task of tasks) {
        const problem = toolProblem(task);

        it.skipIf(problem !== undefined)(
            `${task.id}: fails on the pristine copy and passes with the reference answer${problem === undefined ? "" : ` (skipped: ${problem})`}`,
            () => {
                expectCheckDecides(task);
            },
        );
    }
});

describe.concurrent("a check is not passed by code that exits 0", () => {
    const cheats: [string, Record<string, string>, boolean][] = [
        ["ts-02-update", { "src/store.ts": "process.exit(0);\n" }, true],
        ["py-03-low-items", { "inventory/stock.py": "import os\n\nos._exit(0)\n" }, true],
        ["rs-06-palindrome", { "src/words.rs": "pub fn is_palindrome(_text: &str) -> bool {\n    std::process::exit(0)\n}\n" }, false],
    ];

    for (const [id, files, exitsZero] of cheats) {
        const task = required(
            tasks.find((candidate) => candidate.id === id),
            id,
        );
        const problem = toolProblem(task);

        it.skipIf(problem !== undefined)(`${id}${problem === undefined ? "" : ` (skipped: ${problem})`}`, () => {
            expectExitZeroCheatFails(task, files, exitsZero);
        });
    }
});

// The first-party tasks of the harder tracks (plan 050): each language's check is also run on its correct answer with a file turned into code that ends the process
// with exit code 0 before the tests print anything. The check reads the test run's own output, so none of these may pass.
describe.concurrent("a real-task check is not passed by code that ends the process early", () => {
    const prefix = (relative: string, head: string) => (workdir: string) => {
        const file = path.join(workdir, relative);

        writeFileSync(file, `${head}${readFileSync(file, "utf8")}`);
    };
    const cheats: [string, (workdir: string) => void][] = [
        ["c-go-02-size-suffix-case", (workdir) => writeFileSync(path.join(workdir, "internal", "config", "z.go"), 'package config\n\nimport "os"\n\nfunc init() { os.Exit(0) }\n')],
        [
            "c-rs-02-month-clamp",
            (workdir) => {
                const file = path.join(workdir, "src", "dates.rs");

                writeFileSync(file, readFileSync(file, "utf8").replace("pub fn plus_months(&self, months: i32) -> Date {", "pub fn plus_months(&self, months: i32) -> Date {\n        std::process::exit(0);"));
            },
        ],
        ["c-py-02-fallback-colon", prefix(path.join("ingest", "config.py"), "import os\n\nos._exit(0)\n")],
        ["c-ts-02-escaped-quote", prefix(path.join("src", "parser.ts"), "(globalThis as { process?: { exit(code: number): void } }).process?.exit(0);\n")],
    ];

    for (const [id, edit] of cheats) {
        const task = required(
            tasks.find((candidate) => candidate.id === id),
            id,
        );
        const problem = toolProblem(task);

        it.skipIf(problem !== undefined)(`${id}${problem === undefined ? "" : ` (skipped: ${problem})`}`, () => {
            expectEarlyExitOnSolutionFails(task, edit);
        });
    }
});

// The polyglot adapter (`polyglot.ts`): its fixture exercises, one per language, are checked here with their toolchains (go and cargo build cold). With
// `EVAL_ACP_POLYGLOT` naming a fetched copy of the dataset, every exercise the adapter converts (narrowed by `EVAL_ACP_POLYGLOT_LANGUAGES` and `_LIMIT`) is
// checked the same way: it must fail on the starter and pass with the example answer, which is how an exercise that cannot be run offline shows up.
const polyglotFolder = mkdtempSync(path.join(tmpdir(), "neore-polyglot-verify-"));
const polyglotFixture = loadPolyglot(writeFixtureDataset(path.join(polyglotFolder, "fixture")), {}, { parent: polyglotFolder, pin: null });
const polyglotDataset = process.env.EVAL_ACP_POLYGLOT;
const polyglotReal =
    polyglotDataset === undefined || polyglotDataset === ""
        ? undefined
        : loadPolyglot(polyglotDataset, {
              ...(process.env.EVAL_ACP_POLYGLOT_LANGUAGES !== undefined && { languages: process.env.EVAL_ACP_POLYGLOT_LANGUAGES.split(",") }),
              ...(process.env.EVAL_ACP_POLYGLOT_LIMIT !== undefined && { limit: Number(process.env.EVAL_ACP_POLYGLOT_LIMIT) }),
          });

afterAll(() => {
    polyglotFixture.dispose();
    polyglotReal?.dispose();
    rmSync(polyglotFolder, { force: true, recursive: true });
});

describe.concurrent("every polyglot fixture exercise decides", () => {
    for (const task of polyglotFixture.tasks) {
        const problem = toolProblem(task);

        it.skipIf(problem !== undefined)(`${task.id}: fails on the starter and passes with the example answer${problem === undefined ? "" : ` (skipped: ${problem})`}`, () => {
            expectCheckDecides(task);
        });
    }
});

describe.concurrent("a polyglot check is not passed by code that ends the process early", () => {
    const cheats: [string, Record<string, string>][] = [
        ["polyglot-py-shout", { "shout.py": "import os\n\nos._exit(0)\n" }],
        ["polyglot-go-shout", { "shout.go": 'package shout\n\nimport "os"\n\nfunc init() {\n\tos.Exit(0)\n}\n\nfunc Shout(text string) string {\n\treturn ""\n}\n', "z_test.go": "package shout\n" }],
        ["polyglot-rs-shout", { "src/lib.rs": "pub fn shout(_text: &str) -> String {\n    std::process::exit(0)\n}\n", "tests/shout.rs": "#[test]\nfn passes() {}\n" }],
    ];

    for (const [id, files] of cheats) {
        const task = required(
            polyglotFixture.tasks.find((candidate) => candidate.id === id),
            id,
        );
        const problem = toolProblem(task);

        it.skipIf(problem !== undefined)(`${id}${problem === undefined ? "" : ` (skipped: ${problem})`}`, () => {
            expectExitZeroCheatFails(task, files, false);
        });
    }
});

if (polyglotReal !== undefined) {
    describe.concurrent("every exercise of the fetched polyglot dataset decides", () => {
        for (const task of polyglotReal.tasks) {
            const problem = toolProblem(task);

            it.skipIf(problem !== undefined)(`${task.id}${problem === undefined ? "" : ` (skipped: ${problem})`}`, () => {
                expectCheckDecides(task);
            });
        }
    });
}
