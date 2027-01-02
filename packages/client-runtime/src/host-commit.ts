/**
 * The rules of "commit and push a computer chat's files, then open the pull request", shared by the web and the phone: the bounds the backend and
 * the computer keep, the files a chat changed, why a commit is refused, and how the state of one commit is read from what the server answered.
 * The hooks that ask the server stay in each app. Nothing here says a commit or a push happened because a call was sent: only the computer's own
 * answer (`status.state === "done"`) does.
 */

/** The bounds the backend and the computer keep (`acp/lib/commit-input.ts`): a request over them is refused there. */
export const COMMIT_MESSAGE_MAX = 4096;
export const PULL_REQUEST_TITLE_MAX = 256;
export const PULL_REQUEST_BODY_MAX = 20_000;
export const COMMIT_PATHS_MAX = 200;
const COMMIT_PATH_BYTES_MAX = 512;
/** The signed call carries the paths, the message and the folder id in 32 KiB of json: the paths get this much of it. */
const COMMIT_PATHS_JSON_BYTES_MAX = 20_000;
const encoder = new TextEncoder();

/** A control character other than tab, line feed and carriage return, or a lone surrogate: the backend's own rule (`acp/lib/commit-input.ts`). */
const CONTROL_IN_MESSAGE = /(?![\t\n\r])[\p{Cc}\p{Cs}]/u;

/** Whether the computer takes the commit message: within the size in UTF-8 bytes (not the UTF-16 units `maxLength` counts) and with no refused character. */
export const commitMessageFits = (message: string): boolean => encoder.encode(message).length <= COMMIT_MESSAGE_MAX && !CONTROL_IN_MESSAGE.test(message);

/** A control character, a lone surrogate, a colon or a backslash: what the backend refuses in a path (`acp/lib/commit-input.ts`). */
const FORBIDDEN_IN_PATH = /[\p{Cc}\p{Cs}\\:]/u;

/** Whether the computer takes a path (`device-core/src/acp_commit.rs#paths`): one it refuses would fail the whole commit. */
const isCommitPath = (path: string): boolean =>
    path !== "" &&
    encoder.encode(path).length <= COMMIT_PATH_BYTES_MAX &&
    !path.startsWith("/") &&
    !path.startsWith("-") &&
    !FORBIDDEN_IN_PATH.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");

/** The part of a chat message the files are read from. */
export interface ChangedPathsMessage {
    hostChanges?: { files: ReadonlyArray<{ path: string }> };
    role: string;
}

/** The files the chat's turns changed that the computer will take, once each in the order they first appeared, at most the number one commit may name. */
export const changedPathsOf = (messages: ReadonlyArray<ChangedPathsMessage>): string[] => {
    const seen = new Set<string>();
    let jsonBytes = 2;

    for (const message of messages) {
        if (message.role !== "assistant") {
            continue;
        }

        const files = message.hostChanges?.files ?? [];

        for (const file of files) {
            const size = encoder.encode(JSON.stringify(file.path)).length + 1;

            if (!seen.has(file.path) && isCommitPath(file.path) && jsonBytes + size <= COMMIT_PATHS_JSON_BYTES_MAX) {
                seen.add(file.path);
                jsonBytes += size;
            }
        }
    }

    return [...seen].slice(0, COMMIT_PATHS_MAX);
};

/** Why the backend did not send the commit (`acp.commit.commitAndPush`). */
export type CommitRefusal =
    | "busy"
    | "ended"
    | "invalid"
    | "locked"
    | "moving"
    | "offline"
    | "out_of_scope"
    | "outdated"
    | "rate_limited"
    | "running"
    | "unpaired";

/** How often a running commit is asked about, and how long a page waits: the computer ends it before its call expires (five minutes). */
export const COMMIT_POLL_MS = 2000;
export const COMMIT_WAIT_MS = 5 * 60_000 + 15_000;

export interface MadeCommit {
    branch: string;
    canOpenPullRequest: boolean;
    /** The server to connect before a pull request can be opened there. */
    connectHost?: string;
    repository: string;
    sha: string;
}

export type HostCommitState =
    | { kind: "idle" }
    | { kind: "sending" }
    | { kind: "refused"; reason?: CommitRefusal }
    | { kind: "unreachable" }
    | { callId: string; kind: "running" }
    | { commit: MadeCommit; kind: "done" }
    /** The computer's own phrase, as the backend reports it, and what became of the commit (`outcome`, left out when the backend did not say: readers take that as not known). */
    | { kind: "failed"; outcome?: FailedCommitOutcome; reason?: string }
    /** The computer never answered, or the backend no longer knows the call. */
    | { kind: "unknown" };

/** Why the backend has no sign-in to open the pull request with, and on which host. */
export interface SignInProblem {
    host: string;
    problem: "expired" | "not_connected" | "unavailable";
}

export type PullRequestState =
    | { kind: "idle" }
    | { kind: "opening" }
    | { kind: "opened"; url: string }
    /** `message` is the backend's own words, or none; `signIn` what is wrong with the sign-in on a host; `rateLimited` the hourly limit. */
    | { kind: "error"; message: string; rateLimited?: boolean; signIn?: SignInProblem };

/**
 * What became of a commit that did not succeed: certainly not made, made on the computer but certainly not pushed, made with nothing saying
 * whether the push arrived, or not known at all. The backend says it (`commitOutcomeOf`); a client never works it out from the phrase.
 */
export type FailedCommitOutcome = "not_made" | "not_pushed" | "push_unknown" | "unknown";

/** What `acp.commit.getHostCommit` answers. */
export interface HostCommitStatus {
    branch?: string;
    canOpenPullRequest?: boolean;
    connectHost?: string;
    outcome?: FailedCommitOutcome;
    reason?: string;
    repository?: string;
    sha?: string;
    state: "done" | "failed" | "running" | "unknown";
}

/** What `acp.commit.openCommitPullRequest` answers: the address, or the backend's words and what is wrong with the sign-in on a host. */
export type OpenedPullRequest = { url: string } | { error: string; host?: string; problem?: SignInProblem["problem"] };

/** The state of the pull request step from the action's answer. */
export const pullRequestStateOf = (result: OpenedPullRequest): PullRequestState => {
    if ("url" in result) {
        return { kind: "opened", url: result.url };
    }

    const { error, host, problem } = result;

    return { kind: "error", message: error, ...(host !== undefined && problem !== undefined && { signIn: { host, problem } }) };
};

/** What a mutation error says: a refusal the backend raised, which a retry will not change, or `undefined` for a failure with no answer. */
export const refusalOf = (error: unknown): { reason?: CommitRefusal } | undefined => {
    const { code, data } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; data?: { code?: unknown } };
    const codes = [code, data?.code];

    if (codes.includes("FORBIDDEN")) {
        return { reason: "locked" };
    }

    if (codes.includes("MOVING")) {
        return { reason: "moving" };
    }

    if (codes.includes("TOO_MANY_REQUESTS")) {
        return { reason: "rate_limited" };
    }

    // The computer is limited to other projects than this chat's: not a fault in the message or the files.
    if (codes.includes("HOST_START_OUT_OF_SCOPE")) {
        return { reason: "out_of_scope" };
    }

    return codes.some((candidate) => candidate === "BAD_REQUEST" || candidate === "NOT_FOUND") ? { reason: "invalid" } : undefined;
};

/** What each piece of a page's state says about the commit; see {@link commitStateOf}. */
export interface CommitStateInput {
    callId: string | undefined;
    /** Whether the send is still out. */
    isSending: boolean;
    refused: { reason?: CommitRefusal } | undefined;
    /** The status read, once it answered. */
    status: HostCommitStatus | undefined;
    /** The status read failed. */
    statusFailed: boolean;
    /** The call id the page stopped waiting for. */
    timedOut: string | undefined;
    /** The send failed with no answer. */
    unreachable: boolean;
}

/** The state of one commit, from what the page holds. Only the status the server read from the computer says "done" or "failed". */
export const commitStateOf = ({ callId, isSending, refused, status, statusFailed, timedOut, unreachable }: CommitStateInput): HostCommitState => {
    if (isSending) {
        return { kind: "sending" };
    }

    if (unreachable) {
        return { kind: "unreachable" };
    }

    if (refused !== undefined) {
        return { kind: "refused", ...(refused.reason !== undefined && { reason: refused.reason }) };
    }

    if (callId === undefined) {
        return { kind: "idle" };
    }

    if (status?.state === "done" && status.branch !== undefined && status.sha !== undefined && status.repository !== undefined) {
        return {
            commit: {
                branch: status.branch,
                canOpenPullRequest: status.canOpenPullRequest === true,
                ...(status.connectHost !== undefined && { connectHost: status.connectHost }),
                repository: status.repository,
                sha: status.sha,
            },
            kind: "done",
        };
    }

    if (status?.state === "failed") {
        return {
            kind: "failed",
            ...(status.outcome !== undefined && { outcome: status.outcome }),
            ...(status.reason !== undefined && { reason: status.reason }),
        };
    }

    if (status?.state === "unknown" || statusFailed || timedOut === callId) {
        return { kind: "unknown" };
    }

    return { callId, kind: "running" };
};
