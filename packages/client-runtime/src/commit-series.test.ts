import { describe, expect, it } from "vitest";

import {
    addCommit,
    commitPathsOf,
    commitsFromAnswer,
    dropCommit,
    isSeriesReady,
    moveFile,
    oneCommitOf,
    outcomeOfFailedCommit,
    plannedFilesOf,
    SERIES_COMMITS_MAX,
} from "./commit-series";

const PATHS = ["a.ts", "new.ts", "gone.ts", "old.ts", "renamed.ts", "half.ts", "clean.ts"];
const STATES = ["M", "A", "D", "", "R3", "P", ""];
const files = plannedFilesOf(PATHS, STATES) ?? [];

const answer = (commits: unknown) => `Here you are.\n\`\`\`json\n${JSON.stringify({ commits })}\n\`\`\``;

describe(plannedFilesOf, () => {
    it("reads the files with something to commit, a rename with the path it had", () => {
        expect(files).toStrictEqual([
            { path: "a.ts", state: "changed" },
            { path: "new.ts", state: "added" },
            { path: "gone.ts", state: "deleted" },
            { from: "old.ts", path: "renamed.ts", state: "renamed" },
            { path: "half.ts", state: "partly_staged" },
        ]);
        expect(plannedFilesOf(PATHS, ["M"])).toBeUndefined();
    });

    it("keeps the old path of a rename in its row, and says when that path holds a change of its own", () => {
        const planned = plannedFilesOf(["old.ts", "renamed.ts"], ["A", "R0"]) ?? [];

        expect(planned).toStrictEqual([{ from: "old.ts", fromState: "added", path: "renamed.ts", state: "renamed" }]);
        expect(commitPathsOf({ files: ["renamed.ts"], id: 1, message: "x" }, planned)).toStrictEqual(["old.ts", "renamed.ts"]);
    });

    it("makes one row of several files moved or copied from one path, which one commit takes", () => {
        const planned = plannedFilesOf(["src.ts", "one.ts", "two.ts"], ["M", "R0", "R0"]) ?? [];

        expect(planned).toStrictEqual([{ alongside: ["two.ts"], from: "src.ts", fromState: "changed", path: "one.ts", state: "renamed" }]);
        expect(commitPathsOf({ files: ["one.ts"], id: 1, message: "x" }, planned)).toStrictEqual(["src.ts", "one.ts", "two.ts"]);
    });

    it("offers no commit for a rename whose old path is staged in part", () => {
        expect(plannedFilesOf(["old.ts", "renamed.ts"], ["P", "R0"])).toStrictEqual([
            { from: "old.ts", fromState: "partly_staged", path: "renamed.ts", state: "partly_staged" },
        ]);
    });
});

describe("the commits the person edits", () => {
    it("start as one commit of everything that can be committed, and move, add and drop", () => {
        const one = oneCommitOf(files, "feat: x");

        expect(one).toStrictEqual([{ files: ["a.ts", "new.ts", "gone.ts", "renamed.ts"], id: 1, message: "feat: x" }]);

        const two = moveFile(addCommit(one), "new.ts", 2);

        expect(two.map((commit) => commit.files)).toStrictEqual([["a.ts", "gone.ts", "renamed.ts"], ["new.ts"]]);
        expect(moveFile(two, "new.ts").map((commit) => commit.files)).toStrictEqual([["a.ts", "gone.ts", "renamed.ts"], []]);
        expect(dropCommit(two, 1)).toStrictEqual([{ files: ["new.ts"], id: 2, message: "" }]);
    });

    it("name a renamed file's old path with it", () => {
        expect(commitPathsOf({ files: ["renamed.ts", "a.ts"], id: 1, message: "x" }, files)).toStrictEqual(["a.ts", "old.ts", "renamed.ts"]);
    });

    it("are ready only when each has a file and a message", () => {
        expect(isSeriesReady(oneCommitOf(files, "feat: x"))).toBe(true);
        expect(isSeriesReady(oneCommitOf(files, " "))).toBe(false);
        expect(isSeriesReady(addCommit(oneCommitOf(files, "feat: x")))).toBe(false);
        expect(isSeriesReady([])).toBe(false);
    });
});

describe(commitsFromAnswer, () => {
    it("takes files by number or by path and leaves the rest uncommitted", () => {
        expect(
            commitsFromAnswer(
                answer([
                    { files: [0, "renamed.ts"], message: "feat: one\r\n\r\nWhy.\n" },
                    { files: [1], message: "test: two" },
                ]),
                files,
            ),
        ).toStrictEqual([
            { files: ["a.ts", "renamed.ts"], id: 1, message: "feat: one\n\nWhy." },
            { files: ["new.ts"], id: 2, message: "test: two" },
        ]);
        expect(commitsFromAnswer(`{"commits":[{"message":"x","files":[0]}]}`, files)).toHaveLength(1);
    });

    it("keeps a message that quotes a json fence whole", () => {
        const message = 'docs: show the shape\n\n```json\n{ "a": 1 }\n```';

        expect(commitsFromAnswer(answer([{ files: [0], message }]), files)).toStrictEqual([{ files: ["a.ts"], id: 1, message }]);
        expect(commitsFromAnswer(JSON.stringify({ commits: [{ files: [0], message }] }), files)).toHaveLength(1);
    });

    it.each([
        ["no json", "I would split it in two."],
        ["no commits", answer([])],
        ["a number out of range", answer([{ files: [99], message: "x" }])],
        ["a path that is not listed", answer([{ files: ["/etc/passwd"], message: "x" }])],
        [
            "a file twice",
            answer([
                { files: [0], message: "x" },
                { files: ["a.ts"], message: "y" },
            ]),
        ],
        ["a file staged in part", answer([{ files: [4], message: "x" }])],
        ["an empty commit", answer([{ files: [], message: "x" }])],
        ["a blank message", answer([{ files: [0], message: " \n" }])],
        ["a control character", answer([{ files: [0], message: "x\u{1B}[2J" }])],
    ])("uses none of an answer with %s", (_name, text) => {
        expect(commitsFromAnswer(text, files)).toBeUndefined();
    });

    it("takes as many commits as the limit and none of one more, each with a file of its own", () => {
        const many =
            plannedFilesOf(
                Array.from({ length: SERIES_COMMITS_MAX + 1 }, (_, index) => `f${String(index)}.ts`),
                Array.from({ length: SERIES_COMMITS_MAX + 1 }, () => "M"),
            ) ?? [];
        const commitsOf = (count: number) => answer(Array.from({ length: count }, (_, index) => ({ files: [index], message: "x" })));

        expect(commitsFromAnswer(commitsOf(SERIES_COMMITS_MAX), many)).toHaveLength(SERIES_COMMITS_MAX);
        expect(commitsFromAnswer(commitsOf(SERIES_COMMITS_MAX + 1), many)).toBeUndefined();
    });
});

describe(outcomeOfFailedCommit, () => {
    it("never says a commit was not made when it may have been", () => {
        expect(outcomeOfFailedCommit("Git could not make the commit (a hook or signing may have refused it).")).toBe("not_made");
        expect(outcomeOfFailedCommit("A hook changed what the commit holds, so it was not pushed; the commit stays on this computer.")).toBe("not_pushed");
        expect(outcomeOfFailedCommit("The commit was made here, but the push was refused or failed, and nothing was forced.")).toBe("push_unknown");
        expect(outcomeOfFailedCommit("Git did not finish in time.")).toBe("unknown");
        expect(outcomeOfFailedCommit("The computer's answer was not one this app can read.")).toBe("unknown");
        expect(outcomeOfFailedCommit(undefined)).toBe("unknown");
    });
});
