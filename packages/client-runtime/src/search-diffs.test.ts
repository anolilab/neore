import { describe, expect, it } from "vitest";

import { findFiles, MAX_SEARCH_MATCHES, searchDiffs } from "./search-diffs";

const PATCH = [
    "@@ -1,3 +1,3 @@ function total()",
    " const Total = 0;",
    "-return total;",
    "+return total + total;",
    String.raw`\ No newline at end of file`,
].join("\n");
const places = (query: string, matchCase = false, files = [{ key: "a", patch: PATCH as string | null }]) =>
    searchDiffs(files, query, matchCase).matches.map(({ at, end, line, side, start }) => [at, side, line, start, end]);

describe("searchDiffs", () => {
    it("finds each place in the lines of a patch, on the line's own side, and not in its header or notes", () => {
        expect(places("total")).toEqual([
            [1, "new", 1, 6, 11],
            [2, "old", 2, 7, 12],
            [3, "new", 2, 7, 12],
            [3, "new", 2, 15, 20],
        ]);
        expect(places("newline")).toEqual([]);
        expect(places("function")).toEqual([]);
    });

    it("tells upper from lower case when asked to", () => {
        expect(places("Total", true)).toEqual([[1, "new", 1, 6, 11]]);
    });

    it.each([
        ["a sign of a line", "-return"],
        ["nothing", ""],
        ["blanks alone", " ".repeat(3)],
    ])("finds nothing for %s", (_name, query) => {
        expect(places(query)).toEqual([]);
    });

    it("takes the text as it is, not as a pattern", () => {
        const files = [{ key: "a", patch: "@@ -1 +1 @@\n+a.b(c) [d] \\w $1" }];

        expect(places("a.b(c)", false, files)).toHaveLength(1);
        expect(places("a.b.c", false, files)).toEqual([]);
        expect(places(String.raw`\w $`, false, files)).toHaveLength(1);
    });

    it("gives the right place after a letter that is longer in lower case", () => {
        expect(places("find", false, [{ key: "a", patch: "@@ -1 +1 @@\n+\u{130}\u{130} FIND" }])).toEqual([[1, "new", 1, 3, 7]]);
    });

    it("finds lines shown around a change where they stand, and counts the files with a match", () => {
        const files = [
            { key: "a", patch: PATCH, shownLines: [{ new: 9, old: 9, text: "last total" }] },
            {
                key: "b",
                patch: "@@ -5,1 +5,2 @@\n five\n+total",
                shownLines: [
                    { new: 4, old: 4, text: "total four" },
                    { new: 7, old: 6, text: "total seven" },
                ],
            },
            { key: "c", patch: "@@ -1 +1 @@\n+other" },
            { key: "d", patch: null },
        ];
        const { files: count, matches } = searchDiffs(files, "total", false);

        expect(count).toBe(2);
        expect(matches.map(({ at, key, line }) => [key, at, line]).slice(-4)).toEqual([
            ["a", null, 9],
            ["b", null, 4],
            ["b", 2, 6],
            ["b", null, 7],
        ]);
    });

    it("stops at its limit and says so", () => {
        const many = searchDiffs([{ key: "a", patch: `@@ -1 +1 @@\n+${"x".repeat(MAX_SEARCH_MATCHES + 1)}` }], "x", false);

        expect([many.matches.length, many.isCut, many.files]).toEqual([MAX_SEARCH_MATCHES, true, 1]);
        expect(searchDiffs([{ key: "a", patch: `@@ -1 +1 @@\n+${"x".repeat(MAX_SEARCH_MATCHES)}` }], "x", false).isCut).toBe(false);
    });

    it("searches 300 files with 5,000 lines within a frame or two", () => {
        const files = Array.from({ length: 300 }, (_, file) => {
            return {
                key: String(file),
                patch: ["@@ -1,0 +1,17 @@", ...Array.from({ length: 17 }, (__, line) => `+const value${String(line)} = compute(${String(file)});`)].join("\n"),
            };
        });
        const start = performance.now();

        expect(searchDiffs(files, "value3", false).files).toBe(300);
        expect(performance.now() - start).toBeLessThan(250);
    });
});

describe("findFiles", () => {
    const FILES = ["src/lib/thread-titles.ts", "src/lib/titles/index.ts", "docs/Titles.md", "src/app.ts"].map((path) => {
        return { path };
    });
    const found = (query: string) => findFiles(FILES, query).map(({ path }) => path);

    it("finds by part of the path in any case, those that match by name first", () => {
        expect(found("TITLES")).toEqual(["src/lib/thread-titles.ts", "docs/Titles.md", "src/lib/titles/index.ts"]);
        expect(found("lib index")).toEqual(["src/lib/titles/index.ts"]);
        expect(found("nothing")).toEqual([]);
    });

    it("lists every file in its order while nothing is typed", () => {
        expect(found(" ")).toEqual(FILES.map(({ path }) => path));
    });
});
