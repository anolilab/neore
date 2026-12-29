import { describe, expect, it } from "vitest";

import type { RunChanges } from "./compare-run";
import { compareRun, patchOfFile } from "./compare-run";

const file = (path: string, added = 1, removed = 0) => {
    return { added, path, removed };
};
const chat = (threadId: string, ...turns: RunChanges[number]["turns"]): RunChanges[number] => {
    return { agentLabel: threadId, threadId, turns };
};

describe(compareRun, () => {
    it("adds up what each agent recorded of a file over its turns, and puts the files more of them wrote first", () => {
        const compared = compareRun([
            chat(
                "a",
                { files: [file("z.ts", 2, 1), file("a.ts")], hasPatch: true, messageId: "a1" },
                { files: [file("z.ts", 3)], hasPatch: false, messageId: "a2" },
            ),
            chat("b"),
            chat("c", { files: [file("z.ts")], hasPatch: true, messageId: "c1" }),
        ]);

        expect(compared).toStrictEqual([
            {
                agents: [
                    {
                        added: 5,
                        removed: 1,
                        turns: [
                            { added: 2, hasPatch: true, messageId: "a1", removed: 1 },
                            { added: 3, hasPatch: false, messageId: "a2", removed: 0 },
                        ],
                    },
                    undefined,
                    { added: 1, removed: 0, turns: [{ added: 1, hasPatch: true, messageId: "c1", removed: 0 }] },
                ],
                path: "z.ts",
            },
            { agents: [{ added: 1, removed: 0, turns: [{ added: 1, hasPatch: true, messageId: "a1", removed: 0 }] }, undefined, undefined], path: "a.ts" },
        ]);
    });

    it("takes a file that is called as something every object has", () => {
        const run = [chat("a", { files: [file("constructor")], hasPatch: true, messageId: "a1" })];

        expect(compareRun(run)).toHaveLength(1);
    });
});

describe(patchOfFile, () => {
    const ONE = "--- a/one.ts\n+++ b/one.ts\n@@ -1 +1 @@\n--- a comment\n+two\n";
    const GONE = "--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-one\n";

    it("is the lines of that file alone, also of one that was deleted", () => {
        expect(patchOfFile(`${ONE}${GONE}`, "one.ts")).toBe(ONE);
        expect(patchOfFile(`${ONE}${GONE}`, "gone.ts")).toBe(GONE);
    });

    it("is nothing for a file the patch leaves out", () => {
        expect(patchOfFile(ONE, "other.ts")).toBeUndefined();
    });
});
