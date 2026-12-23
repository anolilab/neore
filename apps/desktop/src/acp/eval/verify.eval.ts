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
import { describe, expect, it } from "vitest";

import { loadTasks } from "./tasks";
import { expectCheckDecides, expectExitZeroCheatFails, required } from "./test-support";
import { toolProblem, toolProblems } from "./workspace";

const tasks = loadTasks();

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
