import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/**
 * What the computer (or the backend) says when a commit does not go through, as the backend words it (`commitReasonOf`: the fixed phrase,
 * capitalised, with a full stop), each with its translation. A phrase this list does not know is shown as it came.
 */
const REASONS: ReadonlyMap<string, ReturnType<typeof msg>> = new Map([
    ["A commit has a message.", msg`A commit has a message.`],
    ["A commit message is plain text.", msg`A commit message is plain text.`],
    ["A commit names a folder.", msg`A commit names a folder.`],
    ["A commit names the files it stages.", msg`A commit names the files it stages.`],
    ["A commit names too many files.", msg`A commit names too many files.`],
    ["A commit runs on this computer, not on a server.", msg`A commit runs on this computer, not on a server.`],
    ["A commit stages plain paths inside the repository.", msg`A commit stages plain paths inside the repository.`],
    [
        "A file of this chat is staged in part, and staging it again would replace what was staged.",
        msg`A file of this chat is staged in part, and staging it again would replace what was staged.`,
    ],
    [
        "A hook changed what the commit holds, so it was not pushed; the commit stays on this computer.",
        msg`A hook changed what the commit holds, so it was not pushed; the commit stays on this computer.`,
    ],
    ["Git could not make the commit (a hook or signing may have refused it).", msg`Git could not make the commit (a hook or signing may have refused it).`],
    ["Git could not stage this chat's files.", msg`Git could not stage this chat's files.`],
    ["Git did not finish in time.", msg`Git did not finish in time.`],
    ["Git is not installed on this computer.", msg`Git is not installed on this computer.`],
    ["None of this chat's files has a change to commit.", msg`None of this chat's files has a change to commit.`],
    ["Not approved on this computer.", msg`Not approved on this computer.`],
    ["Other files are already staged in this repository.", msg`Other files are already staged in this repository.`],
    ["That commit message is too long.", msg`That commit message is too long.`],
    ["That folder is not the top of a git repository.", msg`That folder is not the top of a git repository.`],
    ["The app on that computer is out of date; update it, then try again.", msg`The app on that computer is out of date; update it, then try again.`],
    [
        "The app restarted before the commit finished, so the commit or the push may or may not have been made.",
        msg`The app restarted before the commit finished, so the commit or the push may or may not have been made.`,
    ],
    ["The branch name is not one this app can report.", msg`The branch name is not one this app can report.`],
    ["The commit was cancelled.", msg`The commit was cancelled.`],
    [
        "The commit was made here, but the push was refused or failed, and nothing was forced.",
        msg`The commit was made here, but the push was refused or failed, and nothing was forced.`,
    ],
    ["The computer could not commit and push.", msg`The computer could not commit and push.`],
    ["The computer did not answer.", msg`The computer did not answer.`],
    ["The pairing changed before the commit started, so it was not made.", msg`The pairing changed before the commit started, so it was not made.`],
    ["The repository's origin is not an https address this app will push to.", msg`The repository's origin is not an https address this app will push to.`],
    [
        "The repository does not say which branch is its default, so this app cannot tell.",
        msg`The repository does not say which branch is its default, so this app cannot tell.`,
    ],
    ["The repository has no commits yet.", msg`The repository has no commits yet.`],
    ["The repository has no origin to push to.", msg`The repository has no origin to push to.`],
    ["The repository is on no branch; check out a branch first.", msg`The repository is on no branch; check out a branch first.`],
    [
        "This branch has commits that are not on a remote yet, and only a commit from this chat is pushed here.",
        msg`This branch has commits that are not on a remote yet, and only a commit from this chat is pushed here.`,
    ],
    ["This chat was locked or removed before the computer took the commit.", msg`This chat was locked or removed before the computer took the commit.`],
    ["This is the default branch; start a branch for this work first.", msg`This is the default branch; start a branch for this work first.`],
    [
        "This repository's own git settings are not ones this app will run git under.",
        msg`This repository's own git settings are not ones this app will run git under.`,
    ],
]);

export const commitReasonText = (i18n: Pick<I18n, "_">, reason: string): string => {
    const known = REASONS.get(reason);

    return known === undefined ? reason : i18n._(known);
};

/** The fixed messages `openCommitPullRequest` answers with, each with its translation. A host's own words (GitHub's) are shown as they came. */
const PULL_REQUEST_MESSAGES: ReadonlyMap<string, ReturnType<typeof msg>> = new Map([
    ["A pull request needs a title.", msg`A pull request needs a title.`],
    [
        "Connect GitHub in Settings to open the pull request. The branch is pushed.",
        msg`Connect GitHub in Settings to open the pull request. The branch is pushed.`,
    ],
    [
        "GitHub could not be reached to open the pull request. The branch is pushed.",
        msg`GitHub could not be reached to open the pull request. The branch is pushed.`,
    ],
    [
        "GitHub needs to be connected again to open the pull request. The branch is pushed.",
        msg`GitHub needs to be connected again to open the pull request. The branch is pushed.`,
    ],
    ["That commit is not one a pull request can be opened for from here.", msg`That commit is not one a pull request can be opened for from here.`],
    [
        "That host's pull requests cannot be opened from here. The branch is pushed.",
        msg`That host's pull requests cannot be opened from here. The branch is pushed.`,
    ],
    ["That repository's address could not be read here. The branch is pushed.", msg`That repository's address could not be read here. The branch is pushed.`],
]);

export const pullRequestMessageText = (i18n: Pick<I18n, "_">, message: string): string => {
    const known = PULL_REQUEST_MESSAGES.get(message);

    return known === undefined ? message : i18n._(known);
};
