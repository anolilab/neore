/** How long a start waits for the fetch before its worktree. An ordinary one takes one to three seconds; a start that waits much longer looks stuck. */
export const BASE_WAIT_MS = 15_000;
/** How long the fetch itself may go on, for the next chat: many days of a large repository over a slow line. */
export const BASE_FETCH_MS = 2 * 60_000;

/** Why a new worktree starts from the commit this computer has, as the chat says it. No address, branch name or line of git's is in it. */
const REASONS = {
    branch_missing: "the branch is not on the remote",
    diverged: "the remote has newer commits, but the branch here has commits of its own",
    failed: "the branch could not be fetched from the remote",
    incomplete: "the newer commit was fetched, but not all of its files are on this computer",
    no_remote: "the repository has no remote named origin",
    offline: "the remote could not be reached",
    sign_in: "the remote did not accept a sign-in that works without asking you",
    slow: `the fetch did not end within ${String(BASE_WAIT_MS / 1000)} seconds, and goes on for a while for your next chat`,
    stopped: "the fetch was stopped",
    unsupported: "the address of its remote, or the way to sign in there, is not one Neore fetches with",
} as const;

export type BaseReason = keyof typeof REASONS;

/** What the fetch before a new worktree came to: the commit the remote's branch is at, or why there is none. */
export type BaseFetch = { branch: string; commit: string } | { reason: BaseReason };

const SHORT_ID = 10;

/** What a chat that is one of several is told of where its worktree starts, so that they can be compared: it says so also when there is nothing to warn of. */
export const baseNote = (commit: string): string => `Neore: this worktree starts from commit ${commit.slice(0, SHORT_ID)}.`;

/** The line the chat shows. `date` is the day of the commit, where git could say it. */
export const startNote = (reason: BaseReason, commit: string, date: string | undefined): string =>
    `Neore: this worktree starts from commit ${commit.slice(0, SHORT_ID)}${date === undefined ? "" : ` of ${date}`}, as this computer has it: ${REASONS[reason]}.`;
