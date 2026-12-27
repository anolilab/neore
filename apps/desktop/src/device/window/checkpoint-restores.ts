/**
 * The rows under a folder's checkpoints for a restore the app stopped in: what each says and which buttons it offers, as plain data, so the words and
 * the choices are tested without a page. A row names a restore by its id and a worktree by its branch; only a record that cannot be read names its file.
 */
import type { InterruptedRestore, ResumeAction } from "../checkpoint-resume";

export interface RestoreRow {
    actions: { action: ResumeAction; ariaLabel: string; text: string }[];
    label: string;
    restoreId: string;
    worktreeId?: string;
}

/** The rows for one folder's interrupted restores: none when nothing is interrupted, so the buttons are there only while there is something to finish or undo. */
export const restoreRows = (entries: ReadonlyArray<InterruptedRestore> | undefined, branchOf: (worktreeId: string) => string | undefined): RestoreRow[] =>
    (entries ?? []).map((entry) => {
        const branch = entry.worktreeId === undefined ? undefined : branchOf(entry.worktreeId);
        const where = branch === undefined ? "" : ` on ${branch}`;

        if (entry.file !== undefined) {
            return {
                actions: [{ action: "remove", ariaLabel: `Remove the restore record${where} that cannot be read`, text: "Remove it" }],
                label: `↳ The restore record${where} in ${entry.file} cannot be read. New restores and clean-up of old checkpoints wait until it is removed.`,
                restoreId: entry.restoreId,
                ...(entry.worktreeId !== undefined && { worktreeId: entry.worktreeId }),
            };
        }

        return {
            actions: [
                { action: "finish", ariaLabel: `Finish the restore${where} that the app stopped in`, text: "Finish restore" },
                // The restore an undo was cut short in is finished, never undone in turn.
                ...(entry.undoable ? [{ action: "undo" as const, ariaLabel: `Undo the restore${where} that the app stopped in`, text: "Undo restore" }] : []),
            ],
            label: `↳ A restore${where} was stopped half-way. New restores wait until it is finished or undone.`,
            restoreId: entry.restoreId,
            ...(entry.worktreeId !== undefined && { worktreeId: entry.worktreeId }),
        };
    });

/**
 * A refresh whose answer is used only if no newer refresh was started meanwhile. Overlapping reads can finish out of order; the one started last
 * is the newer observation, so an older answer that arrives after it (and would draw a row the person has since finished) is dropped.
 */
export const newestOnly = <Value>(read: () => Promise<Value>, apply: (value: Value) => void): (() => Promise<void>) => {
    let latest = 0;

    return async () => {
        latest += 1;

        const mine = latest;
        const value = await read();

        if (mine === latest) {
            apply(value);
        }
    };
};
