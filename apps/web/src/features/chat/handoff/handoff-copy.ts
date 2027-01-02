/**
 * The words of taking a chat's work to another computer: the dialog, the menu row and the branch's chip. Every reason has its own line (a `Record` over the
 * closed union, so one added later fails the build until it is worded). A path or git's own text is never shown here.
 */
import type { MessageDescriptor } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";

import useMoveCopy from "@/features/chat/move/move-copy";

import type { HandoffReason, HandoffWhy } from "./handoff-plan";

const reasonLines = (): Record<HandoffReason, MessageDescriptor> => {
    return {
        archived: msg`This chat is archived. Restore it, then try again.`,
        branch_changed: msg`Somebody pushed to the branch after your work was saved, so it was not deleted. Delete it on the remote yourself if you do not need it.`,
        branch_unknown: msg`That computer has no note of pushing this branch, so it cannot tell if it is this chat's. Look on the remote, and delete it there yourself if you do not need it.`,
        busy: msg`Your computer is busy. Try again in a moment.`,
        changed_since: msg`The files in your folder changed since the list was made, so nothing was pushed. Read the list again.`,
        delete_failed: msg`The remote did not delete the branch. Check that git can reach the remote on that computer, then try again.`,
        different_repository: msg`The folder on the other computer is not the same repository, so the files cannot go along.`,
        failed: msg`The files could not be saved. This chat stays where it is. Try again.`,
        fork_running: msg`A fork of this chat is still opening. Try again in a moment.`,
        interrupted: msg`Saving the files was interrupted. This chat stays where it is. Try again.`,
        key_codex_refused: msg`This chat may hold a message an API key sent, so it cannot go to Codex, which reads files on the computer without asking. Choose another agent on that computer.`,
        large_in_commits: msg`A local commit holds a file over 5 MB, or one kept in large file storage. Push your commits yourself, then try again.`,
        locked: msg`This chat is locked. Unlock it, then try again.`,
        moving: msg`This chat is moving, or an earlier list of its files is still being read. Try again in a moment.`,
        no_remote: msg`The folder this chat works in is not a git repository with a remote, or the Neore app on this computer has not reported it yet.`,
        no_room: msg`There is not enough free disk space on your computer to save the files. Free some space, then try again.`,
        not_a_repository: msg`The folder is not a git repository with a commit, so its files cannot go along.`,
        not_found: msg`This chat could not be found.`,
        not_on_remote_yet: msg`The branch is not on the remote, but the push that was cut off may still arrive. Try again in ten minutes.`,
        nothing_to_carry: msg`There is nothing to take along: the folder has no changes, and the remote has every commit.`,
        offline: msg`Your computer is offline. Open Neore on it and try again.`,
        organization: msg`Your organization does not allow this chat to go to another computer.`,
        other_chat_running: msg`Another chat in this folder is working. Try again when it has finished.`,
        outdated: msg`Neore on the computer this chat runs on is out of date. Update it, then try again.`,
        push_failed: msg`The remote did not take the branch. Check that you can push to the repository from your computer, then try again.`,
        push_unknown: msg`The push did not end well, and nobody can say if the branch reached the remote. Check that git on your computer can push to it. This chat stays where it is.`,
        remote_moved: msg`The remote has commits your computer does not have yet. Fetch them with git in that folder, then try again.`,
        remote_unreachable: msg`Git on your computer could not reach the repository's remote. Check that it can, then try again.`,
        remote_unsupported: msg`The repository's remote is not one Neore pushes to. It pushes to GitHub, GitLab, Bitbucket and Codeberg over https or ssh, and to Azure DevOps over https.`,
        replaced: msg`This chat went on with another agent before its files were fetched.`,
        secret_in_commits: msg`A local commit holds something that looks like a credential, in a file, a message or a name, and cannot be pushed without it. Take it out of your commits, or push them yourself, then try again.`,
        session_not_open: msg`The agent has not opened its session, or it has ended. Wait until it is ready, then try again.`,
        switched_off: msg`Taking files to another computer is switched off at the moment. This chat stays where it is.`,
        target_model: msg`The agent on the other computer has not reported the model this chat runs on, so nothing was pushed. Start the agent there once, or change this chat's model, then try again.`,
        target_offline: msg`The other computer is offline. Open Neore on it and try again.`,
        target_outdated: msg`Neore on the other computer cannot fetch the files: it is out of date, or it runs on Windows, where this is not available yet.`,
        target_unavailable: msg`That agent is not available for that folder on the other computer. Approve it in the desktop app there, then try again.`,
        temporary: msg`A temporary chat cannot go to another computer.`,
        timed_out: msg`It took too long. This chat stays where it is. Try again.`,
        too_many_changes: msg`Too many changes to take along: more than 30,000 files or 500 MB in all. Commit and push some, then try again.`,
        turn_running: msg`The agent is working on a message. Wait for it to finish, or stop it, then try again.`,
        unsafe_state: msg`The folder is in the middle of a merge or a rebase, uses a sparse checkout, or has git settings Neore does not run git under.`,
        unsupported: msg`The computer this chat runs on cannot save its files. A server, or a computer paired by code, cannot.`,
        unsupported_platform: msg`Taking files along from a Windows computer is not available yet.`,
        work_running: msg`A commit, a restore or a clone is running on this chat. Try again when it has ended.`,
        worktrees_off: msg`Worktrees are off for that folder. Turn on Worktrees for it under Folder features, in the Neore desktop app on the other computer.`,
    };
};

const whyLines = (): Record<HandoffWhy, MessageDescriptor> => {
    return {
        filtered: msg`Changed by a git filter, such as encryption`,
        hard_linked: msg`Linked to another file`,
        hidden: msg`Hidden from git`,
        ignored: msg`Ignored by git`,
        large_file: msg`Kept in large file storage`,
        looks_secret: msg`Holds text that looks like a secret`,
        nested_repository: msg`Another repository`,
        not_a_file: msg`Not a plain file`,
        secret: msg`Looks like a credential`,
        submodule: msg`A submodule`,
        too_large: msg`Larger than 5 MB`,
    };
};

const useHandoffCopy = () => {
    const { i18n, t } = useLingui();
    const move = useMoveCopy();

    return {
        change: move.change,
        /** What a push takes along, as "7 changed files and 2 local commits". Never called for none of either. */
        carried: (files: number, commits: number): string => {
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            const inFiles = i18n._(msg`${plural(files, { one: "# changed file", other: "# changed files" })}`);
            // eslint-disable-next-line no-restricted-syntax -- as above
            const inCommits = i18n._(msg`${plural(commits, { one: "# local commit", other: "# local commits" })}`);

            if (commits === 0) {
                return inFiles;
            }

            return files === 0 ? inCommits : t`${inFiles} and ${inCommits}`;
        },
        ignoredHeading: (count: number): string =>
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            i18n._(msg`${plural(count, { one: "# ignored item stays on this computer", other: "# ignored items stay on this computer" })}`),
        more: move.more,
        reason: (reason: HandoffReason): string => i18n._(reasonLines()[reason]),
        staysHeading: (count: number): string =>
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            i18n._(msg`${plural(count, { one: "# item stays on this computer", other: "# items stay on this computer" })}`),
        why: (why: HandoffWhy | undefined): string | undefined => (why === undefined ? undefined : i18n._(whyLines()[why])),
    };
};

export default useHandoffCopy;
