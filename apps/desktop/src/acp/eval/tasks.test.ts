import { existsSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { loadTasks, REQUIRED, SET_NAMES, tasksOfSet, validateTasks } from "./tasks";
import { expectCheckDecides, expectExitZeroCheatFails, required } from "./test-support";
import { prepareWorkdir, removeWorkdir, toolProblems } from "./workspace";

const tasks = loadTasks();
const NAMES_A_TOOL = /^(python3|cargo) is not installed or does not run \(needed by \d+ of the selected tasks, such as /u;
// The long-running tasks run their slow process inside the check (about 20 seconds): they are verified by the verify command.
const nodeTasks = tasks.filter((candidate) => candidate.check.endsWith(".mjs") && !candidate.tags.includes("long-running"));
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
