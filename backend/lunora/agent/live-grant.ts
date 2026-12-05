/**
 * The thread grants that give access. A grant row a removal or an account merge is deleting holds its revision negated
 * (`grant-revision.ts#tombstone`); the stamp and the delete are two statements, so a removal that stops between them
 * (an invocation limit, an eviction, a thrown claim) leaves the row. Such a row grants nothing: every reader that decides
 * access goes through these, so a half-finished removal never leaves the grantee in. A re-grant writes a new row beside it
 * and clears it (`sharing.ts#insertThreadAccess`), and a later removal of the row stamps it again and deletes it.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { type StoredRow, storedRows } from "../lib/stored-row";

/** Copies of one grant read to find a live one: nothing keys `(threadId, userId)` unique, but more than a few is a fault. Past them, no access. */
export const GRANT_COPIES_SCANNED = 4;

/** Whether a grant row holds a removal's or a merge's tombstone: it is being deleted, and grants nothing. */
export const isTombstonedGrant = (grant: { revision?: number | null }): boolean => typeof grant.revision === "number" && grant.revision < 0;

/**
 * The grant `userId` holds on `threadId` that is not being deleted, or `null`. `primary` for a caller about to act on it: a
 * replica may still hold a grant a removal deleted.
 */
export const findLiveGrant = async (
    ctx: Pick<QueryCtx, "db">,
    threadId: Id<"threads">,
    userId: string,
    { primary = false }: { primary?: boolean } = {},
): Promise<StoredRow<Doc<"threadAccess">> | null> => {
    const { page } = await ctx.db.threadAccess.findMany({
        ...(primary && { consistency: "primary" as const }),
        limit: GRANT_COPIES_SCANNED,
        where: { threadId, userId },
    });

    return storedRows(page).find((grant) => !isTombstonedGrant(grant)) ?? null;
};

/** Whether anyone holds a grant on `threadId` that is not being deleted (an organization share is {@link threadIsShared}'s field). */
export const threadHasLiveGrant = async (ctx: Pick<QueryCtx, "db">, threadId: Id<"threads">): Promise<boolean> => {
    const { page } = await ctx.db.threadAccess.findMany({ limit: GRANT_COPIES_SCANNED, where: { threadId } });

    // Past a page of tombstones, taken as shared: the callers refuse what a shared chat may not do.
    return page.length === GRANT_COPIES_SCANNED || storedRows(page).some((grant) => !isTombstonedGrant(grant));
};

/** The chat's own row, as far as a share check needs it. */
type SharedThread = Pick<Doc<"threads">, "_id" | "orgSharedWith">;

/**
 * Whether the chat is shared with anyone: its organization share (the field) or a grant that is not being deleted. The one check
 * the lock and every owner-only feature (device tools, pull request tools, site logins) make, on hot paths: the cheap field first,
 * then the shard-local grants.
 *
 * INVARIANT: a `threadShares` row exists only while the thread's `orgSharedWith` is set. Sharing commits the field, then a job it scheduled writes the row;
 * every path that ends a share (unshare, refile, stateless, trash, delete for good, organization deletion, member prune, the
 * sweeps) deletes the row, then clears the field. A failure between leaves only the field, which reads as shared (fails closed)
 * and which the field sweep repairs (`org-share-jobs.ts`). So the field alone answers "is it shared", with no read of the row.
 */
export const threadIsShared = async (ctx: Pick<QueryCtx, "db">, thread: SharedThread): Promise<boolean> =>
    thread.orgSharedWith !== undefined || (await threadHasLiveGrant(ctx, thread._id));

/**
 * Whether someone other than `ownerId` can read `thread`: a grant that is still in force (not being deleted, not past its
 * `expiresAt`), or an organization share (the field, see the invariant on {@link threadIsShared}). Grants are read on the primary, since a replica may not yet hold
 * an invitation that was just accepted. The caller passes the chat it already loaded.
 */
export const threadSharedWithOthers = async (ctx: Pick<QueryCtx, "db">, thread: SharedThread, ownerId: string, now: number): Promise<boolean> => {
    if (thread.orgSharedWith !== undefined) {
        return true;
    }

    const { page } = await ctx.db.threadAccess.findMany({ consistency: "primary", limit: GRANT_COPIES_SCANNED, where: { threadId: thread._id } });

    // Past a page of copies, taken as shared: the callers refuse what a shared chat may not do.
    return (
        page.length === GRANT_COPIES_SCANNED ||
        storedRows(page).some((grant) => !isTombstonedGrant(grant) && grant.userId !== ownerId && (grant.expiresAt === undefined || grant.expiresAt > now))
    );
};
