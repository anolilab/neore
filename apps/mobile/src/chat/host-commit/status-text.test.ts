import { describe, expect, it } from "vitest";

import { canStartAgain, noPullRequestOf, pullRequestErrorOf, signInTextOf, spokenOf, statusOf, stopProblemText } from "./status-text";

describe(statusOf, () => {
    it("says nothing before a commit was asked for", () => {
        expect(statusOf({ kind: "idle" }, "en")).toBeUndefined();
    });

    it("says it is working while the call is out and while the computer runs it", () => {
        expect(statusOf({ kind: "sending" }, "en")).toStrictEqual({ text: "Committing and pushing…", tone: "working" });
        expect(statusOf({ callId: "c1", kind: "running" }, "en")).toStrictEqual({ text: "Committing and pushing…", tone: "working" });
    });

    it("says the commit was made and the branch pushed only from the computer's answer", () => {
        expect(statusOf({ commit: { branch: "feat/x", canOpenPullRequest: true, repository: "r", sha: "0123456789abcdef" }, kind: "done" }, "en")).toStrictEqual({
            text: "Pushed feat/x as 01234567.",
            tone: "ok",
        });
    });

    it("tells each refusal in the person's language, and a refusal with no reason as not started", () => {
        expect(statusOf({ kind: "refused", reason: "running" }, "en")?.text).toBe("The agent is still working on the last message.");
        expect(statusOf({ kind: "refused", reason: "out_of_scope" }, "en")?.text).toContain("only be used in some projects");
        expect(statusOf({ kind: "refused", reason: "running" }, "de")?.text).toBe("Der Agent arbeitet noch an der letzten Nachricht.");
        expect(statusOf({ kind: "refused" }, "en")).toStrictEqual({ text: "The commit could not be started.", tone: "failed" });
    });

    it("gives the computer's own phrase when it failed, translated when the list knows it, as it came when not", () => {
        expect(statusOf({ kind: "failed", reason: "Git is not installed on this computer." }, "en")?.text).toBe("Git is not installed on this computer.");
        expect(statusOf({ kind: "failed", reason: "Git is not installed on this computer." }, "fr")?.text).toBe("Git n’est pas installé sur cet ordinateur.");
        expect(statusOf({ kind: "failed", reason: "Something new." }, "fr")?.text).toBe("Something new.");
        expect(statusOf({ kind: "failed" }, "en")).toStrictEqual({ text: "The commit could not be made.", tone: "failed" });
    });

    it("never calls an unanswered or unreachable commit a failure to commit, or a success", () => {
        expect(statusOf({ kind: "unknown" }, "en")).toStrictEqual({
            text: "The computer did not answer. Check the repository there before trying again.",
            tone: "failed",
        });
        expect(statusOf({ kind: "unreachable" }, "en")).toStrictEqual({ text: "Could not reach the server. Try again.", tone: "failed" });
    });
});

describe(canStartAgain, () => {
    it("offers another try after a failure, a refusal, no answer and no connection, and never while it runs or after it was made", () => {
        for (const kind of ["failed", "refused", "unknown", "unreachable"] as const) {
            expect(canStartAgain({ kind }), kind).toBe(true);
        }

        expect(canStartAgain({ kind: "idle" })).toBe(false);
        expect(canStartAgain({ kind: "sending" })).toBe(false);
        expect(canStartAgain({ callId: "c1", kind: "running" })).toBe(false);
        expect(canStartAgain({ commit: { branch: "b", canOpenPullRequest: true, repository: "r", sha: "s" }, kind: "done" })).toBe(false);
    });
});

describe(pullRequestErrorOf, () => {
    it("says nothing unless it failed", () => {
        expect(pullRequestErrorOf({ kind: "idle" }, "en")).toBe("");
        expect(pullRequestErrorOf({ kind: "opened", url: "https://x.test/1" }, "en")).toBe("");
    });

    it("names the hourly limit first, then what is wrong with the sign-in, then the backend's words, then a general line", () => {
        expect(pullRequestErrorOf({ kind: "error", message: "", rateLimited: true }, "en")).toBe("Too many pull requests were opened lately. The branch is pushed; try again in a while.");
        expect(pullRequestErrorOf({ kind: "error", message: "", signIn: { host: "github.com", problem: "expired" } }, "en")).toBe(
            "github.com needs to be connected again to open the pull request. The branch is pushed.",
        );
        expect(pullRequestErrorOf({ kind: "error", message: "A pull request needs a title." }, "de")).toBe("Ein Pull Request braucht einen Titel.");
        expect(pullRequestErrorOf({ kind: "error", message: "Validation Failed: a pull request already exists" }, "en")).toBe("Validation Failed: a pull request already exists");
        expect(pullRequestErrorOf({ kind: "error", message: "" }, "en")).toBe("The pull request could not be opened.");
    });
});

describe(signInTextOf, () => {
    it("says what to do for each problem, with the host", () => {
        expect(signInTextOf({ host: "gitlab.com", problem: "not_connected" }, "en")).toBe("Connect gitlab.com in Settings to open the pull request. The branch is pushed.");
        expect(signInTextOf({ host: "gitlab.com", problem: "unavailable" }, "en")).toBe("gitlab.com could not be reached to open the pull request. The branch is pushed.");
    });
});

describe(noPullRequestOf, () => {
    it("names the host to connect when there is one, and otherwise says the host cannot open it from here", () => {
        const commit = { branch: "b", canOpenPullRequest: false, repository: "r", sha: "s" };

        expect(noPullRequestOf({ ...commit, connectHost: "github.com" }, "en")).toBe("Connect github.com in Settings to open the pull request. The branch is pushed.");
        expect(noPullRequestOf(commit, "en")).toBe("This host's pull requests cannot be opened from here. The branch is pushed.");
    });
});

describe(stopProblemText, () => {
    it("tells a refused stop and an unpaired computer apart from a lost connection", () => {
        expect(stopProblemText("unreachable", "en")).toBe("Could not reach the server. Try again.");
        expect(stopProblemText("refused", "en")).toContain("A stop may already be on its way");
        expect(stopProblemText("unpaired", "en")).toBe("That computer is no longer paired.");
        expect(stopProblemText("unpaired", "de")).toBe("Dieser Computer ist nicht mehr gekoppelt.");
    });
});

describe(spokenOf, () => {
    const made = { commit: { branch: "feat/x", canOpenPullRequest: true, repository: "r", sha: "0123456789abcdef" }, kind: "done" } as const;

    it("says nothing before a commit was asked for", () => {
        expect(spokenOf({ pullRequest: { kind: "idle" }, state: { kind: "idle" }, stopProblem: undefined }, "en")).toBe("");
    });

    it("says the commit's state, and the pull request's once there is one, newest first", () => {
        expect(spokenOf({ pullRequest: { kind: "idle" }, state: made, stopProblem: undefined }, "en")).toBe("Pushed feat/x as 01234567.");
        expect(spokenOf({ pullRequest: { kind: "opening" }, state: made, stopProblem: undefined }, "en")).toBe("Opening the pull request…");
        expect(spokenOf({ pullRequest: { kind: "opened", url: "https://x.test/1" }, state: made, stopProblem: undefined }, "en")).toBe("The pull request was opened.");
        expect(spokenOf({ pullRequest: { kind: "error", message: "" }, state: made, stopProblem: undefined }, "en")).toBe("The pull request could not be opened.");
    });

    it("says a stop that was not sent only while the commit runs", () => {
        expect(spokenOf({ pullRequest: { kind: "idle" }, state: { callId: "c1", kind: "running" }, stopProblem: "unreachable" }, "en")).toBe("Could not reach the server. Try again.");
        expect(spokenOf({ pullRequest: { kind: "idle" }, state: made, stopProblem: "unreachable" }, "en")).toBe("Pushed feat/x as 01234567.");
    });
});
