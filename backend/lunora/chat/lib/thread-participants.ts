/**
 * Who else is in each chat of the caller's sidebar page: up to `MAX_PEOPLE` live grantees per chat and the total.
 *
 * Reads the caller's own grants on the chats the page lists (`threadAccess.by_owner`, `threadId in …`, a few chats per
 * statement, behind `systemDb` because the read policy shows an owner only the grants of chats already admitted). A grant of a chat somebody else owns
 * carries that person as `ownerId`, so it never matches the caller; the chat ids come from the caller's own list rows, so
 * a grant on any other chat is dropped even if its `ownerId` were wrong. Only the name and picture of a grantee leave,
 * never the e-mail address, as in the share dialog for a non-admin.
 */
import type { QueryCtx } from "../../_generated/server";
import { isTombstonedGrant } from "../../agent/live-grant";
import { systemDb } from "../../lib/rls/scope";
import { storedRows } from "../../lib/stored-row";

/** User ids per read of the `user` table. */
const USER_IDS_PER_READ = 50;

/** People a row shows by face; the rest are counted. */
export const MAX_PARTICIPANTS_SHOWN = 3;

/** Chats per read of their grants, and the grants one read returns: past them a chat shows a lower count, never someone else's grantees. */
const THREADS_PER_READ = 25;
const GRANTS_PER_READ = 500;

export interface ThreadParticipants {
    /** Live grantees of the chat, not only those shown. */
    count: number;
    people: { image?: string; name?: string; userId: string }[];
    threadId: string;
}

export const readThreadParticipants = async (
    ctx: Pick<QueryCtx, "db">,
    ownerId: string,
    threadIds: ReadonlyArray<string>,
    now: number,
): Promise<ThreadParticipants[]> => {
    if (threadIds.length === 0) {
        return [];
    }

    const listed = new Set(threadIds);
    // Only the listed chats' grants, a few chats per statement: stale grants on other chats never crowd these out.
    const wantedThreads = [...listed];
    const reads = [];

    for (let from = 0; from < wantedThreads.length; from += THREADS_PER_READ) {
        const ids = wantedThreads.slice(from, from + THREADS_PER_READ);

        reads.push(systemDb(ctx).threadAccess.findMany({ limit: GRANTS_PER_READ, where: { ownerId, threadId: { in: ids as never[] } } }));
    }

    const results = await Promise.all(reads);
    const page = results.flatMap((result) => result.page);
    const granteesByThread = new Map<string, string[]>();

    for (const grant of storedRows(page)) {
        const threadId = grant.threadId as string;

        if (!listed.has(threadId) || isTombstonedGrant(grant) || grant.userId === ownerId || (grant.expiresAt !== undefined && grant.expiresAt <= now)) {
            continue;
        }

        const grantees = granteesByThread.get(threadId) ?? [];

        if (!grantees.includes(grant.userId)) {
            grantees.push(grant.userId);
        }

        granteesByThread.set(threadId, grantees);
    }

    if (granteesByThread.size === 0) {
        return [];
    }

    // Only the faces shown are read: the rest of a chat's grantees count without a user row.
    const shown = new Set<string>();

    for (const grantees of granteesByThread.values()) {
        for (const userId of grantees.slice(0, MAX_PARTICIPANTS_SHOWN)) {
            shown.add(userId);
        }
    }

    // A bounded `in` per read: a page of shared chats can name more people than one D1 statement binds.
    const wanted = [...shown];
    const users: { _id: unknown; image?: string | null; name: string }[] = [];

    for (let from = 0; from < wanted.length; from += USER_IDS_PER_READ) {
        const ids = wanted.slice(from, from + USER_IDS_PER_READ);
        const { page: rows } = await ctx.db.user.findMany({ limit: ids.length, where: { _id: { in: ids as never[] } } });

        users.push(...rows);
    }

    const profiles = new Map(users.map((user) => [user._id as string, { image: user.image ?? undefined, name: user.name }]));

    return [...granteesByThread].map(([threadId, grantees]) => {
        return {
            count: grantees.length,
            people: grantees.slice(0, MAX_PARTICIPANTS_SHOWN).map((userId) => {
                return { userId, ...profiles.get(userId) };
            }),
            threadId,
        };
    });
};
