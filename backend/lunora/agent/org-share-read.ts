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

/** A member row's join time in epoch ms: better-auth's older rows hold ISO strings (`lib/better-auth-dates.ts`); one no clock reads is never old enough. */
const joinedAtMs = (createdAt: number | string): number => {
    const at = typeof createdAt === "number" ? createdAt : Date.parse(createdAt);

    return Number.isFinite(at) ? at : Infinity;
};

/**
 * From one read of `member`, past row-level security: whether `callerId` is a member of `organizationId`, and when the owner joined
 * (the LATEST of their member rows, `undefined` when they are not a member). A member is re-created on rejoining, with a new
 * `createdAt`, which is how a share made before the owner left is told from one made since.
 */
export const membership = async (
    ctx: Reader,
    organizationId: string,
    callerId: string,
    ownerId: string,
    { primary = false }: { primary?: boolean } = {},
): Promise<{ callerIsMember: boolean; ownerJoinedAt: number | undefined }> => {
    const consistency = primary ? { consistency: "primary" as const } : {};
    // The caller by their own key, and the owner's rows by theirs, so duplicate rows of one cannot push the other out of a shared page.
    const caller = await systemDb(ctx).member.findFirst({ ...consistency, where: { organizationId, userId: callerId } });
    const { page } = await systemDb(ctx).member.findMany({ ...consistency, limit: OWNER_ROWS, where: { organizationId, userId: ownerId } });
    const ownerRows = storedRows(page).map((member) => joinedAtMs(member.createdAt));

    // A full page of the owner's rows proves nothing about the latest of them: refused, not guessed.
    let ownerJoinedAt: number | undefined;

    if (ownerRows.length > 0) {
        ownerJoinedAt = page.length >= OWNER_ROWS ? Infinity : Math.max(...ownerRows);
    }

    return { callerIsMember: caller !== null, ownerJoinedAt };
};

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

    // Both must be members now, and the OWNER must have been one since BEFORE the share (strictly: the owner is a member before they can share, so an equal time can only be a rejoin): an owner who left and was added again before
    // the prune ran (a queue delivers in seconds, a lost enqueue waits for the daily sweep) must not revive the shares they made earlier.
    const { callerIsMember, ownerJoinedAt } = await membership(ctx, organizationId, callerId, thread.userId, options);

    return callerIsMember && ownerJoinedAt !== undefined && ownerJoinedAt < share.orgSharedAt;
};
