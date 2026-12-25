import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/**
 * The prompt that asks a chat's computer agent to commit what it changed, push it and open a pull request. The agent
 * writes the commit message, the branch name and the pull request text itself, and runs with its own tools on the
 * computer, under the approvals the person already set there. The text goes into the composer for the person to read and
 * send; nothing is sent from here.
 *
 * The folder can be shared with another chat or with the person, and a cloned repository sits in a folder inside it. So
 * the prompt has the agent find the repository its own changes are in, check where a push goes and which commits it carries,
 * and stop and ask whenever it cannot tell which branch, pull request, commit or edit belongs to this chat, instead of
 * committing to someone else's work.
 */
export const buildCommitPrompt = (i18n: Pick<I18n, "_">, requestNoun: string): string =>
    i18n._(
        msg`Commit the changes you made in this chat and push them. Work through these steps and stop at the first one that fails or that you cannot do with certainty.
1. Find the repository your changes are in: this chat's folder, or the folder you cloned in this chat. Run git status there, and list any commits not yet pushed. If nothing has changed and no commit of this chat is waiting to be pushed, go to step 7, but only on a branch this chat created or whose ${requestNoun} it opened; if you cannot tell, stop and ask me. In that case only, if the branch already has an open ${requestNoun}, give its link and stop.
2. Include only the changes this chat made. Leave out other edits and name the files you left out. If a file also holds changes you did not make and you cannot separate them, stop and ask me before you commit it.
3. If the repository is on its default branch, create a new branch from it, named for the change, and switch to it. If it is on any other branch, stay on it only when this chat created that branch, or when its open ${requestNoun} is one this chat opened. If you cannot tell whose branch it is, stop and ask me which branch to use. Do not commit on the default branch.
4. Run the project's tests or checks locally and show that they pass before you commit. They run on the folder as it is, so if a file you left out could change the result, say so instead of reporting a pass.
5. Commit with a message you write: a short subject in the imperative, then a body that says why the change was made. If this chat's changes are already committed, skip this step.
6. Before you push, check where the push goes and what it carries. Find the repository this chat is meant to publish to, and confirm that the branch's effective push destination is exactly that one, without printing a URL that may hold credentials. Check that no push mapping sends a branch of the same name to another branch. List the commits the push would publish and the commits a ${requestNoun} would add to its base branch (the default branch unless the branch's open ${requestNoun} has another). If a destination is unexpected or there is more than one, or a commit is not this chat's or you cannot tell, stop and ask me. Do not rewrite shared history to remove one. Then push the branch, under its own name, to the destination you checked, without following tags. Do not force-push, and do not skip git hooks or commit signing.
7. If the branch has no open ${requestNoun}, open one against the default branch, with a title and a description you write. The description says what changed, why, and how it was tested. If the branch already has an open ${requestNoun}, do not open another one; the push updates it.
8. Reply with the ${requestNoun} link, the commit SHA, and the checks you ran.`,
    );
