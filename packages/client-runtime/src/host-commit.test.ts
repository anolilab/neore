import { describe, expect, it } from "vitest";

import type { CommitStateInput } from "./host-commit";
import { changedPathsOf, COMMIT_PATHS_MAX, commitMessageFits, commitStateOf, pullRequestStateOf, refusalOf } from "./host-commit";

describe(changedPathsOf, () => {
    it("lists the files of the assistant turns once each, in order, and leaves the person's messages out", () => {
        expect(
            changedPathsOf([
                { hostChanges: { files: [{ path: "a.ts" }, { path: "b.ts" }] }, role: "assistant" },
                { hostChanges: { files: [{ path: "nope.ts" }] }, role: "user" },
                { hostChanges: { files: [{ path: "b.ts" }, { path: "c.ts" }] }, role: "assistant" },
                { role: "assistant" },
            ]),
        ).toStrictEqual(["a.ts", "b.ts", "c.ts"]);
    });

    it("leaves out a path the computer would refuse, so one odd name does not block the commit", () => {
        const bad = ["../x", "/abs", "-flag", "a//b", "./a", "dir/.git/config", "a:b", String.raw`a\b`, "tab\there", "next\u{85}line", "x".repeat(513), ""];

        expect(
            changedPathsOf([
                {
                    hostChanges: {
                        files: [...bad, "ok/file.ts"].map((path) => {
                            return { path };
                        }),
                    },
                    role: "assistant",
                },
            ]),
        ).toStrictEqual(["ok/file.ts"]);
    });

    it("keeps the paths within what the signed call can carry, so a long list is cut rather than refused", () => {
        const files = Array.from({ length: COMMIT_PATHS_MAX }, (_, index) => {
            return { path: `${"d".repeat(300)}/f${String(index)}.ts` };
        });

        const paths = changedPathsOf([{ hostChanges: { files }, role: "assistant" }]);

        // Ten 305-byte names, then 306-byte ones, each with its quotes and comma, into 20,000 bytes of json: 64 names.
        expect(paths).toHaveLength(64);
        expect(JSON.stringify(paths).length).toBeLessThanOrEqual(20_000);
    });

    it("names at most the number of files one commit may carry", () => {
        const files = Array.from({ length: COMMIT_PATHS_MAX + 20 }, (_, index) => {
            return { path: `f${String(index)}.ts` };
        });

        expect(changedPathsOf([{ hostChanges: { files }, role: "assistant" }])).toHaveLength(COMMIT_PATHS_MAX);
    });
});

describe(commitMessageFits, () => {
    it("counts the bytes the computer counts, not UTF-16 units", () => {
        expect(commitMessageFits("a".repeat(4096))).toBe(true);
        expect(commitMessageFits("a".repeat(4097))).toBe(false);
        // 1366 three-byte characters are 4098 bytes in 1366 UTF-16 units.
        expect(commitMessageFits("€".repeat(1366))).toBe(false);
        expect(commitMessageFits("€".repeat(1365))).toBe(true);
    });

    it("refuses a control character other than tab, line feed and carriage return", () => {
        expect(commitMessageFits("one\ttwo\nthree\r\nfour")).toBe(true);
        expect(commitMessageFits("bell\u{7}")).toBe(false);
        expect(commitMessageFits("next\u{85}line")).toBe(false);
    });
});

describe(refusalOf, () => {
    it("names the refusals a retry will not change", () => {
        expect(refusalOf({ code: "FORBIDDEN" })).toStrictEqual({ reason: "locked" });
        expect(refusalOf({ data: { code: "MOVING" } })).toStrictEqual({ reason: "moving" });
        expect(refusalOf({ code: "TOO_MANY_REQUESTS" })).toStrictEqual({ reason: "rate_limited" });
        expect(refusalOf({ data: { code: "HOST_START_OUT_OF_SCOPE" } })).toStrictEqual({ reason: "out_of_scope" });
        expect(refusalOf({ code: "BAD_REQUEST" })).toStrictEqual({ reason: "invalid" });
        expect(refusalOf({ code: "NOT_FOUND" })).toStrictEqual({ reason: "invalid" });
    });

    it("says nothing of a failure that carries no answer", () => {
        expect(refusalOf(new Error("Network request failed"))).toBeUndefined();
        expect(refusalOf(undefined)).toBeUndefined();
        expect(refusalOf("nope")).toBeUndefined();
    });
});

describe(pullRequestStateOf, () => {
    it("is the address when the request was opened", () => {
        expect(pullRequestStateOf({ url: "https://example.test/pr/1" })).toStrictEqual({ kind: "opened", url: "https://example.test/pr/1" });
    });

    it("keeps the backend's words and the host's sign-in problem together, and only together", () => {
        expect(pullRequestStateOf({ error: "A pull request needs a title.", host: "github.com", problem: "expired" })).toStrictEqual({
            kind: "error",
            message: "A pull request needs a title.",
            signIn: { host: "github.com", problem: "expired" },
        });
        expect(pullRequestStateOf({ error: "No.", host: "github.com" })).toStrictEqual({ kind: "error", message: "No." });
        expect(pullRequestStateOf({ error: "No.", problem: "unavailable" })).toStrictEqual({ kind: "error", message: "No." });
    });
});

describe(commitStateOf, () => {
    const base: CommitStateInput = {
        callId: undefined,
        isSending: false,
        refused: undefined,
        status: undefined,
        statusFailed: false,
        timedOut: undefined,
        unreachable: false,
    };
    const done = { branch: "feat/x", repository: "https://github.com/a/b", sha: "0123456789abcdef", state: "done" as const };

    it("is idle until a commit was asked for", () => {
        expect(commitStateOf(base)).toStrictEqual({ kind: "idle" });
    });

    it("is sending while the call is out, before anything it answered", () => {
        expect(commitStateOf({ ...base, isSending: true, refused: { reason: "busy" } })).toStrictEqual({ kind: "sending" });
    });

    it("tells a refusal and a lost connection apart", () => {
        expect(commitStateOf({ ...base, refused: { reason: "running" } })).toStrictEqual({ kind: "refused", reason: "running" });
        expect(commitStateOf({ ...base, refused: {} })).toStrictEqual({ kind: "refused" });
        expect(commitStateOf({ ...base, unreachable: true })).toStrictEqual({ kind: "unreachable" });
    });

    it("runs from the call being queued until the computer answers, and never calls that a made commit", () => {
        expect(commitStateOf({ ...base, callId: "c1" })).toStrictEqual({ callId: "c1", kind: "running" });
        expect(commitStateOf({ ...base, callId: "c1", status: { state: "running" } })).toStrictEqual({ callId: "c1", kind: "running" });
    });

    it("is done only on the computer's answer with its branch, commit and repository", () => {
        expect(commitStateOf({ ...base, callId: "c1", status: { ...done, canOpenPullRequest: true } })).toStrictEqual({
            commit: { branch: "feat/x", canOpenPullRequest: true, repository: "https://github.com/a/b", sha: "0123456789abcdef" },
            kind: "done",
        });
        expect(commitStateOf({ ...base, callId: "c1", status: { ...done, connectHost: "gitlab.com" } })).toStrictEqual({
            commit: { branch: "feat/x", canOpenPullRequest: false, connectHost: "gitlab.com", repository: "https://github.com/a/b", sha: "0123456789abcdef" },
            kind: "done",
        });
        // A "done" with a part missing is not one the page can show: it is still read as running until the wait ends.
        expect(commitStateOf({ ...base, callId: "c1", status: { state: "done" } })).toStrictEqual({ callId: "c1", kind: "running" });
    });

    it("carries the computer's own phrase and the backend's word on what became of the commit when it failed", () => {
        expect(
            commitStateOf({ ...base, callId: "c1", status: { outcome: "not_made", reason: "Git is not installed on this computer.", state: "failed" } }),
        ).toStrictEqual({
            kind: "failed",
            outcome: "not_made",
            reason: "Git is not installed on this computer.",
        });
        expect(commitStateOf({ ...base, callId: "c1", status: { outcome: "push_unknown", state: "failed" } })).toStrictEqual({
            kind: "failed",
            outcome: "push_unknown",
        });
    });

    it("reads a failure the backend gave no outcome for as not known, never as not made", () => {
        expect(commitStateOf({ ...base, callId: "c1", status: { state: "failed" } })).toStrictEqual({ kind: "failed", outcome: "unknown" });
    });

    it("is unknown when the backend no longer knows the call, the read fails or the wait ran out", () => {
        expect(commitStateOf({ ...base, callId: "c1", status: { state: "unknown" } })).toStrictEqual({ kind: "unknown" });
        expect(commitStateOf({ ...base, callId: "c1", statusFailed: true })).toStrictEqual({ kind: "unknown" });
        expect(commitStateOf({ ...base, callId: "c1", timedOut: "c1" })).toStrictEqual({ kind: "unknown" });
    });

    it("drops the wait that ran out for an earlier call", () => {
        expect(commitStateOf({ ...base, callId: "c2", timedOut: "c1" })).toStrictEqual({ callId: "c2", kind: "running" });
    });
});
