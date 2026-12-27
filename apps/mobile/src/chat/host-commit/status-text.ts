import type { HostCommitState, MadeCommit, PullRequestState, SignInProblem } from "@neore/client-runtime";

import { fill } from "@/chat/collections/text";

import type { StopProblem } from "./api";
import { commitPhraseText } from "./reasons";
import { hostCommitText, refusalTextOf } from "./text";
import type { HostCommit } from "./use-host-commit";

export interface Status {
    text: string;
    tone: "failed" | "ok" | "working";
}

/** The states in which the person can start again. */
const RETRYABLE: ReadonlySet<HostCommitState["kind"]> = new Set(["failed", "refused", "unknown", "unreachable"]);

export const canStartAgain = (state: HostCommitState): boolean => RETRYABLE.has(state.kind);

/** What to say when a stop was not sent: another may already be open, the computer is no longer paired, or the server could not be reached. */
export const stopProblemText = (problem: StopProblem, locale?: string): string => {
    const text = hostCommitText(locale);

    if (problem === "unpaired") {
        return text.refusals.unpaired;
    }

    return problem === "refused" ? text.stopRefused : text.unreachable;
};

/** What to say about the commit as it stands: nothing while it has not been asked for. Only the computer's own answer says it was made or pushed. */
export const statusOf = (state: HostCommitState, locale?: string): Status | undefined => {
    const text = hostCommitText(locale);

    switch (state.kind) {
        case "done": {
            return { text: fill(text.pushed, { branch: state.commit.branch, sha: state.commit.sha.slice(0, 8) }), tone: "ok" };
        }
        case "failed": {
            return { text: state.reason === undefined ? text.commitFailed : commitPhraseText(state.reason, locale), tone: "failed" };
        }
        case "refused": {
            return { text: state.reason === undefined ? text.commitNotStarted : refusalTextOf(locale)[state.reason], tone: "failed" };
        }
        case "running":
        case "sending": {
            return { text: text.committing, tone: "working" };
        }
        case "unknown": {
            return { text: text.unknown, tone: "failed" };
        }
        case "unreachable": {
            return { text: text.unreachable, tone: "failed" };
        }
        default: {
            return undefined;
        }
    }
};

/** What is wrong with the sign-in on the host the branch was pushed to, and what to do about it. */
export const signInTextOf = ({ host, problem }: SignInProblem, locale?: string): string => fill(hostCommitText(locale).signIn[problem], { host });

/** What to say when the pull request could not be opened: the limit, the sign-in, the backend's own words, or a general line; nothing otherwise. */
export const pullRequestErrorOf = (pullRequest: PullRequestState, locale?: string): string => {
    if (pullRequest.kind !== "error") {
        return "";
    }

    const text = hostCommitText(locale);

    if (pullRequest.rateLimited === true) {
        return text.rateLimited;
    }

    if (pullRequest.signIn !== undefined) {
        return signInTextOf(pullRequest.signIn, locale);
    }

    return pullRequest.message === "" ? text.openFailed : commitPhraseText(pullRequest.message, locale);
};

/** Why the commit is made and its pull request still cannot be opened from the phone: a host to connect, or one that cannot be opened from here. */
export const noPullRequestOf = (commit: MadeCommit, locale?: string): string => {
    if (commit.connectHost === undefined) {
        return hostCommitText(locale).cannotOpenHere;
    }

    return signInTextOf({ host: commit.connectHost, problem: "not_connected" }, locale);
};

/** What a screen reader is told when the commit or its pull request changes: the newest thing there is to say, or nothing. */
export const spokenOf = ({ pullRequest, state, stopProblem }: Pick<HostCommit, "pullRequest" | "state" | "stopProblem">, locale?: string): string => {
    const text = hostCommitText(locale);

    if (pullRequest.kind === "error") {
        return pullRequestErrorOf(pullRequest, locale);
    }

    if (pullRequest.kind === "opened") {
        return text.opened;
    }

    if (pullRequest.kind === "opening") {
        return text.opening;
    }

    if (stopProblem !== undefined && state.kind === "running") {
        return stopProblemText(stopProblem, locale);
    }

    return statusOf(state, locale)?.text ?? "";
};
