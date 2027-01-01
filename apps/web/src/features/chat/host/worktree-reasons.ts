import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/**
 * What the backend keeps when a thread's worktree could not be made (`WORKTREE_REASONS` in `backend/lunora/acp/lib/worktree.ts`: a fixed
 * phrase, never a path or git's own line), each with its translation. A phrase this list does not know is shown as the generic one.
 */
const REASONS: ReadonlyMap<string, ReturnType<typeof msg>> = new Map([
    [
        "a second folder of this worktree, ending in .undo, is beside it and holds work",
        msg`A second folder of this worktree, ending in .undo, is beside it on your computer and holds work. Move that folder somewhere else, then try again.`,
    ],
    ["a start's worktree is not valid", msg`This chat's worktree was not valid, so nothing was started.`],
    ["a worktree folder with this name already exists", msg`A worktree folder with this name already exists.`],
    ["git could not make or read the worktree", msg`Git could not make or read the worktree.`],
    ["git could not remove the worktree", msg`Git could not remove the worktree.`],
    ["git did not finish in time", msg`Git did not finish in time.`],
    ["git is not installed on this computer", msg`Git is not installed on this computer.`],
    ["no free branch name was left for this worktree", msg`No free branch name was left for this worktree.`],
    [
        "that folder is not a git repository with a commit",
        msg`That folder is not a git repository with a commit, so there is no worktree to work in. The agent was not started.`,
    ],
    ["that folder is not a worktree of this repository", msg`That folder is not a worktree of this repository.`],
    ["that folder is not the repository the work was saved from", msg`The folder on that computer is not the repository this chat's work was saved from.`],
    ["that folder is not the top of a plain git repository", msg`That folder is not the top of a plain git repository.`],
    ["that worktree belongs to another thread", msg`That worktree belongs to another chat.`],
    ["the branch prefix is not one this app can use", msg`The branch prefix is not one this app can use.`],
    ["the folder for worktrees could not be made", msg`The folder for worktrees could not be made.`],
    ["the folder for worktrees is not one this app made", msg`The folder for worktrees is not one this app made.`],
    ["the folder next to the repository is not writable", msg`The folder next to the repository is not writable.`],
    ["the handoff branch is not on the remote", msg`The branch with this chat's work is not on the remote any more.`],
    [
        "the handoff branch no longer holds the work that was saved",
        msg`Somebody pushed to the branch with this chat's work after it was saved, so it was not checked out.`,
    ],
    ["there is not enough free disk space for another worktree", msg`There is not enough free disk space for another worktree.`],
    ["the repository has no remote to fetch the saved work from", msg`The repository on that computer has no remote to fetch this chat's work from.`],
    [
        "the saved work could not be fetched from the remote",
        msg`That computer could not fetch this chat's work from the remote. Check that git can reach the remote there, then try again.`,
    ],
    ["the shared folder is not available on this computer", msg`The shared folder is not available on this computer.`],
    ["the size of the repository could not be read", msg`The size of the repository could not be read.`],
    ["the worktree's path would be too long", msg`The worktree's path would be too long.`],
    ["the worktree could not be made", msg`The worktree could not be made.`],
    ["the worktree id is not one this app makes", msg`The worktree id is not one this app makes.`],
    ["the worktree step was cancelled", msg`The worktree step was cancelled.`],
    ["this folder already has as many worktrees as this app keeps", msg`This folder already has as many worktrees as this app keeps.`],
    [
        "this repository's own git settings are not ones this app will run git under",
        msg`This repository's own git settings are not ones this app will run git under.`,
    ],
    ["this thread's branch is checked out in another folder", msg`This chat's branch is checked out in another folder.`],
    [
        "this thread works in the folder itself, not in a worktree",
        msg`This chat works in the folder itself, not in a worktree. The folder is not a git repository with a commit.`,
    ],
    ["too many worktrees; remove one first", msg`There are too many worktrees; remove one first.`],
    ["worktrees are not available on a server", msg`Worktrees are not available on a server.`],
    ["worktrees are off for that folder", msg`Worktrees are off for that folder.`],
]);

/** The phrases this list translates, so a test can pin them to the backend's. */
export const TRANSLATED_WORKTREE_PHRASES: ReadonlyArray<string> = [...REASONS.keys()];

/** The reason the backend recorded, in the person's language; the generic sentence for one that is not on the list. */
export const worktreeReasonText = (i18n: Pick<I18n, "_">, reason: string | undefined): string => {
    const known = reason === undefined ? undefined : REASONS.get(reason);

    return i18n._(known ?? REASONS.get("the worktree could not be made")!);
};

/** The reason that means the folder's own switch is off on the computer: the person is told where to turn it on. */
export const WORKTREES_OFF_REASON = "worktrees are off for that folder";
