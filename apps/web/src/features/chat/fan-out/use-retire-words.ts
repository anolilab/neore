import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { shortCommit, whyOfRetire } from "@neore/client-runtime";

/** How giving up a chat stands, when another one of its message was kept (`getHostSession().retire`). */
type Retire = NonNullable<NonNullable<ReturnOf<typeof api.acp.functions.getHostSession>>["retire"]>;

/** The words for a chat that was given up: in its own chat, in the list of the run, and in the question before. */
export const useRetireWords = () => {
    const { t } = useLingui();

    /** Why its folder stays, or why nothing happens to it. */
    const why = (reason: string | undefined): string =>
        ({
            agent_running: t`Its agent, or a commit, was still running. Try again in a moment.`,
            busy: t`Its computer is busy with this chat. Try again in a moment.`,
            changed: t`Something changed after you were asked, so it was left.`,
            commit_failed: t`Its work could not be committed.`,
            commit_refused: t`The commit was refused: a hook of the repository or signing may have stopped it.`,
            failed: t`The folder could not be checked or removed.`,
            half_removed: t`Removing it stopped halfway. Everything that was committed is on its branch.`,
            hidden_files: t`It holds a file that is hidden from git (skip-worktree or assume-unchanged), so it was not committed.`,
            ignored_files: t`It holds files that git ignores, such as a .env. They are never committed.`,
            in_progress: t`A merge, a rebase or something similar is in progress there.`,
            in_use: t`A program still runs in it, such as a terminal or a development server.`,
            locked: t`This chat is locked.`,
            loose_commits: t`It holds commits that are on no branch.`,
            no_answer: t`The computer did not say how it ended.`,
            not_allowed: t`That computer does not allow it from here any more.`,
            not_enabled: t`Worktrees are switched off for that folder.`,
            not_known_there: t`That computer does not know the folder as one it made for this message.`,
            not_there: t`The folder is not where it was made. It may have been moved.`,
            offline: t`The computer could not be reached.`,
            other_branch: t`It is not on the branch that was made for it.`,
            outdated: t`The Neore app on that computer is too old for this.`,
            own_repository: t`It holds a git repository of its own.`,
            unsaved: t`It holds something that is not committed.`,
        })[whyOfRetire(reason)];

    const place = ({ branch, commit }: Retire): string | undefined => {
        if (branch === undefined || commit === undefined) {
            return undefined;
        }

        const id = shortCommit(commit);

        return t`Its work is committed on the branch ${branch} (${id}).`;
    };

    /** What the chat itself says. */
    const notice = (retire: Retire): string => {
        const { commit, reason, state } = retire;

        if (state === "running") {
            return t`You kept another chat of this message. This one is stopped; its work is being committed and its folder removed.`;
        }

        const where = place(retire);

        if (state === "removed") {
            const gone = t`You kept another chat of this message, so this one's folder was removed.`;

            return [gone, where].filter(Boolean).join(" ");
        }

        const stopped = t`You kept another chat of this message, so this one was stopped.`;

        if (state === "archived") {
            return stopped;
        }

        const id = reason === "loose_commits" && commit !== undefined ? shortCommit(commit) : undefined;

        return [
            stopped,
            t`Its folder was not removed.`,
            id === undefined
                ? why(reason)
                : t`It holds the commit ${id}, which is on no branch. Put a branch on it there to keep it (git branch saved-${id} ${id}).`,
            where,
            state === "left" ? t`Remove it in the Neore window on that computer.` : t`To try again, press Keep this one in the chat you keep.`,
        ]
            .filter(Boolean)
            .join(" ");
    };

    /** One or two words for the list of the run. */
    const label = ({ state }: Retire): string =>
        ({ archived: t`Ended`, left: t`Folder stays`, removed: t`Folder removed`, running: t`Being removed`, stayed: t`Folder stays` })[state];

    return { label, notice, why };
};
