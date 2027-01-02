/**
 * The words of the restore dialog and the divider. Every phrase the backend can end a restore with, every reason one may not
 * start, and every state a read can answer has its own line here (each a `Record` over the backend's own union, so a phrase
 * added there fails the build until it is worded). Git's own text is never shown: only these fixed lines.
 *
 * Nothing here suggests the agent lost its memory of later turns: a restore is files only, and the agent keeps its memory of the conversation.
 *
 * The lines are `msg` descriptors, translated when read (`useRestoreCopy`): a `t` passed into a helper is not extracted. The
 * tables are functions so that importing this module runs no macro (a test that imports the thread list needs no mock for it).
 */
import type { MessageDescriptor } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";

import type { EndPhrase, PlanRow, StartReason } from "./restore-plan";

/** The phrases that end a restore, one line each. `interrupted` is finished on the computer, never from here. */
const endPhraseLines = (): Record<EndPhrase, MessageDescriptor> => {
    return {
        block_unavailable: msg`This change cannot be undone on its own. Restore the files instead.`,
        checkpoint_gone: msg`The saved state for this turn is gone.`,
        failed: msg`The restore did not run. Try again.`,
        folder_changed: msg`The folder changed since the list was made. Check again.`,
        git_missing: msg`Git was not found on your computer, so files cannot be restored.`,
        interrupted: msg`A restore of this chat was interrupted. Finish this on your computer.`,
        no_answer: msg`Your computer did not answer. Check that the desktop app is open, then try again.`,
        not_enabled: msg`File checkpoints are not turned on for this folder.`,
        outside_folder: msg`A path lies outside the shared folder, so the restore was refused.`,
        partly_restored: msg`Files partly restored to before this message`,
        restored: msg`Files restored to before this message`,
        session_running: msg`Another session of this folder is running. Stop it, then try again.`,
        too_many: msg`Too many files changed to list here (more than 200).`,
    };
};

/** Why a restore was not started, one line each. */
const startReasonLines = (): Record<StartReason, MessageDescriptor> => {
    return {
        busy: msg`A turn, a commit or another restore is running on this chat. Try again when it ends.`,
        ended: msg`This coding session has ended.`,
        expired: msg`The saved state for this turn has expired.`,
        invalid: msg`That request was not valid. Close this and try again.`,
        moving: msg`This chat is moving to its worktree. Try again in a moment.`,
        moved: msg`This chat now runs in another folder or on another computer than the saved state, so it cannot be restored here.`,
        no_checkpoint: msg`There is no saved state for this turn.`,
        not_recorded: msg`The files were not recorded before this turn.`,
        offline: msg`Your computer is offline.`,
        outdated: msg`The desktop app on your computer is too old for this. Update it, then try again.`,
        unpaired: msg`This chat's computer cannot restore files from here.`,
    };
};

/** What a row's operation does to its file. */
const opLines = (): Record<PlanRow["op"], MessageDescriptor> => {
    return {
        delete: msg`Delete`,
        recreate: msg`Recreate`,
        restore: msg`Overwrite`,
    };
};

/** The restore dialog's and divider's words, in the viewer's language. */
const useRestoreCopy = () => {
    const { i18n, t } = useLingui();
    // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
    const restoredCount = (restored: number): string => t`${plural(restored, { one: "# file restored", other: "# files restored" })}`;
    // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
    const skippedCount = (skipped: number): string => t`${plural(skipped, { one: "# file skipped", other: "# files skipped" })}`;

    return {
        /** One fixed notice, shown once: the agent keeps its memory of the chat. */
        agentMemory: t`The agent still remembers the whole conversation, including the later turns. Your next message tells it that files were restored.`,
        conflict: t`On disk, but in no saved state`,
        /** The counts of a finished restore: files put back, and files left as they were when any were. */
        counts: (counts: { restored: number; skipped: number }): string =>
            counts.skipped > 0 ? [restoredCount(counts.restored), skippedCount(counts.skipped)].join(", ") : restoredCount(counts.restored),
        edited: t`Changed since this turn`,
        endPhrase: (phrase: EndPhrase): string => i18n._(endPhraseLines()[phrase]),
        /** One fixed sentence, shown before the buttons: a restore is files only. */
        filesOnly: t`Restoring puts files back. Commands the agent ran are not undone, and a commit the agent made stays.`,
        /** A list that is no longer there (read once and cleared, or never made). */
        listUnavailable: t`The list is not available any more. Try again.`,
        op: (op: PlanRow["op"]): string => i18n._(opLines()[op]),
        /** An apply whose answer cannot be read. */
        resultUnavailable: t`The result is not available. Check your files before trying again.`,
        startReason: (reason: StartReason): string => i18n._(startReasonLines()[reason]),
    };
};

export default useRestoreCopy;
