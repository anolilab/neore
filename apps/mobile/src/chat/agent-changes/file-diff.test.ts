import { describe, expect, it } from "vitest";

import { agentFileDiff, MAX_LINE_CHARS, shownLine } from "./file-diff";

const PATCH = [
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -4,2 +4,2 @@",
    " keep",
    "-old",
    "+new",
    "--- /dev/null",
    "+++ b/made.md",
    "@@ -0,0 +1,1 @@",
    "+hello",
    "--- a/gone.sql",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-select 1;",
    // A removed line that reads like the header of a made file.
    "--- /dev/null",
    "",
].join("\n");

describe(agentFileDiff, () => {
    it("gives a file its own lines, numbered on the side each counts on", () => {
        const diff = agentFileDiff(PATCH, "src/a.ts");

        expect(diff?.change).toBe("modified");
        expect(diff?.digits).toBe(1);
        expect(diff?.lines.map(({ kind, newNumber, oldNumber }) => [kind, oldNumber, newNumber])).toStrictEqual([
            ["hunk", undefined, undefined],
            ["context", 4, 4],
            ["remove", 5, undefined],
            ["add", undefined, 5],
        ]);
    });

    it("tells a made file and a deleted one by their headers, never by their lines", () => {
        expect(agentFileDiff(PATCH, "made.md")?.change).toBe("added");
        expect(agentFileDiff(PATCH, "gone.sql")?.change).toBe("removed");
    });

    it("says how wide its longest line number is, on either side", () => {
        expect(agentFileDiff("--- a/a.ts\n+++ b/a.ts\n@@ -120,1 +9,1 @@\n-old\n+new\n", "a.ts")?.digits).toBe(3);
    });

    it("tells an empty file that was made or deleted, which has headers and no lines", () => {
        expect(agentFileDiff("--- /dev/null\n+++ b/empty.txt\n", "empty.txt")).toStrictEqual({ change: "added", digits: 0, lines: [] });
        expect(agentFileDiff("--- a/empty.txt\n+++ /dev/null\n", "empty.txt")?.change).toBe("removed");
    });

    it("reads a file of 50,000 lines", () => {
        const count = 50_000;
        const diff = agentFileDiff(`--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,${String(count)} @@\n${"+\n".repeat(count)}`, "a.txt");

        expect(diff?.lines).toHaveLength(count + 1);
        expect(diff?.digits).toBe(5);
    });

    it("has nothing for a file the patch leaves out", () => {
        expect(agentFileDiff(PATCH, "logo.png")).toBeUndefined();
    });
});

describe(shownLine, () => {
    it("cuts a line too long to draw and says how much is missing", () => {
        expect(shownLine("+short")).toStrictEqual({ left: 0, text: "+short" });
        expect(shownLine("x".repeat(MAX_LINE_CHARS + 7))).toStrictEqual({ left: 7, text: "x".repeat(MAX_LINE_CHARS) });
        expect(shownLine(`${"x".repeat(MAX_LINE_CHARS - 1)}😀`)).toStrictEqual({ left: 2, text: "x".repeat(MAX_LINE_CHARS - 1) });
    });
});
