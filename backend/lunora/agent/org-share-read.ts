/**
 * Admission to an organization-shared chat (`agent/org-share.ts` writes and ends the share): who may READ it. Read only: the
 * share's level is `read`, and nothing here grants a write.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { systemDb } from "../lib/rls/scope";
import { storedRows } from "../lib/stored-row";
import { isOrgMember, rowsOfThread } from "./org-share";

type Reader = Pick<QueryCtx, "db">;

/** Member rows of the owner one admission reads: a handful at most (a rejoin makes a new row); a full page is refused. */
const OWNER_ROWS = 50;

/** Member rows read per owner when a list asks about many owners at once: duplicates are rare, so a few each; a full page is refused. */
const ROWS_PER_LISTED_OWNER = 4;

/** Owners of a full page read on their own, at most: the list's statement plan has room for this many more reads. */
const FALLBACK_LOOKUPS = 10;

/** A member row's join time in epoch ms: better-auth's older rows hold ISO strings (`lib/better-auth-dates.ts`); one no clock reads is never old enough. */
const joinedAtMs = (createdAt: number | string): number => {
    const at = typeof createdAt === "number" ? createdAt : Date.parse(createdAt);

    return Number.isFinite(at) ? at : Infinity;
};

/**
 * From two reads of `member`, past row-level security: whether `callerId` is a member of `organizationId`, and when each of
 * `ownerIds` joined (the LATEST of their member rows; an owner who is not a member is absent from the map). A member is re-created
 * on rejoining, with a new `createdAt`, which is how a share made before the owner left is told from one made since.
 *
 * The owners come from ONE read by `in`, so a list costs the same statements for one owner or fifty. A full page proves nothing about the
 * latest row of any owner in it (a newer one may be the row left out): up to {@link FALLBACK_LOOKUPS} owners are then read one by one, the rest fail closed.
 */
export const memberships = async (
    ctx: Reader,
    organizationId: string,
    callerId: string,
    ownerIds: ReadonlyArray<string>,
    { primary = false }: { primary?: boolean } = {},
): Promise<{ callerIsMember: boolean; ownerJoinedAt: Map<string, number> }> => {
    const consistency = primary ? { consistency: "primary" as const } : {};
    const owners = [...new Set(ownerIds)];
    // The caller by their own key, and the owners' rows by theirs, so duplicate rows of one cannot push the caller out of a shared page.
    const caller = await systemDb(ctx).member.findFirst({ ...consistency, where: { organizationId, userId: callerId } });
    const ownerJoinedAt = new Map<string, number>();

    if (owners.length > 0) {
        const limit = Math.max(OWNER_ROWS, owners.length * ROWS_PER_LISTED_OWNER);
        const { page } = await systemDb(ctx).member.findMany({ ...consistency, limit, where: { organizationId, userId: { in: owners } } });
        const rows = storedRows(page);

        for (const member of rows) {
            ownerJoinedAt.set(member.userId, Math.max(ownerJoinedAt.get(member.userId) ?? -Infinity, joinedAtMs(member.createdAt)));
        }

        // A full page may have left out any owner's newest row (duplicate rows crowd it), so no owner's time in it is trusted. Each owner is
        // then read on their own, those with duplicates or no row first, up to a bound; one whose own read is also full, and every owner past
        // the bound, is given a join time no share is older than (not listed): fail closed.
        if (page.length >= limit) {
            const counts = new Map<string, number>();

            for (const member of rows) {
                counts.set(member.userId, (counts.get(member.userId) ?? 0) + 1);
            }

            const priority = [...owners].toSorted((a, b) => Math.abs((counts.get(b) ?? 0) - 1) - Math.abs((counts.get(a) ?? 0) - 1));

            ownerJoinedAt.clear();

            for (const [index, owner] of priority.entries()) {
                if (index >= FALLBACK_LOOKUPS) {
                    ownerJoinedAt.set(owner, Infinity);
                    continue;
                }

                const { page: own } = await systemDb(ctx).member.findMany({ ...consistency, limit: OWNER_ROWS, where: { organizationId, userId: owner } });

                if (own.length > 0) {
                    ownerJoinedAt.set(owner, own.length >= OWNER_ROWS ? Infinity : Math.max(...storedRows(own).map((member) => joinedAtMs(member.createdAt))));
                }
            }
        }
    }

    return { callerIsMember: caller !== null, ownerJoinedAt };
};

/** The one owner's {@link memberships}: when they joined (`undefined` when they are not a member). */
export const membership = async (
    ctx: Reader,
    organizationId: string,
    callerId: string,
    ownerId: string,
    options: { primary?: boolean } = {},
): Promise<{ callerIsMember: boolean; ownerJoinedAt: number | undefined }> => {
    const { callerIsMember, ownerJoinedAt } = await memberships(ctx, organizationId, callerId, [ownerId], options);

    return { callerIsMember, ownerJoinedAt: ownerJoinedAt.get(ownerId) };
};

/**
 * Whether the memberships let the caller read a share made at `orgSharedAt`: both are members now, and the OWNER has been one since
 * BEFORE the share (strictly: the owner is a member before they can share, so an equal time can only be a rejoin). An owner who left
 * and was added again before the prune ran (a queue delivers in seconds, a lost enqueue waits for the daily sweep) must not revive the
 * shares they made earlier. The one rule for the read of one chat and for the organization list.
 */
export const membershipAdmitsShare = (state: { callerIsMember: boolean; ownerJoinedAt: number | undefined }, orgSharedAt: number): boolean =>
    state.callerIsMember && state.ownerJoinedAt !== undefined && state.ownerJoinedAt < orgSharedAt;

/**
 * The owner whose shard holds `threadId` when the chat is shared with an organization `userId` belongs to, else `null` (also for
 * the owner themself, whose own shard is the default). Routing only: reading the chat still goes through the access decision.
 */
export const orgShareOwnerFor = async (ctx: Reader, threadId: Id<"threads">, userId: string): Promise<string | null> => {
    // Newest first, so the current share is in the page however many older rows (an earlier organization's) the chat has. Any row
    // will do for routing, orphans included: a row that is not the chat's current share routes a member to a
    // shard that then refuses them, since admission needs the marker to match.
    const rows = await rowsOfThread(ctx, threadId, { newestFirst: true, primary: false });

    for (const share of rows) {
        if (share.ownerId !== userId && (await isOrgMember(ctx, share.organizationId, userId))) {
            return share.ownerId;
        }
    }

    return null;
};

/**
 * Whether the organization share lets `callerId` READ `thread`: the thread names the organization it is filed under as its
 * share, a row agrees, the chat is live (not deleted, temporary, stateless or host-run), and caller and owner are both still members.
 * Locked chats are refused by the caller of this, before it. Never a write: the share's level is `read`.
 */
export const orgShareAdmitsReader = async (
    ctx: Reader,
    thread: Pick<
        Doc<"threads">,
        "_id" | "deleted" | "deletingAt" | "isTemporary" | "organizationId" | "orgShareId" | "orgSharedWith" | "runner" | "statelessMode" | "userId"
    >,
    callerId: string,
    options: { primary?: boolean } = {},
): Promise<boolean> => {
    const organizationId = thread.orgSharedWith;

    // `organizationId` is the chat's home: a chat filed under another organization since is no longer this one's.
    if (
        organizationId === undefined ||
        thread.userId === undefined ||
        thread.organizationId !== organizationId ||
        thread.deleted === true ||
        thread.deletingAt !== undefined ||
        thread.isTemporary === true ||
        thread.statelessMode === true ||
        thread.runner === "host"
    ) {
        return false;
    }

    // The row is found by the thread's own marker: any other row of the chat (an earlier share's, an orphan) is not read at all, so it
    // grants nothing. A thread with no marker has no share.
    if (thread.orgShareId === undefined) {
        return false;
    }

    const share = await systemDb(ctx).threadShares.findFirst({
        ...(options.primary === true && { consistency: "primary" as const }),
        where: { shareId: thread.orgShareId },
    });

    if (share === null || share.threadId !== thread._id || share.organizationId !== organizationId || share.ownerId !== thread.userId) {
        return false;
    }

    return membershipAdmitsShare(await membership(ctx, organizationId, callerId, thread.userId, options), share.orgSharedAt);
};
