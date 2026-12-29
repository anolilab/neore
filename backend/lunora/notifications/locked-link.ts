/**
 * A notification that points at a locked chat must not carry its title or body.
 * Rows written before the lock still hold the title, so the inbox redacts at read
 * time too. The thread is found by the `/chat/<threadId>` link every chat-linked
 * writer uses.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isThreadLocked, LOCKED_THREAD_TITLE } from "../lib/thread-lock";

const CHAT_LINK = /^\/chat\/([^/?#]+)/;

/** The guarded database read a set of links needs: one `threads.findMany` batch. */
export type LockedLinkDb = Pick<QueryCtx["db"], "threads">;

/** The chat a `/chat/<threadId>` link names, or `undefined` for any other link. */
export const threadIdOfLink = (link: string | undefined): string | undefined => link?.match(CHAT_LINK)?.[1];

/** True when `link` names a thread that is currently locked. Unreadable threads are not locked here. */
export const linksToLockedThread = async (
    db: { get: (table: "threads", id: Id<"threads">) => Promise<{ lockedAt?: number | null } | null> },
    link: string | undefined,
): Promise<boolean> => {
    const threadId = threadIdOfLink(link);

    if (threadId === undefined) {
        return false;
    }

    const thread = await db.get("threads", threadId as Id<"threads">);

    return thread !== null && isThreadLocked(thread);
};

/**
 * The ids in `links` that name a locked chat, read in one guarded `findMany`.
 * A missing or RLS-hidden thread is absent, so it is not locked here — the same
 * answer as {@link linksToLockedThread}. No chat links means no query.
 */
export const lockedThreadIdsForLinks = async (db: LockedLinkDb, links: ReadonlyArray<string | undefined>): Promise<Set<string>> => {
    const threadIds = [
        ...new Set(
            links.flatMap((link) => {
                const threadId = threadIdOfLink(link);

                return threadId === undefined ? [] : [threadId as Id<"threads">];
            }),
        ),
    ];

    if (threadIds.length === 0) {
        return new Set();
    }

    const { page } = await db.threads.findMany({
        limit: threadIds.length,
        select: ["_id", "lockedAt"],
        where: { _id: { in: threadIds } },
    });
    // The selection's own type keeps one of several columns at a time.
    const threads = page as unknown as Pick<Doc<"threads">, "_id" | "lockedAt">[];

    return new Set(threads.flatMap((thread) => (isThreadLocked(thread) ? [String(thread._id)] : [])));
};

/** The notification's fields with the subject and the body replaced. */
export const redactForLockedThread = <T extends { body?: string; title: string }>(notification: T): T => {
    return { ...notification, body: undefined, title: LOCKED_THREAD_TITLE };
};
