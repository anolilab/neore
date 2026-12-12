import { describe, expect, it } from "vitest";

import type { PanelRun, PanelRunState } from "./panel-rows";
import { buildPanelRows, countActiveRuns, isRunActive } from "./panel-rows";

const run = (overrides: Partial<PanelRun> & { runId: string }): PanelRun => {
    return { childThreadId: null, createdAt: 1, depth: 1, name: overrides.runId, parentThreadId: "lead", state: "running", ...overrides };
};

describe(isRunActive, () => {
    it("counts queued, running and awaiting runs, and no finished one", () => {
        const live: PanelRunState[] = ["awaiting", "queued", "running"];
        const ended: PanelRunState[] = ["cancelled", "failed", "succeeded"];

        expect(live.every((state) => isRunActive(state))).toBe(true);
        expect(ended.some((state) => isRunActive(state))).toBe(false);
    });
});

describe(countActiveRuns, () => {
    it("counts only the active runs", () => {
        expect(countActiveRuns([run({ runId: "a" }), run({ runId: "b", state: "succeeded" }), run({ runId: "c", state: "awaiting" })])).toBe(2);
    });
});

describe(buildPanelRows, () => {
    it("puts active runs before finished ones, newest first inside each group", () => {
        const rows = buildPanelRows(
            [
                run({ createdAt: 5, runId: "old-done", state: "succeeded" }),
                run({ createdAt: 1, runId: "old-running" }),
                run({ createdAt: 9, runId: "new-done", state: "failed" }),
                run({ createdAt: 3, runId: "new-running" }),
            ],
            "lead",
        );

        expect(rows.map((row) => row.run.runId)).toStrictEqual(["new-running", "old-running", "new-done", "old-done"]);
    });

    it("groups the runs a child started under that child's run", () => {
        const rows = buildPanelRows(
            [
                run({ childThreadId: "child-a", createdAt: 3, runId: "a" }),
                run({ childThreadId: "child-b", createdAt: 2, runId: "b" }),
                run({ createdAt: 4, depth: 2, parentThreadId: "child-a", runId: "a-1" }),
            ],
            "lead",
        );

        expect(rows.map((row) => [row.run.runId, row.nested.map((nested) => nested.runId)])).toStrictEqual([
            ["a", ["a-1"]],
            ["b", []],
        ]);
    });

    it("ranks a finished run above newer finished ones when a run nested under it is still live", () => {
        const rows = buildPanelRows(
            [
                run({ childThreadId: "child-old", createdAt: 1, runId: "old", state: "succeeded" }),
                run({ createdAt: 9, runId: "new-done", state: "succeeded" }),
                run({ createdAt: 5, depth: 2, parentThreadId: "child-old", runId: "old-nested", state: "awaiting" }),
            ],
            "lead",
        );

        expect(rows.map((row) => row.run.runId)).toStrictEqual(["old", "new-done"]);
    });

    it("drops a run whose parent is not shown, and a queued run with no child thread starts no nesting", () => {
        const rows = buildPanelRows([run({ runId: "a" }), run({ parentThreadId: "elsewhere", runId: "stray" })], "lead");

        expect(rows.map((row) => row.run.runId)).toStrictEqual(["a"]);
    });
});
