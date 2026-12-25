/**
 * The words of the move dialog, the menu row, the composer notice and the thread's note. Every reason has its own line (a `Record` over the
 * closed union, so a reason added later fails the build until it is worded), and each says what to do. A path or git's own text is never shown here.
 *
 * Lines are `msg` descriptors read when needed (`useMoveCopy`): a `t` passed into a helper is not extracted. The table is a function so that
 * importing this module runs no macro.
 */
import type { MessageDescriptor } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";

import type { MoveChange, MoveReason, MoveWhy } from "./move-plan";

const reasonLines = (): Record<MoveReason, MessageDescriptor> => {
    return {
        already_in_worktree: msg`This chat already works in its own worktree.`,
        archived: msg`This chat is archived. Restore it, then try again.`,
        busy: msg`Your computer is busy. Try again in a moment.`,
        changed_since: msg`The files in your folder changed since the list was made. Read the list again.`,
        failed: msg`The move did not finish. This chat stays in the project folder. Try again.`,
        fork_running: msg`A fork of this chat is still opening. Try again in a moment.`,
        interrupted: msg`The move was interrupted. This chat stays in the project folder. Try again.`,
        locked: msg`This chat is locked. Unlock it, then try again.`,
        moving: msg`This chat is moving to its worktree. Try again in a moment.`,
        no_room: msg`There is not enough free disk space on your computer for the worktree and the copies. Free some space, then try again.`,
        not_a_repository: msg`This folder is not a git repository with a commit, so it cannot get a worktree.`,
        not_enabled: msg`Worktrees are off for this folder. Turn on Worktrees for it under Folder features, in the Neore desktop app on that computer.`,
        not_found: msg`This chat could not be found.`,
        offline: msg`Your computer is offline. Open Neore on it and try again.`,
        organization: msg`Your organization does not allow this chat to move.`,
        other_chat_running: msg`Another chat in this folder is working. Try again when it has finished.`,
        outdated: msg`Neore on your computer is out of date. Update it, then try again.`,
        session_not_open: msg`The agent has not opened its session, or it has ended. Wait until it is ready, then try again.`,
        temporary: msg`A temporary chat cannot move to a worktree.`,
        timed_out: msg`The move took too long. This chat stays in the project folder. Try again.`,
        too_many_changes: msg`Too many changes to move: more than 5,000 files, 1 GiB in all, or one file over 100 MiB. Commit or remove some, then try again.`,
        too_many_worktrees: msg`This folder already has as many worktrees as Neore keeps. Remove one, then try again.`,
        turn_running: msg`The agent is working on a message. Wait for it to finish, or stop it, then try again.`,
        unsafe_state: msg`The folder is in the middle of a merge, rebase, cherry-pick, revert or bisect, or uses a sparse checkout. Finish or leave that, then try again.`,
        unsupported: msg`This computer cannot move a chat to a worktree. A server, or a computer paired by code, cannot.`,
        unsupported_platform: msg`Moving a chat to a worktree is not available on Windows yet.`,
        work_running: msg`A commit, a restore or a clone is running on this chat. Try again when it has ended.`,
    };
};

/** What went wrong, as the end of "This chat could not move and stays in the project folder." Never an instruction that only fits the dialog. */
const failureLines = (): Record<MoveReason, MessageDescriptor> => {
    return {
        already_in_worktree: msg`It already works in its own worktree.`,
        archived: msg`The chat is archived.`,
        busy: msg`Your computer was busy.`,
        changed_since: msg`Files in the folder changed while they were being copied.`,
        failed: msg`The move did not finish.`,
        fork_running: msg`A fork of this chat was still opening.`,
        interrupted: msg`The move was interrupted.`,
        locked: msg`The chat is locked.`,
        moving: msg`Another move was already under way.`,
        no_room: msg`There was not enough free disk space on your computer.`,
        not_a_repository: msg`The folder is not a git repository with a commit.`,
        not_enabled: msg`Worktrees are off for this folder.`,
        not_found: msg`The chat could not be found.`,
        offline: msg`Your computer went offline.`,
        organization: msg`Your organization does not allow it.`,
        other_chat_running: msg`Another chat in this folder was working.`,
        outdated: msg`Neore on your computer is out of date.`,
        session_not_open: msg`The agent had not opened its session.`,
        temporary: msg`A temporary chat cannot move.`,
        timed_out: msg`The move took too long.`,
        too_many_changes: msg`There were too many changes to move.`,
        too_many_worktrees: msg`The folder already has as many worktrees as Neore keeps.`,
        turn_running: msg`The agent was working on a message.`,
        unsafe_state: msg`The folder was in the middle of a merge, rebase or similar.`,
        unsupported: msg`This computer cannot move a chat to a worktree.`,
        unsupported_platform: msg`Moving a chat to a worktree is not available on Windows yet.`,
        work_running: msg`A commit, a restore or a clone was running on this chat.`,
    };
};

const changeLines = (): Record<MoveChange, MessageDescriptor> => {
    return { changed: msg`Changed`, deleted: msg`Deleted`, new: msg`New` };
};

const whyLines = (): Record<MoveWhy, MessageDescriptor> => {
    return {
        hard_linked: msg`Linked to another file`,
        hidden: msg`Hidden from git`,
        ignored: msg`Ignored by git`,
        nested_repository: msg`Another repository`,
        not_a_file: msg`Not a plain file`,
        secret: msg`Looks like a credential`,
        submodule: msg`A submodule`,
    };
};

const useMoveCopy = () => {
    const { i18n, t } = useLingui();

    return {
        change: (change: MoveChange): string => i18n._(changeLines()[change]),
        /** The heading over the changes that are carried over. */
        changesHeading: (count: number): string =>
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            t`${plural(count, { one: "# change is carried over to the worktree", other: "# changes are carried over to the worktree" })}`,
        /** What the dialog says while the changes are copied. */
        copying: (count: number): string =>
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            t`${plural(count, { one: "Copying # change to the new worktree…", other: "Copying # changes to the new worktree…" })}`,
        /** The note's line for a move that worked: how many changes were carried over. */
        copiedNote: (branch: string | undefined, copied: number | undefined): string => {
            if (branch === undefined) {
                return t`Moved to its own worktree.`;
            }

            if (copied === undefined) {
                return t`Moved to its own worktree on ${branch}.`;
            }

            if (copied === 0) {
                return t`Moved to its own worktree on ${branch}. No changes were carried over.`;
            }

            return t`Moved to its own worktree on ${branch}. ${plural(copied, { one: "# change was carried over.", other: "# changes were carried over." })} Your project folder stays as it is.`;
        },
        /** The composer's and the dialog's line for a move that failed: the fixed sentence, the reason, and the worktree left behind. */
        failedLine: (reason: MoveReason, branch: string | undefined): string => {
            const why = i18n._(failureLines()[reason]);

            return branch === undefined
                ? t`This chat could not move and stays in the project folder. ${why}`
                : t`This chat could not move and stays in the project folder. ${why} The worktree it made is still there, on ${branch}.`;
        },
        /** The note's line for a move that failed. */
        failedNote: (branch: string | undefined): string =>
            branch === undefined
                ? t`This chat could not move and stays in the project folder.`
                : t`This chat could not move and stays in the project folder. The worktree it made is still there, on ${branch}.`,
        /** The heading over the closed group of ignored items. */
        ignoredHeading: (count: number): string =>
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            t`${plural(count, { one: "# ignored item stays in the project folder", other: "# ignored items stay in the project folder" })}`,
        /** The count of items a group lists no row for, as "and 12 more". */
        more: (count: number): string =>
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            t`${plural(count, { one: "and # more", other: "and # more" })}`,
        /** What the planning refusal `moving` means when no move runs: an earlier list of this chat is still open. */
        planStillOpen: t`An earlier list of this chat's changes is still being read. Try again in a moment.`,
        reason: (reason: MoveReason): string => i18n._(reasonLines()[reason]),
        runningCommands: (count: number): string =>
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            t`${plural(count, { one: "# running command will stop.", other: "# running commands will stop." })}`,
        /** The items that stay and that the computer did not list: one line, since they cannot be told apart. */
        unlisted: (count: number): string =>
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            t`${plural(count, { one: "# more item stays in the project folder, but is not listed here.", other: "# more items stay in the project folder, but are not listed here." })}`,
        /** The heading over what stays in the project folder and matters. */
        staysHeading: (count: number): string =>
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            t`${plural(count, { one: "# item stays in the project folder", other: "# items stay in the project folder" })}`,
        unnamed: (count: number): string =>
            // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
            t`${plural(count, { one: "# more item stays: its name cannot be shown.", other: "# more items stay: their names cannot be shown." })}`,
        why: (why: MoveWhy | undefined): string | undefined => (why === undefined ? undefined : i18n._(whyLines()[why])),
    };
};

export default useMoveCopy;
