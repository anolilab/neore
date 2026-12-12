import { describe, expect, it } from "vitest";

import { checkCommitInput, COMMIT_MESSAGE_MAX_BYTES, COMMIT_PATH_MAX_BYTES, COMMIT_PATHS_MAX, commitReasonOf, parseCommitDetail } from "./commit-input";

describe(checkCommitInput, () => {
    it("keeps a plain message without its trailing blanks, and each path once", () => {
        expect(checkCommitInput({ message: "fix: a\n\nBody.\n\n", paths: ["a.ts", "src/b.ts", "a.ts", "dir/with space/c.txt"] })).toEqual({
            message: "fix: a\n\nBody.",
            paths: ["a.ts", "src/b.ts", "dir/with space/c.txt"],
        });
    });

    it.each(["", "  \n\t", "a\u{7}b", "a\u{1B}[31mb", "a\u{85}b", "a".repeat(COMMIT_MESSAGE_MAX_BYTES + 1), "é".repeat(COMMIT_MESSAGE_MAX_BYTES)])(
        "refuses the message %j",
        (message) => {
            expect(checkCommitInput({ message, paths: ["a.ts"] })).toBeUndefined();
        },
    );

    it.each([
        "",
        "/etc/passwd",
        "../up",
        "a/../b",
        "./a",
        "a//b",
        "a/",
        "-rf",
        ":(top)x",
        "C:x",
        String.raw`a\b`,
        ".git/config",
        "a/.GIT/hooks/x",
        "a\u{0}b",
        "a\nb",
    ])("refuses the path %j", (path) => {
        expect(checkCommitInput({ message: "fix: a", paths: [path] })).toBeUndefined();
    });

    it("refuses no paths, too many, and a path over its bound, and takes the bounds themselves", () => {
        expect(checkCommitInput({ message: "fix: a", paths: [] })).toBeUndefined();
        expect(checkCommitInput({ message: "fix: a", paths: Array.from({ length: COMMIT_PATHS_MAX + 1 }, (_, index) => `f${String(index)}`) })).toBeUndefined();
        expect(checkCommitInput({ message: "fix: a", paths: ["a".repeat(COMMIT_PATH_MAX_BYTES + 1)] })).toBeUndefined();
        expect(checkCommitInput({ message: "a".repeat(COMMIT_MESSAGE_MAX_BYTES), paths: ["a".repeat(COMMIT_PATH_MAX_BYTES)] })).toBeDefined();
        expect(checkCommitInput({ message: "fix: a", paths: Array.from({ length: COMMIT_PATHS_MAX }, (_, index) => `f${String(index)}`) })).toBeDefined();
    });
});

describe(parseCommitDetail, () => {
    const SHA = "a".repeat(40);

    it("reads a branch, a commit id and a listed https address, and says whether a pull request can be opened", () => {
        expect(parseCommitDetail(`feature/x-1\t${SHA}\thttps://github.com/acme/app`)).toEqual({
            branch: "feature/x-1",
            canOpenPullRequest: true,
            repository: "https://github.com/acme/app.git",
            sha: SHA,
        });
        expect(parseCommitDetail(`feature\t${"b".repeat(64)}\thttps://gitlab.com/g/app.git`)).toMatchObject({ canOpenPullRequest: false });
    });

    it.each([undefined, "", "a\tb", `a\t${SHA}`, `a\t${SHA}\thttps://github.com/a/b\textra`])("reads %j as nothing", (output) => {
        expect(parseCommitDetail(output)).toBeUndefined();
    });

    it.each([
        ["a branch with a leading dash", `-x\t${SHA}\thttps://github.com/a/b`],
        ["a branch with two dots", `a..b\t${SHA}\thttps://github.com/a/b`],
        ["a branch with a space", `a b\t${SHA}\thttps://github.com/a/b`],
        ["a commit id that is not hex", `feature\t${"z".repeat(40)}\thttps://github.com/a/b`],
        ["a short commit id", `feature\tabc123\thttps://github.com/a/b`],
        ["an unlisted host", `feature\t${SHA}\thttps://example.com/a/b`],
        ["a credential in the address", `feature\t${SHA}\thttps://u@github.com/a/b`],
    ])("reads %s as nothing", (_name, output) => {
        expect(parseCommitDetail(output)).toBeUndefined();
    });
});

describe(commitReasonOf, () => {
    it("shows a listed phrase with a capital and a full stop, with the refusal prefix removed", () => {
        expect(commitReasonOf({ error: "refused: this is the default branch; start a branch for this work first", status: "failed" })).toBe(
            "This is the default branch; start a branch for this work first.",
        );
    });

    it("shows a generic phrase for git's own words, a path or nothing, and says the computer did not answer for an expired call", () => {
        expect(commitReasonOf({ error: "fatal: not a git repository: /home/me/secret", status: "failed" })).toBe("The computer could not commit and push.");
        expect(commitReasonOf({ error: undefined, status: "failed" })).toBe("The computer could not commit and push.");
        expect(commitReasonOf({ error: undefined, status: "expired" })).toBe("The computer did not answer.");
    });
});
