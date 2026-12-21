import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { loadTasks, REQUIRED, SET_NAMES, tasksOfSet, validateTasks } from "./tasks";
import { expectCheckDecides, expectExitZeroCheatFails, required } from "./test-support";
import { checkCommand, copyTree, prepareWorkdir, removeWorkdir, toolProblems } from "./workspace";

const tasks = loadTasks();
const PYTHON_COMMAND = /^python3?$/u;
const NAMES_A_TOOL = /^(python3?|cargo) is not installed or does not run \(needed by \d+ of the selected tasks, such as /u;
// The long-running tasks run their slow process inside the check (about 20 seconds): they are verified by the verify command.
// The Rust checks are Node scripts too, but each is a cold cargo build: they run in the verify command as well.
const nodeTasks = tasks.filter((candidate) => candidate.check.endsWith(".mjs") && !candidate.tags.includes("long-running") && !candidate.tags.includes("rs"));
const slices = SET_NAMES.filter((name) => name !== "all");
const taskNamed = (id: string) =>
    required(
        tasks.find((candidate) => candidate.id === id),
        id,
    );

describe("the task set", () => {
    it("is as the plan's S0 requires", () => {
        expect(validateTasks(tasks)).toEqual([]);
        expect(tasks.length).toBeGreaterThanOrEqual(REQUIRED.total);
    });

    it("has twenty shared tasks on three repositories, and the tagged ones", () => {
        expect(tasksOfSet(tasks, "all")).toHaveLength(tasks.length);

        const shared = tasks.filter((task) => task.tags.includes("shared"));

        expect(shared).toHaveLength(20);
        expect(new Set(shared.map((task) => task.repoName))).toEqual(new Set(["py-inventory", "rs-textkit", "ts-tasks"]));

        for (const set of slices) {
            expect(tasksOfSet(tasks, set).length).toBeGreaterThanOrEqual(4);
        }
    });

    it("gives every long-session task three or more prompts for one session, and the loops an alternating fixture", () => {
        for (const task of tasksOfSet(tasks, "s3a")) {
            expect(task.prompts.length).toBeGreaterThanOrEqual(3);
            expect(task.minModelCalls).toBeGreaterThanOrEqual(60);
        }

        expect(tasksOfSet(tasks, "s6").some((task) => task.tags.includes("alternating"))).toBe(true);
    });

    it("starts every check with Node or Python, never a shell", () => {
        for (const task of tasks) {
            const { command } = checkCommand(task.check);

            expect(task.check.endsWith(".mjs") ? command === process.execPath : PYTHON_COMMAND.test(command), task.id).toBe(true);
        }

        expect(() => checkCommand("check.sh")).toThrow("no way to run");
    });

    it("tells what is missing", () => {
        expect(validateTasks(tasks.slice(0, 5)).join("\n")).toContain("at least 36 are required");
        expect(validateTasks(tasks.filter((task) => !task.tags.includes("alternating"))).join("\n")).toContain("alternating");
    });

    it("keeps the check and the reference answer out of the agent's working copy", () => {
        const workdir = prepareWorkdir(taskNamed("s4b-ts-slow-generate"));

        try {
            expect(existsSync(path.join(workdir, "scripts", "generate-index.mjs"))).toBe(true);
            expect(existsSync(path.join(workdir, "package.json"))).toBe(true);
            expect(existsSync(path.join(workdir, "solution"))).toBe(false);
            expect(existsSync(path.join(workdir, "task.json"))).toBe(false);
            expect(existsSync(path.join(workdir, "check.mjs"))).toBe(false);
        } finally {
            removeWorkdir(workdir);
        }
    });

    it("keeps a Rust task's hidden tests out of the agent's working copy too", () => {
        const workdir = prepareWorkdir(taskNamed("rs-01-count-words"));

        try {
            expect(existsSync(path.join(workdir, "hidden.rs"))).toBe(false);
            expect(existsSync(path.join(workdir, "tests", "hidden.rs"))).toBe(false);
            expect(existsSync(path.join(workdir, "src", "words.rs"))).toBe(true);
        } finally {
            removeWorkdir(workdir);
        }
    });

    it("gives every copied file the current time, so a build tool that compares times sees a solution copied over a built tree", () => {
        const from = mkdtempSync(path.join(tmpdir(), "neore-eval-copy-from-"));
        const to = mkdtempSync(path.join(tmpdir(), "neore-eval-copy-to-"));

        try {
            mkdirSync(path.join(from, "src"));
            mkdirSync(path.join(from, "target"));
            writeFileSync(path.join(from, "src", "words.rs"), "// solved\n");
            writeFileSync(path.join(from, "target", "left-out"), "");

            const longAgo = new Date("2001-01-01T00:00:00Z");

            utimesSync(path.join(from, "src", "words.rs"), longAgo, longAgo);

            const before = Date.now();

            copyTree(from, to);

            const copied = path.join(to, "src", "words.rs");

            expect(readFileSync(copied, "utf8")).toBe("// solved\n");
            expect(statSync(copied).mtimeMs).toBeGreaterThanOrEqual(before - 1000);
            expect(existsSync(path.join(to, "target"))).toBe(false);
        } finally {
            rmSync(from, { force: true, recursive: true });
            rmSync(to, { force: true, recursive: true });
        }
    });

    it("names the tools the selected tasks need and this machine lacks, one line per tool", () => {
        const lines = toolProblems(tasks);

        // On a machine with python3 and cargo this is empty; either way every line names a tool and a count.
        for (const line of lines) {
            expect(line).toMatch(NAMES_A_TOOL);
        }

        expect(toolProblems(tasks.filter((task) => task.tags.includes("ts")))).toEqual([]);
    });
});

// The checks that need only Node and are quick run here, so a change to a fixture or a check is caught by the ordinary test run. The
// checks that need Python or cargo (a cold build each) and those that wait on a slow process run in `pnpm --filter @neore/desktop eval:acp:verify` (verify.eval.ts), which CI and
// reviewers run.
describe("every Node check decides", () => {
    for (const task of nodeTasks) {
        it(`${task.id}: fails on the pristine copy and passes with the reference answer`, () => {
            expect(() => {
                expectCheckDecides(task);
            }).not.toThrow();
        });
    }
});

describe("a check is not passed by code that exits 0", () => {
    it("fails a TypeScript task whose code ends the process", () => {
        const cheat = { "src/store.ts": "process.exit(0);\n" };

        expect(() => {
            expectExitZeroCheatFails(taskNamed("ts-02-update"), cheat);
            expectExitZeroCheatFails(taskNamed("s3a-ts-priority"), cheat);
        }).not.toThrow();
    });
});
