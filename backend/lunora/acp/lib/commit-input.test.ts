import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
    checkCommitInput,
    checkCommitPaths,
    COMMIT_MESSAGE_MAX_BYTES,
    COMMIT_CANCELLED_REASON,
    COMMIT_LOCKED_REASON,
    COMMIT_OUTDATED_REASON,
    COMMIT_REASONS,
    COMMIT_PATH_MAX_BYTES,
    COMMIT_PATHS_MAX,
    commitOutcomeOf,
    commitReasonOf,
    parseCommitDetail,
} from "./commit-input";

describe(checkCommitPaths, () => {
    it("keeps each plain path once, in order, with no message to judge", () => {
        expect(checkCommitPaths(["b.ts", "a.ts", "b.ts"])).toEqual(["b.ts", "a.ts"]);
    });

    it.each([[[]], [["../up"]], [["a.ts", ".git/config"]], [Array.from({ length: COMMIT_PATHS_MAX + 1 }, (_, index) => `f${String(index)}`)]])(
        "refuses %j",
        (paths) => {
            expect(checkCommitPaths(paths)).toBeUndefined();
        },
    );
});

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

    it("reads a branch, a commit id and a listed https address", () => {
        expect(parseCommitDetail(`feature/x-1\t${SHA}\thttps://github.com/acme/app`)).toEqual({
            branch: "feature/x-1",
            repository: "https://github.com/acme/app.git",
            sha: SHA,
        });
        expect(parseCommitDetail(`feature\t${"b".repeat(64)}\thttps://gitlab.com/g/app.git`)).toMatchObject({ repository: "https://gitlab.com/g/app.git" });
    });

    it("reads the longest line a computer signs: a repository in subgroups at the longest address", () => {
        const repo = `https://gitlab.com/${"a".repeat(92)}/${"b".repeat(92)}/${"c".repeat(91)}.git`;
        const output = `${"x".repeat(200)}\t${"f".repeat(64)}\t${repo}`;

        expect(output).toHaveLength(566);
        expect(parseCommitDetail(output)).toMatchObject({ repository: repo });
    });

    it.each(["fix/#12", "feat/über", "user@topic", "a,b"])("reads the branch %s, which git accepts, as a branch", (branch) => {
        expect(parseCommitDetail(`${branch}\t${SHA}\thttps://github.com/a/b`)).toMatchObject({ branch });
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

describe(commitOutcomeOf, () => {
    const failed = (error: string | undefined) => commitOutcomeOf({ error, status: "failed" });

    it("says a commit was made, or may have been, only for the phrases that leave one", () => {
        expect(failed("a hook changed what the commit holds, so it was not pushed; the commit stays on this computer")).toBe("not_pushed");
        expect(failed("the commit was made here, but the push was refused or failed, and nothing was forced")).toBe("push_unknown");
        expect(failed("git did not finish in time")).toBe("unknown");
        expect(failed("the app restarted before the commit finished, so the commit or the push may or may not have been made")).toBe("unknown");
        expect(failed(COMMIT_CANCELLED_REASON)).toBe("unknown");
    });

    it("says not made for every other listed phrase, with or without the refusal prefix", () => {
        const others = [...COMMIT_REASONS].filter((phrase) => failed(phrase) === "not_made");

        expect(others).toContain("git could not make the commit (a hook or signing may have refused it)");
        expect(others).toContain("this is the default branch; start a branch for this work first");
        expect(failed("refused: other files are already staged in this repository")).toBe("not_made");
        // The five that leave a commit made, or possibly made, or say nothing either way.
        expect(COMMIT_REASONS.size - others.length).toBe(5);
    });

    it("says unknown for an unlisted phrase, no phrase and a call nobody answered", () => {
        expect(failed("fatal: not a git repository: /home/me/secret")).toBe("unknown");
        expect(failed(undefined)).toBe("unknown");
        expect(commitOutcomeOf({ error: undefined, status: "expired" })).toBe("unknown");
    });
});

describe("the phrases a failed commit can show", () => {
    const read = (relative: string): string => readFileSync(join(import.meta.dirname, "../../../../", relative), "utf8");
    const PHRASE_CONSTANT = /export const [A-Z_]+ = "([^"]+)";/gu;
    const INTERRUPTED = /export const COMMIT_INTERRUPTED = "([^"]+)";/gu;
    const RUST_PHRASE = /(?:Err|refusal)\(\s*"([^"]+)"/gu;

    it("list every phrase the desktop and the core sign, so none is shown as the generic one", () => {
        const desktop = [
            ...read("apps/desktop/src/acp/commit-phrases.ts").matchAll(PHRASE_CONSTANT),
            ...read("apps/desktop/src/acp/commands.ts").matchAll(INTERRUPTED),
        ].map((match) => match[1] as string);
        // `detail`'s own refusal is thrown to the desktop's signing step, never signed back as a result.
        const rust = [...read("packages/device-core/src/acp_commit.rs").matchAll(RUST_PHRASE)]
            .map((match) => match[1] as string)
            .filter((phrase) => !phrase.startsWith("a commit's detail"));
        const signed = [...desktop, ...rust, "not approved on this computer", "a commit runs on this computer, not on a server", "a commit names a folder"];

        // The constants that are not phrases (a timeout number is not a string; the helper's own words are in the list too).
        expect(signed.length).toBeGreaterThan(20);

        for (const phrase of signed) {
            expect(COMMIT_REASONS.has(phrase), phrase).toBe(true);
        }
    });

    it("hold nothing the computer cannot sign", () => {
        const desktop = read("apps/desktop/src/acp/commit.ts") + read("apps/desktop/src/acp/commit-phrases.ts") + read("apps/desktop/src/acp/commands.ts");
        const rust = read("packages/device-core/src/acp_commit.rs") + read("packages/device-core/src/acp_call.rs");

        // The backend's own two (`claimDeviceCall`) are not the computer's to sign.
        const computers = [...COMMIT_REASONS].filter((reason) => reason !== COMMIT_OUTDATED_REASON && reason !== COMMIT_LOCKED_REASON);

        for (const phrase of computers) {
            expect(desktop.includes(`"${phrase}"`) || rust.includes(`"${phrase}"`), phrase).toBe(true);
        }
    });
});
