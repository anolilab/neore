import { isForbiddenError } from "@lunora/react";

import { errorCode } from "@/features/chat/guest-links/error-code";

/** One chat someone else shared with the caller, as either list returns it (`backend/lunora/agent/shared-lists.ts`). */
export interface SharedThreadRow {
    lastActivityAt?: number;
    owner: { image?: string; name: string };
    ownerId: string;
    permission: "admin" | "read" | "write";
    threadId: string;
    title?: string;
    via: "invite" | "organization";
}

/** What either list answers for one page. */
export interface SharedThreadPage {
    continueCursor: string | null;
    isDone: boolean;
    page: ReadonlyArray<SharedThreadRow>;
}

/** A guard against a backend that never says it is done: 50 rows a page, so this reads a thousand chats at most. */
export const MAX_SHARED_PAGES = 20;

/** What a list read gathered, and whether it stopped at the cap with more to read: a capped list is never presented as complete. */
export interface SharedRead {
    incomplete: boolean;
    rows: SharedThreadRow[];
}

/** Every row of a paged list: follows `continueCursor` until `isDone`, a missing or repeated cursor, or the page cap. A page can be short; a list that stops before `isDone` is `incomplete`. */
export const readAllPages = async (readPage: (cursor: string | null) => Promise<SharedThreadPage>): Promise<SharedRead> => {
    const rows: SharedThreadRow[] = [];
    const seen = new Set<string | null>();
    let cursor: string | null = null;

    for (let page = 0; page < MAX_SHARED_PAGES; page += 1) {
        seen.add(cursor);
        // Each page depends on the cursor the one before returned.

        const answer: SharedThreadPage = await readPage(cursor);

        rows.push(...answer.page);

        if (answer.isDone) {
            return { incomplete: false, rows };
        }

        // Not done, but no new place to read from: the list was cut off, not finished.
        if (answer.continueCursor === null || seen.has(answer.continueCursor)) {
            return { incomplete: true, rows };
        }

        cursor = answer.continueCursor;
    }

    return { incomplete: true, rows };
};

/**
 * One row per chat, newest activity first, rows with no activity time last. A chat can come from both lists, or twice from one (a
 * re-share leaves the earlier row until the sweep): the invite row wins, as it may give write access, then the first row of a list.
 */
export const mergeSharedThreads = (invites: ReadonlyArray<SharedThreadRow>, organization: ReadonlyArray<SharedThreadRow>): SharedThreadRow[] => {
    const byThread = new Map<string, SharedThreadRow>();

    for (const row of [...invites, ...organization]) {
        if (!byThread.has(row.threadId)) {
            byThread.set(row.threadId, row);
        }
    }

    return [...byThread.values()].toSorted((left, right) => {
        const difference = (right.lastActivityAt ?? -Infinity) - (left.lastActivityAt ?? -Infinity);

        // Two rows with no time are equal, not NaN.
        return Number.isNaN(difference) ? 0 : difference;
    });
};

/** The codes with which the backend says a chat can no longer be opened by the caller (a revoked grant, an unshared chat, a closed shard). */
const REFUSAL_CODES: ReadonlySet<unknown> = new Set(["FORBIDDEN", "FORBIDDEN_SHARD", "NOT_FOUND"]);

export const isStaleShareRefusal = (error: unknown): boolean => isForbiddenError(error) || REFUSAL_CODES.has(errorCode(error));
