import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/**
 * The prompt that asks a chat's computer agent to commit what it changed in the chat's folder, push it on a new branch
 * and open a pull request. The agent writes the commit message, the branch name and the pull request text itself, and
 * runs with its own tools on the computer, under the approvals the person already set there. The text goes into the
 * composer for the person to read and send; nothing is sent from here.
 */
export const buildCommitPrompt = (i18n: Pick<I18n, "_">): string =>
    i18n._(
        msg`Commit the changes you made in this chat's folder and push them. Work through these steps and stop at the first one that fails.
1. Run git status in the folder. If nothing has changed, say so and stop.
2. Include only the changes this chat made. Leave out other edits in the folder and name the files you left out.
3. If the folder is on the repository's default branch, create a new branch from it, named for the change, and switch to it. If it is on any other branch, stay on that branch. Do not commit on the default branch.
4. Run the project's tests or checks locally and show that they pass before you commit.
5. Commit with a message you write: a short subject in the imperative, then a body that says why the change was made.
6. Push the branch to origin. Do not force-push, and do not skip git hooks or commit signing.
7. If the branch has no open pull request, open one against the default branch, with a title and a description you write. The description says what changed, why, and how it was tested. If the branch already has an open pull request, do not open another one; the push updates it.
8. Reply with the pull request link, the commit SHA, and the checks you ran.`,
    );
