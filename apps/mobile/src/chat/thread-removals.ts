import type { ThreadRow } from "@/offline/types";

/** The list shows the active chats: the server sends archived ones too, and a copy saved earlier may hold some. */
export const isListed = (thread: ThreadRow): boolean => thread.status !== "archived";

/**
 * Splits the rows of a list read by the chats removed on this screen (`removedAt`: when each went). A read that started before a
 * removal saw the chat while it was still there, so its row is not shown; `removed` names those rows so their saved copies can
 * be dropped again, since the read was saved before the screen saw it.
 */
export const splitRemoved = (rows: ThreadRow[], removedAt: ReadonlyMap<string, number>): { removed: string[]; shown: ThreadRow[] } => {
    const shown: ThreadRow[] = [];
    const removed: string[] = [];

    for (const row of rows) {
        if ((removedAt.get(row.id) ?? 0) <= row.syncedAt) {
            shown.push(row);
        } else {
            removed.push(row.id);
        }
    }

    return { removed, shown };
};

/** Notes that the chats were removed now, so a read that started earlier does not bring them back. */
export const markRemoved = (removedAt: Map<string, number>, ids: Iterable<string>): void => {
    const now = Date.now();

    for (const id of ids) {
        removedAt.set(id, now);
    }
};
