import type { ThreadRow } from "@/offline/types";

/** What was done to a chat on this phone, and when the server had taken it. */
export interface ListChange {
    at: number;
    patch: Partial<Pick<ThreadRow, "snoozedUntil" | "snoozePullRequestSince" | "snoozeWake" | "status">>;
}

export type ListChanges = Map<string, ListChange>;

/**
 * The rows with what was done here kept over a read that began before it. Neither a snooze nor a restore moves the chat's own stamp, so
 * only the time of the read tells which is newer. A changed row counts as read when the change was made, so a saved copy of it wins too.
 */
export const withListChanges = (rows: ReadonlyArray<ThreadRow>, changes: ReadonlyMap<string, ListChange>): ThreadRow[] =>
    rows.map((row) => {
        const change = changes.get(row.id);

        return change === undefined || row.syncedAt >= change.at ? row : { ...row, ...change.patch, syncedAt: change.at };
    });

/** Puts chats back into the list where their last activity places them. One the list holds already stays as it is there. */
export const withRowsBack = (rows: ReadonlyArray<ThreadRow>, back: ReadonlyArray<ThreadRow>): ThreadRow[] => {
    const next = [...rows];

    for (const row of back) {
        if (next.some((held) => held.id === row.id)) {
            continue;
        }

        const position = next.findIndex((held) => held.updatedAt < row.updatedAt);

        next.splice(position === -1 ? next.length : position, 0, row);
    }

    return next;
};
