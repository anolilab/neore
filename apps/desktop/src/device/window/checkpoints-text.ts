/**
 * What the Checkpoints switch says in the device window. On, the folder's files are copied before and after each turn of a coding agent that works in it,
 * and a restore from the app puts them back; the words say what is kept and where, and what a restore does not undo.
 */

/** Windows has no checkpoints: no turn is recorded and nothing can be restored there. The window reads it from its own user agent. */
export const checkpointsAvailable = (userAgent: string): boolean => !userAgent.includes("Windows");

const UNAVAILABLE = " Checkpoints (not available on Windows: no copy of the files is made)";

/** The label beside the switch. */
export const checkpointsLabel = (on: boolean, available = true): string => {
    if (!available) {
        return UNAVAILABLE;
    }

    return on ? " Checkpoints (on: turns are recorded)" : " Checkpoints (off)";
};

/** Said under a folder whose latest turn was not copied for its size. It stays until a turn is copied again; the switch stays on. `directory` is one top-level name. */
export const tooLargeNotice = (directory: string | undefined): string => {
    const where = directory === undefined ? "" : ` Most of it is in “${directory}”.`;

    return `↳ The last turn was not copied: this folder holds too many files, or too much, to copy.${where} Add what is not your work (a build or cache folder) to a .gitignore in the folder, and the next turn is copied again.`;
};

/** What the person is asked before checkpoints go on. */
export const checkpointsConfirmation = (folderLabel: string, available = true): string =>
    available
        ? `Turn on checkpoints for “${folderLabel}”? Before and after each turn of a coding agent that works in this folder, a copy of its files is kept on this computer, in the app's data folder; the copies are never sent to Neore's servers, only a random id and a file count are. `
        + "From the app, you can then put the files back to before an earlier prompt, after seeing the exact list of files. A restore does not undo commands the agent ran or a commit it made, and the agent still remembers the later turns. "
        + "Files that look like keys or passwords, files over 5 MB and files your ignore rules leave out are not copied. If a folder is too large to copy, that turn is not copied and this tries again at the next turn: leave the biggest folders out in a .gitignore, or turn it off. You can delete the copies at any time."
        : "Checkpoints are not available on Windows. Nothing would be copied before or after a turn, and no restore would be possible.";
