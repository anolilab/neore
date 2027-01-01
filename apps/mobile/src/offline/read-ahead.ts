import { memberStateOf } from "@/chat/collections/status";

import type { ScopedCache } from "./cache";
import { MAX_THREADS_WITH_MESSAGES } from "./cache";
import { isInFlight } from "./labels";
import type { MessageReadGate } from "./message-read";
import { createMessageReadGate, readThreadMessages } from "./message-read";
import type { MessageRow, ThreadRow } from "./types";

/** Chats read ahead per list read. */
export const READ_AHEAD_MAX = 3;

/** How far down the list a chat may sit to be read ahead: well inside the chats the cache keeps messages for. */
export const READ_AHEAD_WINDOW = Math.min(10, MAX_THREADS_WITH_MESSAGES);

interface NetworkReport {
    isConnected?: boolean;
    type?: string;
}

/**
 * Whether a read nobody asked for may use this network. The phone can tell Wi-Fi and Ethernet from the rest, and nothing more: a
 * metered Wi-Fi (a hotspot) and the system's data saver are not visible, so only those two count.
 */
export const canReadOnNetwork = ({ isConnected, type }: NetworkReport): boolean => isConnected === true && (type === "WIFI" || type === "ETHERNET");

/** When the chat last changed, by the server's clock: a reply it finished, or any other change to it. */
const versionOf = (row: ThreadRow): number => Math.max(row.updatedAt, row.lastReplyAt ?? 0);

/**
 * The chats worth reading ahead, most recent first: those near the top of what a live read of the list brought that are finished,
 * unread and not waiting for anybody. Nothing here is a running reply, a locked chat, an archived or a snoozed one.
 */
export const chooseReadAhead = (rows: ReadonlyArray<ThreadRow>, { listReadAt, now }: { listReadAt: number; now: number }): ThreadRow[] =>
    rows
        .filter((row) => row.syncedAt >= listReadAt && row.isLocked !== true && row.status !== "archived")
        .toSorted((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1))
        .slice(0, READ_AHEAD_WINDOW)
        .filter((row) => !isInFlight(row.status) && memberStateOf(row, now) === "unread");

interface SavedCopy {
    ids: ReadonlySet<string>;
    newestSyncedAt: number | undefined;
}

const savedCopyOf = async (cache: ScopedCache, threadId: string): Promise<SavedCopy> => {
    const rows = await cache.loadMessages(threadId);

    return { ids: new Set(rows.map((row) => row.id)), newestSyncedAt: rows.length === 0 ? undefined : Math.max(...rows.map((row) => row.syncedAt)) };
};

/**
 * A page joins the saved copy when it is the first one, or holds a message the copy has: then nothing between them is missing. A page
 * that does not reach the copy would be shown beside it with no mark of what lies between, which only the chat screen's own read marks.
 */
const isReachedBy = (saved: SavedCopy, rows: ReadonlyArray<MessageRow>): boolean => saved.ids.size === 0 || rows.some((row) => saved.ids.has(row.id));

export interface ReadAheadDependencies {
    cache: ScopedCache | undefined;
    /** Whether a read may start now: the app is in front, a person is signed in, the phone is online on a network that may be used. */
    canRead: () => boolean | Promise<boolean>;
    /** The chat screen's read of the newest page; `startedAt` stamps its rows. */
    fetchRows: (threadId: string, startedAt: number) => Promise<{ olderCursor: string | null; rows: MessageRow[] }>;
    /** Whether the chat is refused (deleted, locked, in the trash), as the chat screen asks. */
    isRefused?: (threadId: string) => boolean;
    now?: () => number;
    /** The server refused the chat: called before its saved copy is dropped. */
    onRefusal?: (threadId: string) => void;
    /** The saved copy of a refused chat is dropped: what else the phone holds of it goes too. */
    onRefused?: (threadId: string) => void;
}

export interface ReadAhead {
    /** After a live read of the list that began at `listReadAt`: reads the newest page of a few chats and saves it. Ends when the pass does. */
    afterListRead: (rows: ReadonlyArray<ThreadRow>, listReadAt: number) => Promise<void>;
    /** A person acts: the read in flight is dropped (its answer saves nothing) and no other starts. */
    giveWay: () => void;
    /** Sign-out or another account: as `giveWay`, for good. */
    stop: () => void;
}

/**
 * Reads the newest page of a few finished, unread chats after the list was read, through the chat screen's own read and save
 * (`readThreadMessages`), so the rules of the offline copy hold. One chat at a time, at most {@link READ_AHEAD_MAX} per list read.
 * Nothing here marks a chat as read: `getThreadUIMessages` is a plain query, and the mark is the chat screen's own write.
 * A failure ends the pass and is not tried again until the next list read.
 */
export const createReadAhead = (dependencies: ReadAheadDependencies): ReadAhead => {
    const { cache, canRead, fetchRows, isRefused, now = Date.now, onRefusal, onRefused } = dependencies;
    const gate: MessageReadGate = createMessageReadGate();
    /** The version of each chat whose newest page was read here, so a list read of the same content reads nothing again. */
    const handled = new Map<string, number>();
    let turn = 0;
    let isRunning = false;
    let isStopped = false;

    /** What one chat came to: a request was made ("read"), none was needed ("skipped"), or the pass ends here ("stop"). */
    const readOne = async (row: ThreadRow, current: number): Promise<"read" | "skipped" | "stop"> => {
        if (cache === undefined || isRefused?.(row.id) === true) {
            return "skipped";
        }

        const version = versionOf(row);
        const saved = await savedCopyOf(cache, row.id);

        if (current !== turn) {
            return "stop";
        }

        if (saved.newestSyncedAt !== undefined && saved.newestSyncedAt >= version) {
            handled.set(row.id, version);

            return "skipped";
        }

        const result = await readThreadMessages({
            cache,
            fetchRows: async (startedAt) => await fetchRows(row.id, startedAt),
            gate,
            isRefused: () => isRefused?.(row.id) === true,
            mayKeep: (rows) => isReachedBy(saved, rows),
            now,
            onRefusal: () => onRefusal?.(row.id),
            threadId: row.id,
        });

        if (current !== turn) {
            return "stop";
        }

        if (result.kind === "refused") {
            handled.set(row.id, version);
            onRefused?.(row.id);

            return "read";
        }

        if (result.kind === "rows") {
            handled.set(row.id, version);

            return "read";
        }

        // A lost connection or a failed read: the next list read tries again, not this pass.
        return "stop";
    };

    const afterListRead = async (rows: ReadonlyArray<ThreadRow>, listReadAt: number): Promise<void> => {
        if (isRunning || isStopped || cache === undefined) {
            return;
        }

        const chosen = chooseReadAhead(rows, { listReadAt, now: now() }).filter((row) => (handled.get(row.id) ?? -1) < versionOf(row));

        if (chosen.length === 0) {
            return;
        }

        turn += 1;

        const current = turn;

        isRunning = true;

        try {
            let requests = 0;

            for (const row of chosen) {
                if (current !== turn || requests >= READ_AHEAD_MAX) {
                    break;
                }

                // eslint-disable-next-line no-await-in-loop -- one chat at a time
                const mayRead = await canRead();

                if (!mayRead || current !== turn) {
                    break;
                }

                // eslint-disable-next-line no-await-in-loop -- one chat at a time
                const outcome = await readOne(row, current);

                if (outcome === "stop") {
                    break;
                }

                if (outcome === "read") {
                    requests += 1;
                }
            }
        } finally {
            isRunning = false;
        }
    };

    return {
        afterListRead,
        giveWay: () => {
            turn += 1;
            gate.invalidate();
        },
        stop: () => {
            isStopped = true;
            turn += 1;
            gate.invalidate();
            handled.clear();
        },
    };
};
