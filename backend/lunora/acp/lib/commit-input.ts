/**
 * The plain rules of a commit call (`acp_commit`, `device-core/src/acp_commit.rs`, `apps/desktop/src/acp/commit.ts`), kept in step with
 * the computer's own: the backend refuses what the computer would, so a bad request costs no call, and it reads the computer's signed
 * answer as untrusted text.
 */
import type { Doc } from "../../_generated/dataModel";
import { utf8Length } from "../../devices/lib/signing";
import { REFUSAL_PREFIX } from "./calls";
import { parseCloneRepo } from "./clone-repo";

/** The longest commit message, in bytes, and the most files and the longest path (`acp_commit.rs`). */
export const COMMIT_MESSAGE_MAX_BYTES = 4096;
export const COMMIT_PATHS_MAX = 200;
export const COMMIT_PATH_MAX_BYTES = 512;

/** A control character other than tab, line feed and carriage return: refused in a message. */
const CONTROL_IN_MESSAGE = /(?![\t\n\r])[\p{Cc}\p{Cs}]/u;
const CONTROL_ANYWHERE = /[\p{Cc}\p{Cs}\\:]/u;

/** A plan's token as the computer mints it (`commit-plan.ts`): 32 hex digits. */
export const PLAN_TOKEN = /^[0-9a-f]{32}$/u;

/** A relative path of the repository: no escape, no `.git` segment, no pathspec syntax (`acp_commit.rs#paths`). */
const isPlainPath = (path: string): boolean =>
    path !== "" &&
    utf8Length(path) <= COMMIT_PATH_MAX_BYTES &&
    !path.startsWith("/") &&
    !path.startsWith("-") &&
    !CONTROL_ANYWHERE.test(path) &&
    path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".." && segment.toLowerCase() !== ".git");

/** The paths as the computer will take them, or `undefined` when it would refuse any. Paths are kept once each. */
export const checkCommitPaths = (paths: ReadonlyArray<string>): string[] | undefined =>
    paths.length === 0 || paths.length > COMMIT_PATHS_MAX || paths.some((path) => !isPlainPath(path)) ? undefined : [...new Set(paths)];

/** The message and the paths as the computer will take them, or `undefined` when it would refuse either. Paths are kept once each. */
export const checkCommitInput = (input: { message: string; paths: ReadonlyArray<string> }): { message: string; paths: string[] } | undefined => {
    const message = input.message.trimEnd();
    const paths = checkCommitPaths(input.paths);

    if (message.trim() === "" || utf8Length(input.message) > COMMIT_MESSAGE_MAX_BYTES || CONTROL_IN_MESSAGE.test(input.message) || paths === undefined) {
        return undefined;
    }

    return { message, paths };
};

/** The characters git refuses in a branch name, besides control characters and spaces. */
const BRANCH_REFUSED = new Set(["*", ":", "?", "[", "\\", "^", "~"]);

/** Any name git itself accepts for a branch, up to the 200 bytes the computer allows: no control character, space or one of `~^:?*[\\`. */
const isBranchName = (name: string): boolean =>
    name !== "" &&
    name.length <= 200 &&
    [...name].every((character) => (character.codePointAt(0) ?? 0) > 0x20 && character !== "\u{7F}" && !BRANCH_REFUSED.has(character));
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export interface CommitDetail {
    branch: string;
    /** `https://<host>/<owner>/<name>.git` */
    repository: string;
    sha: string;
}

/** What the computer signed back for a commit that was made (`branch<TAB>commit<TAB>address`), judged here as untrusted text. */
export const parseCommitDetail = (output: string | undefined): CommitDetail | undefined => {
    const parts = (output ?? "").split("\t");

    if (parts.length !== 3) {
        return undefined;
    }

    const [branch = "", sha = "", address = ""] = parts;
    const repo = parseCloneRepo(address);

    if (!isBranchName(branch) || branch.startsWith("-") || branch.includes("..") || branch.includes("@{") || !COMMIT_ID.test(sha) || !repo) {
        return undefined;
    }

    return { branch, repository: repo.url, sha };
};

/** Nothing to commit, `A`dded, `M`odified, `D`eleted, staged in `P`art, or `R<index>` renamed from the path at that index. */
const PLAN_STATE = /^(?:[ADMP]|R\d{1,3})?$/u;

export interface CommitPlanDetail {
    states: string[];
    token: string;
}

/** What the computer signed back for a plan (`plan<TAB>token<TAB>states`), judged here as untrusted text. */
export const parsePlanDetail = (output: string | undefined): CommitPlanDetail | undefined => {
    const parts = (output ?? "").split("\t");
    const [marker, token = "", list = ""] = parts;
    const states = list.split(",");

    if (parts.length !== 3 || marker !== "plan" || !PLAN_TOKEN.test(token) || states.length > COMMIT_PATHS_MAX) {
        return undefined;
    }

    const isNamed = states.every((state, index) => {
        const from = state.startsWith("R") ? Number(state.slice(1)) : undefined;

        return PLAN_STATE.test(state) && (from === undefined || (from < states.length && from !== index));
    });

    return isNamed ? { states, token } : undefined;
};

/** The reasons the backend itself ends a queued commit with: at the claim (`claimDeviceCall`), or when a stop finds the computer has not taken it. */
export const COMMIT_OUTDATED_REASON = "the app on that computer is out of date; update it, then try again";
export const COMMIT_LOCKED_REASON = "this chat was locked or removed before the computer took the commit";
export const COMMIT_CANCELLED_REASON = "the commit was cancelled";

/**
 * The only phrases a failed commit shows: the computer signs one of these (`apps/desktop/src/acp/commit-phrases.ts`, `acp_commit.rs`). What else a
 * failed call carries can quote git's output or a local path, so it is never shown, and neither is the call's input.
 */
export const COMMIT_REASONS: ReadonlySet<string> = new Set([
    "a commit has a message",
    "a commit message is plain text",
    "a commit names a folder",
    "a commit names the files it stages",
    "a commit names too many files",
    "a commit runs on this computer, not on a server",
    "a commit stages plain paths inside the repository",
    "a file of this chat is staged in part, and staging it again would replace what was staged",
    "a hook changed what the commit holds, so it was not pushed; the commit stays on this computer",
    "a merge or cherry-pick is in progress; finish or abort it first",
    COMMIT_CANCELLED_REASON,
    COMMIT_LOCKED_REASON,
    COMMIT_OUTDATED_REASON,
    "git could not make the commit (a hook or signing may have refused it)",
    "git could not stage this chat's files",
    "git did not finish in time",
    "git is not installed on this computer",
    "none of this chat's files has a change to commit",
    "not approved on this computer",
    "other files are already staged in this repository",
    "that commit message is too long",
    "that folder is not the top of a git repository",
    "the app restarted before the commit finished, so the commit or the push may or may not have been made",
    "the branch name is not one this app can report",
    "the commit was made here, but the push was refused or failed, and nothing was forced",
    "the files changed since this was proposed, so nothing more was committed",
    "the pairing changed before the commit started, so it was not made",
    "the repository's origin is not an https address this app will push to",
    "the repository does not say which branch is its default, so this app cannot tell",
    "the repository has no commits yet",
    "the repository has no origin to push to",
    "the repository is on no branch; check out a branch first",
    "this branch has commits that are not on a remote yet, and only a commit from this chat is pushed here",
    "this is the default branch; start a branch for this work first",
    "this repository's own git settings are not ones this app will run git under",
]);

const OTHER_COMMIT_REASON = "The computer could not commit and push.";

/**
 * What became of a commit that did not succeed: certainly not made, made on the computer but certainly not pushed, made with nothing saying whether
 * the push arrived, or not known at all. Read by the clients from `getHostCommit`, never worked out from the phrase there.
 */
export type CommitOutcome = "not_made" | "not_pushed" | "push_unknown" | "unknown";

/**
 * The phrases of {@link COMMIT_REASONS} that are not "certainly not made": a push that git says failed may have arrived (a connection can drop
 * after the server took it), and a call that timed out, restarted or was cancelled says nothing either way. Every other phrase is a refusal
 * before the commit was made.
 */
const OUTCOME_OF_REASON: ReadonlyMap<string, Exclude<CommitOutcome, "not_made">> = new Map([
    ["a hook changed what the commit holds, so it was not pushed; the commit stays on this computer", "not_pushed"],
    ["git did not finish in time", "unknown"],
    ["the app restarted before the commit finished, so the commit or the push may or may not have been made", "unknown"],
    ["the commit was made here, but the push was refused or failed, and nothing was forced", "push_unknown"],
    [COMMIT_CANCELLED_REASON, "unknown"],
]);

/** The outcome of a call that did not complete, by the same reading of it as {@link commitReasonOf}. A phrase not on the fixed list, or a call nobody answered, is `unknown`. */
export const commitOutcomeOf = (call: Pick<Doc<"deviceCalls">, "error" | "status">): CommitOutcome => {
    if (call.status === "expired") {
        return "unknown";
    }

    const signed = (call.error ?? "").replace(REFUSAL_PREFIX, "").trim();

    return COMMIT_REASONS.has(signed) ? (OUTCOME_OF_REASON.get(signed) ?? "not_made") : "unknown";
};

/** The phrase to show for a call that did not complete. */
export const commitReasonOf = (call: Pick<Doc<"deviceCalls">, "error" | "status">): string => {
    if (call.status === "expired") {
        return "The computer did not answer.";
    }

    const signed = (call.error ?? "").replace(REFUSAL_PREFIX, "").trim();

    return COMMIT_REASONS.has(signed) ? `${signed.charAt(0).toUpperCase()}${signed.slice(1)}.` : OTHER_COMMIT_REASON;
};
