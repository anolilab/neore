import { describe, expect, it } from "vitest";

import type { StepStop } from "./guide-steps";
import { hunkOfLine, planSteps } from "./guide-steps";

/** Three hunks: new lines 1-3, 20-22 and 40-42. Header positions in the patch are 0, 5 and 10. */
const PATCH = ["@@ -1,2 +1,3 @@", " a", "-b", "+b2", "+c", "@@ -20,2 +21,3 @@", " d", "-e", "+e2", "+f", "@@ -40,2 +42,3 @@", " g", "-h", "+h2", "+i"].join(
    "\n",
);

const stop = (id: string, kind: StepStop["kind"], files: StepStop["files"]): StepStop => {
    return { files, id, kind, title: id };
};
const FILES = [{ patch: PATCH, path: "a.ts" }];

const shownBy = (stops: StepStop[], files = FILES) => planSteps(stops, files, "Not placed").map((step) => step.files.map((file) => [...file.hunks]));

describe("planSteps", () => {
    const cases: [string, StepStop[], number[][][]][] = [
        ["a range gives a step the hunks it touches", [stop("1", "core", [{ path: "a.ts", ranges: [{ end: 2, side: "new", start: 1 }] }])], [[[0]]]],
        [
            "a hunk goes to the first step that touches it",
            [
                stop("1", "core", [{ path: "a.ts", ranges: [{ end: 22, side: "new", start: 1 }] }]),
                stop("2", "dependent", [{ path: "a.ts", ranges: [{ end: 22, side: "new", start: 20 }] }]),
            ],
            [[[0, 5]], [[]]],
        ],
        [
            "a file without ranges takes what no earlier step has",
            [stop("1", "core", [{ path: "a.ts", ranges: [{ end: 3, side: "new", start: 1 }] }]), stop("2", "dependent", [{ path: "a.ts", ranges: [] }])],
            [[[0]], [[5, 10]]],
        ],
        ["an old-side range is read against the old lines", [stop("1", "core", [{ path: "a.ts", ranges: [{ end: 41, side: "old", start: 40 }] }])], [[[10]]]],
        ["a hunk no step names is left out of every set", [stop("1", "core", [{ path: "a.ts", ranges: [{ end: 1, side: "new", start: 1 }] }])], [[[0]]]],
    ];

    it.each(cases)("%s", (_name, stops, expected) => {
        expect(shownBy(stops).map((step) => step.map((file) => file.toSorted((a, b) => a - b)))).toEqual(expected);
    });

    it("says which step shows lines a later step names again", () => {
        const [, second] = planSteps(
            [
                stop("1", "core", [{ path: "a.ts", ranges: [{ end: 3, side: "new", start: 1 }] }]),
                stop("2", "dependent", [{ path: "a.ts", ranges: [{ end: 2, side: "new", start: 2 }] }]),
            ],
            FILES,
            "Not placed",
        );

        expect(second?.files[0]).toMatchObject({ isFirst: false, shownIn: [{ step: 1 }] });
        expect(second?.files[0]?.hunks.size).toBe(0);
    });

    it("says which step shows each claimed hunk", () => {
        const [first, second] = planSteps(
            [
                stop("1", "core", [{ path: "a.ts", ranges: [{ end: 3, side: "new", start: 1 }] }]),
                stop("2", "dependent", [{ path: "a.ts", ranges: [{ end: 22, side: "new", start: 20 }] }]),
            ],
            FILES,
            "Not placed",
        );

        expect([...(first?.files[0]?.claimedBy ?? [])]).toEqual([
            [0, 0],
            [5, 1],
        ]);
        expect(second?.files[0]?.claimedBy).toEqual(first?.files[0]?.claimedBy);
    });

    it("keeps the unclaimed hunks folded in the first step that names the file", () => {
        const steps = planSteps(
            [
                stop("1", "core", [{ path: "a.ts", ranges: [{ end: 1, side: "new", start: 1 }] }]),
                stop("2", "dependent", [{ path: "a.ts", ranges: [{ end: 1, side: "new", start: 1 }] }]),
            ],
            FILES,
            "Not placed",
        );

        expect(steps.map((step) => step.files[0]?.isFirst)).toEqual([true, false]);
    });

    it("puts mechanical and unplaced files in list steps, and a changed file no step names in a last one", () => {
        const steps = planSteps(
            [stop("1", "core", [{ path: "a.ts", ranges: [] }]), stop("2", "mechanical", [{ path: "lock.yaml", ranges: [] }])],
            [...FILES, { patch: "@@ -1 +1 @@\n-x\n+y", path: "lock.yaml" }, { patch: "@@ -1 +1 @@\n-x\n+y", path: "c.ts" }],
            "Not placed",
        );

        expect(steps.map(({ isList, kind }) => [isList, kind])).toEqual([
            [false, "core"],
            [true, "mechanical"],
            [true, "uncovered"],
        ]);
        expect(steps[1]?.files[0]).toMatchObject({ path: "lock.yaml", shownIn: [] });
        expect(steps[2]?.files.map((file) => file.path)).toEqual(["c.ts"]);
    });

    it("points a list step at the step that already shows the file", () => {
        const [, list] = planSteps([stop("1", "core", [{ path: "a.ts", ranges: [] }]), stop("2", "mechanical", [{ path: "a.ts", ranges: [] }])], FILES, "");

        expect(list?.files[0]).toMatchObject({ shownIn: [{ step: 1 }] });
    });
});

describe("hunkOfLine", () => {
    it.each<[string, { line: number; side: "new" | "old" }, number | undefined]>([
        ["a line of the first hunk, new side", { line: 2, side: "new" }, 0],
        ["a line of the second hunk, new side", { line: 22, side: "new" }, 5],
        ["a line of the second hunk, old side", { line: 20, side: "old" }, 5],
        ["a line between the hunks", { line: 10, side: "new" }, undefined],
    ])("%s", (_name, item, expected) => {
        expect(hunkOfLine(PATCH, item)).toBe(expected);
    });

    it("finds nothing in a missing or empty patch", () => {
        expect(hunkOfLine(null, { line: 1, side: "new" })).toBeUndefined();
        expect(hunkOfLine("", { line: 1, side: "new" })).toBeUndefined();
    });
});
