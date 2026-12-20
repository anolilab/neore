/**
 * `pnpm --filter @neore/desktop eval:acp:verify`: the checks of every task, with the toolchains they need. Each check must fail on
 * the untouched copy and pass with the reference answer, and must not be passed by code that ends its own process with exit code 0.
 * The Python and cargo checks are cold builds, so they are here and not in the ordinary test run (`tasks.test.ts` runs the Node
 * ones); CI and reviewers run this. A task whose toolchain is missing is skipped, and its name says which.
 *
 * It runs under Vitest with no time limit (`vitest.eval.config.ts`): cargo's first build and the slow-process tasks take a while.
 */
import { describe, it } from "vitest";

import { loadTasks } from "./tasks";
import { expectCheckDecides, expectExitZeroCheatFails, required } from "./test-support";
import { toolProblem } from "./workspace";

const tasks = loadTasks();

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
