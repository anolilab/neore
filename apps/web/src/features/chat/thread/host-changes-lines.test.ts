import { describe, expect, it } from "vitest";

import { classifyPatch, splitPatchFiles } from "./host-changes-lines";

describe("classifyPatch", () => {
    it("tells file headers from lines by where they sit: a removed `-- comment` is a removal inside a hunk", () => {
        const patch = ["--- a/q.sql", "+++ b/q.sql", "@@ -1,3 +1,3 @@", " select 1;", "--- drop me", "+++ keep me", " select 2;", ""].join("\n");

        expect(classifyPatch(patch).map((line) => line.kind)).toEqual(["header", "header", "hunk", "context", "remove", "add", "context"]);
    });

    it("reads the next file's headers once a hunk has used its lines", () => {
        const patch = ["--- a/a", "+++ b/a", "@@ -1 +1 @@", "-old", "+new", "--- a/b", "+++ b/b", "@@ -0,0 +1,2 @@", "+x", "+y", ""].join("\n");

        expect(classifyPatch(patch).map((line) => line.kind)).toEqual(["header", "header", "hunk", "remove", "add", "header", "header", "hunk", "add", "add"]);
    });

    it("counts a missing-newline note for neither side, and gives every line its own id", () => {
        const lines = classifyPatch(["--- /dev/null", "+++ b/n", "@@ -0,0 +1,2 @@", "+a", "+b", String.raw`\ No newline at end of file`, ""].join("\n"));

        expect(lines.map((line) => line.kind)).toEqual(["header", "header", "hunk", "add", "add", "context"]);
        expect(new Set(lines.map((line) => line.id)).size).toBe(lines.length);
    });
});

describe("splitPatchFiles", () => {
    const files = (patch: ReadonlyArray<string>) => splitPatchFiles(classifyPatch(patch.join("\n"))).map(({ lines, path }) => [path, lines.length]);

    it("starts a file at its headers, with or without a `diff --git` line, and keeps every line", () => {
        expect(files(["--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", "-old", "+new", "--- a/gone.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-old"])).toEqual([
            ["x.ts", 5],
            ["gone.ts", 4],
        ]);
        expect(
            files([
                "diff --git a/x.ts b/x.ts",
                "index 1..2",
                "--- a/x.ts",
                "+++ b/x.ts",
                "@@ -1 +1 @@",
                "-old",
                "+new",
                "diff --git a/p.png b/p.png",
                "Binary files differ",
            ]),
        ).toEqual([
            ["x.ts", 7],
            ["p.png", 2],
        ]);
    });

    it("keeps files without changes apart, and a patch that names none in one", () => {
        expect(files(["diff --git a/a b/b", "rename from a", "diff --git a/c b/d", "rename from c"])).toEqual([
            ["b", 2],
            ["d", 2],
        ]);
        expect(files(["just text", "more"])).toEqual([[undefined, 2]]);
    });
});
