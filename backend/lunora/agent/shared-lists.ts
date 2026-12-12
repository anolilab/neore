/**
 * The two lists of chats other people shared with the caller: those they were invited to (`threadAccess`) and those shared with the
 * organization they are working in (`threadShares`). Behind the web's "Mine / Shared" switch.
 *
 * THE LISTS COME FROM THE ADMITTING TABLES; THE CARD ONLY DECORATES (`share-card.ts`). A chat is listed because the caller holds a live
 * grant, or because a current share row of their organization names it and the memberships agree; its title and activity time are then
 * joined from the card by `threadId`. A card with neither is never read, so an orphan card is inert. A chat with no card (shared before
 * cards, or the card write failed) is listed with no title and no activity time: the client words a fallback.
 *
 * Every row is built field by field (an allow-list; the procedure's output validator rejects any other key), never a stored row with
 * fields left out. Owners appear by name and picture only, never an address; no other grantee of a chat is ever read or returned.
 *
 * A page can hold fewer rows than asked while `isDone` is false (rows of other people's chats, copies and non-members are dropped after
 * the read): the client follows `continueCursor` until `isDone`. A chat can appear on two pages only through two grant rows or two share rows (a
 * re-share leaves the earlier row until the sweep): each page keeps one per chat, and the client keys rows by `threadId`.
 *
 * Costs per page, in planned `.global()` statements: shared with me, one read of the grants, one of the cards per 25 chats (4 at most),
 * one of the owners per 50 (2 at most); organization list, one read of the shares, two of `member`, then cards and owners as above (at
 * most 50 rows: 2 and 1).
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { readUserProfiles, type UserProfile } from "../chat/lib/thread-participants";
import { type StoredRow, storedRows } from "../lib/stored-row";
import { hasThreadReadAccess } from "./thread-read-access";
import { isTombstonedGrant } from "./live-grant";
import { membershipAdmitsShare, memberships } from "./org-share-read";
import { findShareCards } from "./share-card";

type Reader = Pick<QueryCtx, "db">;

export const SHARED_WITH_ME_MAX = 100;
export const ORGANIZATION_SHARED_MAX = 50;

interface SharedRowBase {
    lastActivityAt?: number;
    owner: UserProfile;
    ownerId: string;
    threadId: string;
    title?: string;
}

/** A chat shared with the caller by invitation. */
export interface SharedWithMeRow extends SharedRowBase {
    expiresAt?: number;
    permission: "admin" | "read" | "write";
    via: "invite";
}

/** A chat shared with the caller's organization: read only. */
export interface OrganizationSharedRow extends SharedRowBase {
    permission: "read";
    via: "organization";
}

export interface SharedPage<Row> {
    continueCursor: string | null;
    isDone: boolean;
    page: Row[];
}

/** Clamps a client's page size into `1..max`. */
export const clampLimit = (limit: number | undefined, fallback: number, max: number): number =>
    Math.min(max, Math.max(1, Math.floor(Number.isFinite(limit) ? (limit as number) : fallback)));

/** One row per chat, the first (the list's own order) kept. */
const onePerThread = <T extends { threadId: Id<"threads"> }>(rows: ReadonlyArray<T>): T[] => {
    const seen = new Set<string>();

    return rows.filter((row) => {
        if (seen.has(row.threadId)) {
            return false;
        }

        seen.add(row.threadId);

        return true;
    });
};

/**
 * What a row adds to the stored admission: the card's title and activity (only a card the chat's own owner made), and the owner's
 * profile. `undefined` when the owner has no user row any more: such a row is not listed.
 */
const decorate = async (
    ctx: Reader,
    candidates: ReadonlyArray<{ ownerId: string; threadId: Id<"threads"> }>,
): Promise<(ownerId: string, threadId: string) => (SharedRowBase & { owner: UserProfile }) | undefined> => {
    const cards = await findShareCards(
        ctx,
        candidates.map((candidate) => candidate.threadId),
    );
    const profiles = await readUserProfiles(ctx, [...new Set(candidates.map((candidate) => candidate.ownerId))]);

    return (ownerId, threadId) => {
        const owner = profiles.get(ownerId);

        if (owner === undefined) {
            return undefined;
        }

        // A card another owner wrote (a chat that moved accounts) is not this chat's owner's: its title is not shown.
        const card = cards.get(threadId);
        const own = card?.ownerId === ownerId ? card : undefined;

        return {
            ...(own !== undefined && { lastActivityAt: own.lastActivityAt }),
            owner: { ...(owner.image !== undefined && { image: owner.image }), name: owner.name },
            ownerId,
            threadId,
            ...(own?.title !== undefined && { title: own.title }),
        };
    };
};

/**
 * The caller's live invitations, as the read of one chat sees them: a grant is live unless a removal tombstoned it, and until its
 * `expiresAt` (`hasThreadReadAccess`: a grant that ends exactly now still reads). Only the caller's own grants are read.
 */
export const listSharedWithMe = async (
    ctx: Reader,
    userId: string,
    { cursor, limit, now }: { cursor: string | null; limit: number; now: number },
): Promise<SharedPage<SharedWithMeRow>> => {
    const result = await ctx.db.threadAccess.findMany({
        cursor,
        limit,
        // Newest grant first. The engine appends `_creationTime` and `id`, both descending, which is the walk of `by_user_and_granted_at` backwards: a total order
        // for rows that share a time, and no sort. An explicit `id` order of our own would not match the index and force one.
        orderBy: [{ grantedAt: "desc" }],
        where: {
            AND: [
                { userId },
                // Not a copy being deleted (its revision is negated), and not past its expiry; both are checked again below.
                { OR: [{ revision: { isNull: true } }, { revision: { gte: 0 } }] },
                { OR: [{ expiresAt: { isNull: true } }, { expiresAt: { gte: now } }] },
            ],
        },
    });

    const grants = onePerThread(
        storedRows(result.page).filter(
            (grant): grant is StoredRow<Doc<"threadAccess">> & { ownerId: string } =>
                grant.userId === userId &&
                grant.ownerId !== undefined &&
                grant.ownerId !== userId &&
                !isTombstonedGrant(grant) &&
                hasThreadReadAccess({ access: grant, now, thread: { userId: grant.ownerId }, userId }),
        ),
    );
    const decorated = grants.length > 0 ? await decorate(ctx, grants) : undefined;
    const page: SharedWithMeRow[] = [];

    for (const grant of grants) {
        const shown = decorated?.(grant.ownerId, grant.threadId);

        if (shown !== undefined) {
            page.push({
                ...(grant.expiresAt !== undefined && { expiresAt: grant.expiresAt }),
                ...(shown.lastActivityAt !== undefined && { lastActivityAt: shown.lastActivityAt }),
                owner: shown.owner,
                ownerId: shown.ownerId,
                permission: grant.permission,
                threadId: shown.threadId,
                ...(shown.title !== undefined && { title: shown.title }),
                via: "invite",
            });
        }
    }

    return { continueCursor: result.continueCursor, isDone: result.isDone, page };
};

/**
 * The chats shared with `organizationId` (the caller's ACTIVE organization, from the session, never an argument), other than the
 * caller's own. A share row is listed when the caller is a member now and its owner is one who joined before the share: the memberships of
 * `orgShareAdmitsReader`, from one read for the whole page (`org-share-read.ts#membershipAdmitsShare`).
 *
 * What this list cannot check is the chat's own field on its owner's shard (the marker `orgShareAdmitsReader` compares with the row): it lives
 * on another shard. So a row can be listed that opening then refuses: a share whose field never committed (the row is deleted once old), or an earlier
 * share's row a re-share left. Such a row is harmless: it shows the owner's name and the title the chat's own card holds (the card belongs to the chat, not to the share,
 * and the card keeps no title for a chat that is locked, temporary or deleted), to members of that organization only; the lock and a refile
 * end such rows whatever the field says (`org-share.ts#endShareForLock`, the refile's forced revoke), the row sweep the rest, and opening goes
 * through `resolveThreadReadAccess`, which answers NOT_FOUND. The web shows "no longer shared" and refetches.
 */
export const listOrganizationShared = async (
    ctx: Reader,
    user: { activeOrganizationId: string | undefined; userId: string },
    { cursor, limit }: { cursor: string | null; limit: number },
): Promise<SharedPage<OrganizationSharedRow>> => {
    const { activeOrganizationId: organizationId, userId } = user;

    if (organizationId === undefined) {
        return { continueCursor: null, isDone: true, page: [] };
    }

    const result = await ctx.db.threadShares.findMany({
        cursor,
        limit,
        // Newest share first; ties break on the engine's own `_creationTime` and `id` (descending), the backward walk of `by_organization_and_shared_at`.
        orderBy: [{ orgSharedAt: "desc" }],
        // The caller's own chats are left out in the read, so a page is not spent on them.
        where: { organizationId, ownerId: { ne: userId } },
    });
    const shares = onePerThread(
        storedRows(result.page).filter((share) => share.organizationId === organizationId && share.ownerId !== userId && share.orgPermission === "read"),
    );
    const page: OrganizationSharedRow[] = [];

    if (shares.length > 0) {
        const { callerIsMember, ownerJoinedAt } = await memberships(
            ctx,
            organizationId,
            userId,
            shares.map((share) => share.ownerId),
        );
        const admitted = shares.filter((share) =>
            membershipAdmitsShare({ callerIsMember, ownerJoinedAt: ownerJoinedAt.get(share.ownerId) }, share.orgSharedAt),
        );
        const decorated = admitted.length > 0 ? await decorate(ctx, admitted) : undefined;

        for (const share of admitted) {
            const shown = decorated?.(share.ownerId, share.threadId);

            if (shown !== undefined) {
                page.push({
                    ...(shown.lastActivityAt !== undefined && { lastActivityAt: shown.lastActivityAt }),
                    owner: shown.owner,
                    ownerId: shown.ownerId,
                    permission: "read",
                    threadId: shown.threadId,
                    ...(shown.title !== undefined && { title: shown.title }),
                    via: "organization",
                });
            }
        }
    }

    return { continueCursor: result.continueCursor, isDone: result.isDone, page };
};
