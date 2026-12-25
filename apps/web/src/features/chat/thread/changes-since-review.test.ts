import { describe, expect, it } from "vitest";

import { composeDiffComments } from "@/features/chat/host/diff-comments";
import type { UIMessage } from "@/lib/agent";

import { changesSinceReview } from "./changes-since-review";

type ThreadMessage = Parameters<typeof changesSinceReview>[0][number];

const review = (id: string, ...paths: string[]): ThreadMessage => {
    const composed = composeDiffComments(
        paths.map((path, index) => {
            return { id: String(index), messageId: "r0", path, text: `Comment ${String(index)}` };
        }),
    );

    return { id, role: "user", status: "success", text: composed.ok ? composed.text : "" };
};

const prompt = (id: string): ThreadMessage => {
    return { id, role: "user", status: "success", text: "And the docs?" };
};

const edit = (path: string): string => `--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n-a\n+b\n`;
const deletion = (path: string): string => `--- a/${path}\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-a\n`;
const creation = (path: string): string => `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,1 @@\n+a\n`;

const file = (path: string, added = 1, removed = 1) => {
    return { added, path, removed };
};

const reply = (id: string, hostChanges?: UIMessage["hostChanges"]): ThreadMessage => {
    return { id, role: "assistant", status: "success", text: "Done", ...(hostChanges && { hostChanges }) };
};

const sinceOf = (messages: ThreadMessage[], isRunning = false) => changesSinceReview(messages, "review", isRunning)?.comments.map((comment) => comment.since);

describe("changesSinceReview", () => {
    it("is nothing for a message that only starts like a review", () => {
        const message = { ...review("review", "a.ts"), text: "I reviewed the changes you made and have no complaints" };

        expect(changesSinceReview([message], "review", false)).toBeUndefined();
    });

    it("does not call a file unchanged before a reply ended, nor while one runs", () => {
        expect(sinceOf([review("review", "a.ts")])).toEqual(["waiting"]);
        expect(sinceOf([review("review", "a.ts"), reply("r1"), { ...reply("r2"), status: "streaming" }])).toEqual(["waiting"]);
        expect(sinceOf([review("review", "a.ts"), reply("r1"), prompt("p1")])).toEqual(["waiting"]);
        expect(sinceOf([review("review", "a.ts"), reply("r1")], true)).toEqual(["waiting"]);
        expect(sinceOf([review("review", "a.ts"), reply("r1")])).toEqual(["unrecorded"]);
    });

    it("reads only the replies between the review and the next one", () => {
        const secondPatch = edit("z.ts") + edit("b.ts");
        const messages = [
            reply("r0", { files: [file("a.ts")], patch: edit("a.ts") }),
            review("review", "a.ts", "b.ts"),
            reply("r1"),
            prompt("p1"),
            reply("r2", { files: [file("z.ts"), file("b.ts")], patch: secondPatch }),
            review("next", "a.ts"),
            reply("r3", { files: [file("a.ts")], patch: edit("a.ts") }),
        ];

        // The turn that runs answers the next review, so this one's files are settled.
        expect(sinceOf(messages, true)).toEqual(["unrecorded", "changed"]);
        expect(changesSinceReview(messages, "review", true)?.turns).toEqual([
            {
                files: [
                    { ...file("b.ts"), commented: true },
                    { ...file("z.ts"), commented: false },
                ],
                messageId: "r2",
                number: 2,
                patch: secondPatch,
            },
        ]);
    });

    it.each([
        ["too large to keep", { tooLarge: true } as const],
        ["absent", undefined],
    ])("takes the files from the reply when its patch is %s", (_name, patch) => {
        const changes = changesSinceReview([review("review", "a.ts"), reply("r1", { files: [file("a.ts")], patch })], "review", false);

        expect(changes?.comments[0]?.since).toBe("changed");
        expect(changes?.turns).toEqual([{ files: [{ ...file("a.ts"), commented: true }], messageId: "r1", number: 1 }]);
    });

    it("keeps a row for each comment on one path", () => {
        const changed = reply("r1", { files: [file("a.ts")], patch: edit("a.ts") });

        expect(sinceOf([review("review", "a.ts", "b.ts", "a.ts"), changed])).toEqual(["changed", "unrecorded", "changed"]);
    });

    it("says a file is gone when the last reply that wrote it left none, as a move does", () => {
        const moved = reply("r1", { files: [file("a.ts", 0), file("b.ts", 1, 0)], patch: deletion("a.ts") + creation("b.ts") });
        const madeAgain = reply("r2", { files: [file("a.ts", 1, 0)], patch: creation("a.ts") });

        expect(sinceOf([review("review", "a.ts"), moved])).toEqual(["gone"]);
        expect(sinceOf([review("review", "a.ts"), moved, madeAgain])).toEqual(["changed"]);
    });

    it("does not take lines inside another file's hunk for a deletion", () => {
        const patch = `${creation("a.ts").replace("+++ b/a.ts\n@@ -0,0 +1,1 @@\n+a", "+++ b/x\n@@ -1,1 +1,1 @@\n--- a/a.ts\n+++ /dev/null")}--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,1 @@\n a\n-b\n`;

        const changed = reply("r1", { files: [file("a.ts", 0)], patch });

        expect(sinceOf([review("review", "a.ts"), changed])).toEqual(["changed"]);
    });
});
