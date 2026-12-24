import type { PullRequestFile, ReviewThread } from "@neore/backend/source-control/types";
import { describe, expect, it } from "vitest";

import { fileDiff } from "./review-rules";

const file: PullRequestFile = {
    additions: 1,
    deletions: 1,
    patch: "@@ -1,2 +1,2 @@\n keep\n-old\n+new",
    patchState: "full",
    path: "a.ts",
    previousPath: null,
    status: "modified",
};

const thread = (overrides: Partial<ReviewThread> = {}): ReviewThread => {
    return { canResolve: true, canUnresolve: false, comments: [], id: "t1", isOutdated: false, isResolved: false, line: 1, path: "a.ts", side: "new", startLine: null, ...overrides };
};

const idsOf = (cards: ReadonlyArray<{ id: string }>) => cards.map(({ id }) => id);

describe("a file's diff with its conversations", () => {
    it("puts a conversation under its line, and another file's nowhere", () => {
        const { apart, rows } = fileDiff(file, [thread(), thread({ id: "t2", path: "b.ts" })]);

        expect(rows.map((row) => [row.key, idsOf(row.threads)])).toStrictEqual([
            [undefined, []],
            ["new:1", ["t1"]],
            ["old:2", []],
            ["new:2", []],
        ]);
        expect(apart.threads).toStrictEqual([]);
    });

    it("loses no conversation that has no line here: outdated, cut off, or on a file with no diff", () => {
        const cut = fileDiff(file, [thread({ line: null }), thread({ id: "t2", line: 99 })]);
        const binary = fileDiff({ ...file, patch: null }, [thread()]);

        expect(idsOf(cut.apart.threads)).toStrictEqual(["t1", "t2"]);
        expect(idsOf(binary.apart.threads)).toStrictEqual(["t1"]);
    });
});
