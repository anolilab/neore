import { describe, expect, it, vi } from "vitest";

import { composeDiffComments } from "@/features/chat/host/diff-comments";
import { parseDiffComments } from "@/features/chat/host/parse-diff-comments";
import type { UIMessage } from "@/lib/agent";

import type { TurnState } from "./changes-since-review";
import { changesSinceReview } from "./changes-since-review";

vi.mock("@/features/chat/host/parse-diff-comments", { spy: true });

type ThreadMessage = Parameters<typeof changesSinceReview>[0][number];

const review = (id: string, ...paths: string[]): ThreadMessage => {
    const composed = composeDiffComments(
        paths.map((path, index) => {
            return { id: String(index), messageId: "r0", path, text: `Comment ${String(index)}` };
        }),
    );

    return { id, parts: [], role: "user", status: "success", text: composed.ok ? composed.text : "" };
};

const prompt = (id: string): ThreadMessage => {
    return { id, parts: [], role: "user", status: "success", text: "And the docs?" };
};

/** A system row: what a turn the agent begins itself opens with, and a context reset or an agent switch leaves. */
const divider = (id: string): ThreadMessage => {
    return { id, parts: [], role: "system", status: "success", text: "" };
};

const edit = (path: string): string => `--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n-a\n+b\n`;
const deletion = (path: string): string => `--- a/${path}\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-a\n`;
const creation = (path: string): string => `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,1 @@\n+a\n`;

const file = (path: string, added = 1, removed = 1) => {
    return { added, path, removed };
};

const reply = (id: string, hostChanges?: UIMessage["hostChanges"]): ThreadMessage => {
    return { id, parts: [], role: "assistant", status: "success", text: "Done", ...(hostChanges && { hostChanges }) };
};

const sinceOf = (messages: ThreadMessage[], turnState: TurnState = "idle") =>
    changesSinceReview(messages, "review", turnState)?.comments.map((comment) => comment.since);

describe("changesSinceReview", () => {
    it("is nothing for a message that only starts like a review", () => {
        const message = { ...review("review", "a.ts"), text: "I reviewed the changes you made and have no complaints" };

        expect(changesSinceReview([message], "review", "idle")).toBeUndefined();
    });

    it.each([
        ["a reply runs", [{ ...reply("r1"), status: "streaming" as const }], "running", "waiting"],
        ["another reply runs after one that ended", [reply("r1"), prompt("p1")], "running", "waiting"],
        ["a reply is not saved whole yet", [{ ...reply("r1"), status: "streaming" as const }], "idle", "waiting"],
        ["the review was just sent", [], "unsettled", "waiting"],
        ["another prompt was just sent", [reply("r1"), prompt("p1")], "unsettled", "waiting"],
        ["the turn ended and saved no reply", [], "idle", "unrecorded"],
        ["a later turn ended and saved no reply", [reply("r1"), prompt("p1")], "idle", "unrecorded"],
        ["the reply ended", [reply("r1")], "unsettled", "unrecorded"],
        ["the agent just began a turn itself", [reply("r1"), divider("d1")], "unsettled", "waiting"],
        ["nothing runs after a divider", [reply("r1"), divider("d1")], "idle", "unrecorded"],
    ] as const)("when %s", (_name, after, turnState, since) => {
        expect(sinceOf([review("review", "a.ts"), ...after], turnState)).toEqual([since]);
    });

    it("parses a review once, however often the messages after it change", () => {
        const first = review("review", "a.ts");
        const next = review("next", "a.ts");

        vi.mocked(parseDiffComments).mockClear();

        for (const text of ["D", "Do", "Done"]) {
            changesSinceReview([first, reply("r1"), next, { ...reply("r2"), text }], "review", "running");
            changesSinceReview([first, reply("r1"), next, { ...reply("r2"), text }], "next", "running");
        }

        expect(parseDiffComments).toHaveBeenCalledTimes(2);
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
        expect(sinceOf(messages, "running")).toEqual(["unrecorded", "changed"]);
        expect(changesSinceReview(messages, "review", "running")?.turns).toEqual([
            {
                files: [
                    { ...file("b.ts"), commented: true },
                    { ...file("z.ts"), commented: false },
                ],
                excerpt: "Done",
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
        const changes = changesSinceReview([review("review", "a.ts"), reply("r1", { files: [file("a.ts")], patch })], "review", "idle");

        expect(changes?.comments[0]?.since).toBe("changed");
        expect(changes?.turns).toEqual([{ excerpt: "Done", files: [{ ...file("a.ts"), commented: true }], messageId: "r1", number: 1 }]);
    });

    it("keeps a row for each comment on one path, and counts its file once", () => {
        const changed = reply("r1", { files: [file("a.ts"), file("z.ts")], patch: edit("a.ts") + edit("z.ts") });

        expect(changesSinceReview([review("review", "a.ts", "b.ts", "a.ts"), changed], "review", "idle")).toMatchObject({
            files: { changed: 1, commented: 2 },
            isOpen: false,
        });
        expect(sinceOf([review("review", "a.ts", "b.ts", "a.ts"), changed])).toEqual(["changed", "unrecorded", "changed"]);
    });

    it("leads a comment to the latest reply that wrote its file", () => {
        const first = reply("r1", { files: [file("a.ts"), file("b.ts")], patch: edit("a.ts") + edit("b.ts") });
        const second = reply("r2", { files: [file("a.ts")], patch: { tooLarge: true } });

        expect(changesSinceReview([review("review", "a.ts", "b.ts", "c.ts"), first, second], "review", "idle")?.comments.map(({ change }) => change)).toEqual([
            { messageId: "r2", path: "a.ts" },
            { messageId: "r1", path: "b.ts" },
            undefined,
        ]);
    });

    it.each([
        ["the reply's first line that can be read", "\n \u{200B}\n  Rounds **once** now.\nMore", [], "Rounds **once** now."],
        ["else the prompt it answers", "", [prompt("p1")], "And the docs?"],
        ["nothing when it answers the review itself", "", [], undefined],
        ["nothing when the agent began the turn itself", "", [prompt("p1"), reply("r1"), divider("d1")], undefined],
    ])("tells a reply apart by %s", (_name, text, before, excerpt) => {
        const last = { ...reply("last", { files: [file("a.ts")] }), text };

        expect(changesSinceReview([review("review", "a.ts"), ...before, last], "review", "idle")?.turns.at(-1)?.excerpt).toBe(excerpt);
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
