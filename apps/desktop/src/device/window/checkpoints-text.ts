/**
 * What the Checkpoints switch says in the device window. The engine is not connected to coding turns yet, so the words say so plainly: a person
 * who turns the switch on must not believe their turns are being copied or can be rolled back.
 */

/** The label beside the switch. */
export const checkpointsLabel = (on: boolean): string => (on ? " Checkpoints (on, but not recording turns yet)" : " Checkpoints (not recording turns yet)");

/** What the person is asked before checkpoints go on. */
export const checkpointsConfirmation = (folderLabel: string): string =>
    `Checkpoints are not recording agent turns yet. Turning this on only prepares “${folderLabel}”: until a later update connects them, no copy of its files is made before or after a turn, and nothing can be rolled back. `
    + "Once they are connected, copies of the files stay on this computer, in the app's data folder, and are never sent to Neore's servers; files that look like keys or passwords, files over 5 MB and files your ignore rules leave out are not copied. Turn it off, or delete the copies, at any time.";
