import { describe, expect, it } from "vitest";

import { blockId, diffBlocks } from "./diff-blocks";

const PATCH = [
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "--- a comment that was removed",
    "+++ a line that starts like a header",
    " same",
    "@@ -40,0 +41,1 @@",
    "+added",
    String.raw`\ No newline at end of file`,
    "--- /dev/null",
    "+++ b/new.ts",
    "@@ -0,0 +1,1 @@",
    "+new",
    "--- a/gone.ts",
    "+++ /dev/null",
    "@@ -1,1 +0,0 @@",
    "-gone",
    "",
].join("\n");

describe("the blocks of a patch", () => {
    it("are cut by their counts, so a line that reads like a header stays in its block", () => {
        expect(diffBlocks(PATCH).map(({ header, newStart, oldStart, path }) => [path, header, oldStart, newStart])).toStrictEqual([
            ["src/a.ts", "@@ -1,2 +1,2 @@", 0, 0],
            ["src/a.ts", "@@ -40,0 +41,1 @@", 40, 40],
        ]);
        expect(diffBlocks(PATCH)[0]?.text).toBe("@@ -1,2 +1,2 @@\n--- a comment that was removed\n+++ a line that starts like a header\n same");
        expect(diffBlocks(PATCH)[1]?.text).toBe("@@ -40,0 +41,1 @@\n+added\n\\ No newline at end of file");
    });

    it("read a header that gives no count as the one line git means, as the page draws it", () => {
        const [block] = diffBlocks(["--- a/x", "+++ b/x", "@@ -5 +5 @@", "-a", "+b", ""].join("\n"));

        expect(block).toMatchObject({ newCount: 1, newStart: 4, oldCount: 1, oldStart: 4, text: "@@ -5 +5 @@\n-a\n+b" });
    });

    it("are none of a new or a deleted file", () => {
        expect(diffBlocks(PATCH).map(({ path }) => path)).toStrictEqual(["src/a.ts", "src/a.ts"]);
    });

    // The page and the computer must name a block alike: this value may only change with both of them and a new protocol.
    it("has the fingerprint both ends compute", async () => {
        await expect(blockId({ path: "src/a.ts", text: "@@ -1,1 +1,1 @@\n-a\n+b" })).resolves.toBe(
            "7d542af21dc2d17f8cf2f76d261e2e43df8e8ccaf65c4302a410b4750a45fc3b",
        );
    });
});
