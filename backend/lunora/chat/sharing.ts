import type { Infer } from "lunorash/server";
import { signDocsForDisplay } from "../agent/display-media";
import { LunoraError } from "lunorash/server";
import { v } from "lunorash/server";

import { refuseHostThread } from "../acp/lib/host-thread";
import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { listActivePathPage } from "../agent/branches";
import { throwThreadPurged } from "../agent/grant-revision";
import { viewRowsFor } from "./sensitive-terms-store";
import { findLiveGrant, GRANT_COPIES_SCANNED } from "../agent/live-grant";
import { listMessagesByThreadIdHandler } from "../agent/messages";
import {
    getThreadInvitesWithAccessCheckHandler,
    grantOwnerForThread,
    listThreadAccessHandler,
    refuseGrantOnMergingOwner,
    throwOwnerMerging,
} from "../agent/sharing";
import { isOrgMember, revokeOrgShare, writeOrgShare } from "../agent/org-share";
import { clampLimit, listOrganizationShared, listSharedWithMe, ORGANIZATION_SHARED_MAX, SHARED_WITH_ME_MAX } from "../agent/shared-lists";
import { meetsThreadPermission, requireOwnedThreadIgnoringLock, resolveThreadReadAccess, type ThreadPermission } from "../agent/thread-read-access";
import { checkThreadAccessBatchHandler, threadForViewer } from "../agent/threads";
import { toUIMessages } from "../agent/ui-messages";
import type { MessageDoc } from "../agent/validators";
import { vThreadDocFields } from "../agent/validators";
import { isErasing } from "../lib/account-moves";
import { callOnShard } from "../lib/cross-shard";
import { refuseWhileWaking } from "../source-control/pr-watch-wake-lease";
import { ensureThreadFollowDefault, withdrawThreadFollowDefault } from "./follows/functions";
import { authAction, authMutation, authQuery, publicAction, rateLimit } from "../lib/crpc";
import { rateLimitGuard, shareLinkBucket } from "../lib/rate-limiter";
import { deleteShardRoute, mergedGuestTarget, setShardRoute, shardRouteOwner } from "../lib/shard-routes";
import { admitThread, systemDb } from "../lib/rls/scope";
import { loadChatFiles, type ReferenceRow, referenceFileIds, withTurnFileIds } from "./lib/message-reference-ids";
import { MAX_PUBLIC_THREAD_ROWS, nsfwStatusesOf, toPublicThreadMessages, vPublicThreadMessage } from "./lib/public-thread";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { recordSharingEvent, viaAdminOf } from "../sharing-history/record";

// Helper function to generate unique tokens
const generateToken = (): string => crypto.randomUUID();
// Helper function to calculate expiration time
const calculateExpirationTime = (expirationType: "1_day" | "7_days" | "custom", customHours?: number): number => {
    const now = Date.now();

    switch (expirationType) {
        case "1_day": {
            return now + 24 * 60 * 60 * 1000;
        }
        case "7_days": {
            return now + 7 * 24 * 60 * 60 * 1000;
        }
        case "custom": {
            if (!customHours || customHours <= 0) {
                throw new LunoraError("BAD_REQUEST", "Custom hours must be greater than 0");
            }

            return now + customHours * 60 * 60 * 1000;
        }
        default: {
            throw new LunoraError("BAD_REQUEST", "Invalid expiration type");
        }
    }
};

// Check if user has access to a thread
// Calls handler directly to bypass runQuery validator overhead
export const checkThreadAccess = internalQuery
    .input({
        requiredPermission: v.optional(v.union(v.literal("read"), v.literal("write"), v.literal("admin"))),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(v.boolean())
    .query(async ({ args: { requiredPermission = "read", threadId, userId }, ctx: context }) => {
        const result = await checkThreadAccessBatchHandler(context, {
            requiredPermission,
            threadId: threadId as Id<"threads">,
            unlockProof: undefined,
            userId,
        });

        return result.hasAccess;
    });

// Combined access check that returns both access status AND thread data in one call
// Calls handler directly to bypass runQuery validator overhead
export const checkThreadAccessWithData = internalQuery
    .input({
        requiredPermission: v.optional(v.union(v.literal("read"), v.literal("write"), v.literal("admin"))),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.union(
            v.object({
                hasAccess: v.literal(true),
                permission: v.union(v.literal("read"), v.literal("write"), v.literal("admin")),
                // The whole row as `publicThread` returns it. A hand-listed subset
                // rejected every thread carrying a column it forgot (category,
                // activeLeafMessageId, groupChat, tagIds...), failing the share
                // toggle, thread updates and follow-ups on exactly those threads.
                thread: v.object({ ...vThreadDocFields }),
            }),
            v.object({
                hasAccess: v.literal(false),
                permission: v.null(),
                thread: v.null(),
            }),
        ),
    )
    .query(
        async ({ args: { requiredPermission = "read", threadId, userId }, ctx: context }) =>
            await checkThreadAccessBatchHandler(context, {
                requiredPermission,
                threadId: threadId as Id<"threads">,
                unlockProof: undefined,
                userId,
            }),
    );

// Get thread access information
const vGetThreadAccessOutput = v.object({
    isOwner: v.boolean(),
    isPublic: v.boolean(),
    /** The owner's name, for a grantee: the owner is not one of `users`. */
    ownerName: v.optional(v.string()),
    permission: v.union(v.literal("read"), v.literal("write"), v.literal("admin")),
    publicAccessToken: v.optional(v.string()),
    users: v.array(
        v.object({
            email: v.string(),
            expiresAt: v.optional(v.number()),
            grantedAt: v.number(),
            name: v.optional(v.string()),
            permission: v.union(v.literal("read"), v.literal("write"), v.literal("admin")),
            userId: v.string(),
        }),
    ),
});

export const getThreadAccess = authQuery
    .input({
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.from(vGetThreadAccessOutput))
    .query(async ({ args: { threadId, unlockProof }, ctx: context }): Promise<Infer<typeof vGetThreadAccessOutput>> => {
        const { userId } = context.user;

        // In order, not in parallel: the access decision is what admits the thread, and row-level security shows the other
        // grants only after it. Decided here, not through `checkThreadAccessBatchHandler`, to know HOW access was granted.
        const access = await resolveThreadReadAccess(context, threadId as Id<"threads">, userId, unlockProof);

        if (access?.kind !== "full") {
            throw new LunoraError("FORBIDDEN", "Access denied");
        }

        const thread = threadForViewer(access.thread, userId);
        const isOwner = thread.userId === userId;
        // Who else a chat is shared with is not told to someone admitted only through the organization: that is a list of
        // people they were never introduced to, and an organization read is not a collaboration.
        const accessList = access.via === "organization" ? [] : await listThreadAccessHandler(context, { threadId: threadId as Id<"threads"> });

        // Batch fetch user details for all access entries - using Promise.all is fine here
        // since we need ALL users. This is not an N+1 - it's a necessary batch fetch.
        const userIds = accessList.map((entry) => entry.userId);
        // Through the table facade: behind row-level security an un-hinted `db.get`
        // of a `.global()` row probes every policed table to learn which one it is.
        const usersData = await Promise.all(userIds.map(async (uid) => await context.db.user.findFirst({ where: { _id: uid as Id<"user"> } })));

        // Who else a thread is shared with is visible to every grantee (names,
        // permissions), but their EMAIL addresses only to those who manage sharing.
        const canManageSharing = access.permission === "admin";

        const users = accessList.map((entry, index) => {
            const user = usersData[index];

            return {
                email: canManageSharing ? user?.email || "" : "",
                expiresAt: entry.expiresAt,
                grantedAt: entry.grantedAt,
                name: typeof user?.name === "string" ? user.name : undefined,
                permission: entry.permission,
                userId: entry.userId,
            };
        });

        // Told to those admitted by a grant alone, as `users` is: the list of chats shared with them already names the owner.
        const owner =
            isOwner || access.via === "organization" || thread.userId === undefined
                ? undefined
                : await context.db.user.findFirst({ where: { _id: thread.userId as Id<"user"> } });

        return {
            isOwner,
            isPublic: thread.isPublic || false,
            ...(typeof owner?.name === "string" && { ownerName: owner.name }),
            // What the caller's access was decided as: a grant's level, or an organization share's (`read`), never a guess.
            permission: isOwner ? "admin" : access.permission,
            publicAccessToken: thread.publicAccessToken,
            users,
        };
    });

const vMyThreadAccessOutput = v.object({
    permission: v.union(v.literal("read"), v.literal("write"), v.literal("admin")),
    via: v.union(v.literal("grant"), v.literal("organization"), v.literal("owner")),
});

/**
 * Whether the caller may open a chat, and at what level: the light form of `getThreadAccess` for a check made before opening a shared
 * chat. It decides for `ctx.user` alone and answers `{ permission, via }` and nothing else: no thread field, no access list, no user
 * rows. There is no unlock proof, since a locked chat is not shared (`agent/thread-lock.ts`), so a locked chat is refused to every
 * caller, its owner included. Anyone without full access gets the refusal `getThreadAccess` gives.
 */
export const getMyThreadAccess = authQuery
    .input({ threadId: v.id("threads") })
    .output(v.from(vMyThreadAccessOutput))
    .query(async ({ args: { threadId }, ctx: context }): Promise<Infer<typeof vMyThreadAccessOutput>> => {
        const access = await resolveThreadReadAccess(context, threadId as Id<"threads">, context.user.userId);

        if (access?.kind !== "full") {
            throw new LunoraError("FORBIDDEN", "Access denied");
        }

        return { permission: access.permission, via: access.via };
    });

/**
 * The shard a thread shared WITH the caller lives on — its owner's — or `null`
 * for a thread the caller owns, or cannot reach. The client routes every call
 * about the thread there (`apps/web/src/lib/lunora/shard-routing.ts`). Reads only the caller's own `.global()`
 * grant, so it answers from their own shard and reveals nothing about threads
 * they were not granted.
 */
export const resolveThreadShard = authQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args: { threadId }, ctx: context }) => await grantOwnerForThread(context, threadId, context.user.userId));

const vSharedPageInput = {
    cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
    // Clamped in the handler, as the other lists do: a client asking for more gets the maximum, not an error.
    limit: v.optional(v.number()),
};

const vSharedWithMeOutput = v.object({
    continueCursor: v.union(v.string(), v.null()),
    isDone: v.boolean(),
    page: v.array(
        v.object({
            expiresAt: v.optional(v.number()),
            lastActivityAt: v.optional(v.number()),
            owner: v.object({ image: v.optional(v.string()), name: v.string() }),
            ownerId: v.string(),
            permission: v.union(v.literal("read"), v.literal("write"), v.literal("admin")),
            threadId: v.string(),
            title: v.optional(v.string()),
            via: v.literal("invite"),
        }),
    ),
});

/**
 * The chats other people invited the caller to, newest grant first (`agent/shared-lists.ts`): their own live grants only, never who
 * else a chat is shared with. A row's title and activity time come from the chat's share card, and are absent without one. Opening a
 * row goes through `resolveThreadReadAccess` with the caller's own grant, as every read does.
 */
export const listThreadsSharedWithMe = authQuery
    .input(vSharedPageInput)
    .output(v.from(vSharedWithMeOutput))
    .query(
        async ({ args: { cursor, limit }, ctx: context }): Promise<Infer<typeof vSharedWithMeOutput>> =>
            await listSharedWithMe(context, context.user.userId, {
                cursor: cursor ?? null,
                limit: clampLimit(limit, 50, SHARED_WITH_ME_MAX),
                now: context.now,
            }),
    );

const vOrganizationSharedOutput = v.object({
    continueCursor: v.union(v.string(), v.null()),
    isDone: v.boolean(),
    page: v.array(
        v.object({
            lastActivityAt: v.optional(v.number()),
            owner: v.object({ image: v.optional(v.string()), name: v.string() }),
            ownerId: v.string(),
            permission: v.literal("read"),
            threadId: v.string(),
            title: v.optional(v.string()),
            via: v.literal("organization"),
        }),
    ),
});

/**
 * The chats other members shared with the caller's ACTIVE organization (`agent/shared-lists.ts`), newest share first. The organization
 * is the session's, which `getSessionUserForQuery` proves by a member read (`resolveActiveMembership`): `liteAuthQuery` has none, and
 * no argument names one. The list re-reads both memberships, so a member who left, or an owner who left, is not listed whatever the
 * session still says.
 */
export const listOrganizationSharedThreads = authQuery
    .input(vSharedPageInput)
    .output(v.from(vOrganizationSharedOutput))
    .query(
        async ({ args: { cursor, limit }, ctx: context }): Promise<Infer<typeof vOrganizationSharedOutput>> =>
            await listOrganizationShared(
                context,
                { activeOrganizationId: context.user.activeOrganization?.id, userId: context.user.userId },
                { cursor: cursor ?? null, limit: clampLimit(limit, 25, ORGANIZATION_SHARED_MAX) },
            ),
    );

/**
 * Shares a chat with every member of its organization, read-only, or stops (`agent/org-share.ts`). The owner only, never an
 * admin grantee: the share exposes the chat to people the owner never named. Sharing writes the thread's field (a fresh marker)
 * and inserts one immutable row carrying it, in this one mutation. The rows of earlier shares are left: they carry another marker,
 * grant nothing, and the row sweep deletes them once they are old. Unsharing deletes the current share's row and up to ten more
 * of the chat's at once, then clears the field; any row beyond that is inactive (the field no longer names it) and is left to the
 * row sweep. Membership does the rest at each read.
 */
export const setThreadOrgShare = authMutation
    .use(rateLimit("sharing/update"))
    .input({ share: v.boolean(), threadId: v.id("threads") })
    .output(v.object({ organizationId: v.union(v.string(), v.null()), shared: v.boolean() }))
    .mutation(async ({ args: { share, threadId }, ctx: context }) => {
        const { userId } = context.user;
        // Even a locked, trashed or host-run chat can be unshared: the row and the field go whatever state the chat is in.
        const thread = await requireOwnedThreadIgnoringLock(context, threadId, userId);

        if (!share) {
            // The history row (`thread.org_unshared`, the owner as actor) is written by the revoke itself, and only for a share that really ended.
            await revokeOrgShare(context, threadId, { actor: { actorId: userId, viaAdmin: viaAdminOf(context.user) }, force: true });
            context.log.event("chat.set_thread_org_share", { shared: false });

            return { organizationId: null, shared: false };
        }

        const { organizationId } = thread;

        if (!organizationId) {
            throw new LunoraError("BAD_REQUEST", "Only a chat filed under an organization can be shared with it.");
        }

        if (isThreadLocked(thread)) {
            throw new LunoraError("BAD_REQUEST", "A locked chat cannot be shared. Unlock it first.");
        }

        if (thread.deleted === true || thread.isTemporary === true || thread.statelessMode === true) {
            throw new LunoraError("BAD_REQUEST", "A deleted, temporary or stateless chat cannot be shared with an organization.");
        }

        refuseHostThread(thread, "shared");
        await refuseGrantOnMergingOwner(context, userId);
        await refuseWhileWaking(context, userId, threadId);

        // The owner must still belong to the organization the chat is filed under: an ex-member's share would grant nothing anyway.
        if (!(await isOrgMember(context, organizationId, userId, { primary: true }))) {
            throw new LunoraError("FORBIDDEN", "You are not a member of this chat's organization.");
        }

        await writeOrgShare(context, threadId, organizationId);
        await recordSharingEvent(context, {
            actorId: userId,
            itemId: threadId,
            itemKind: "thread",
            kind: "thread.org_shared",
            levelTo: "read",
            organizationId,
            ownerId: userId,
            viaAdmin: viaAdminOf(context.user),
        });

        context.log.event("chat.set_thread_org_share", { shared: true });

        return { organizationId, shared: true };
    });

/**
 * The chat, when the caller may end its shares: its owner, or an admin grantee. The owner also while it is locked: ending a share reads
 * nothing of the chat, and a lock must never hold a share open (as the organization share and the guest link).
 */
const chatWhoseSharesEnd = async (context: MutationCtx, threadId: Id<"threads">, userId: string): Promise<{ userId?: string } | null> => {
    const own = await context.db.get("threads", threadId);

    if (own?.userId === userId) {
        return await requireOwnedThreadIgnoringLock(context, threadId, userId);
    }

    const access = await context.runQuery(internal.chat.sharing.checkThreadAccessWithData, { requiredPermission: "admin", threadId, userId });

    return access.hasAccess ? access.thread : null;
};

/** The invite somebody used before it could be revoked: they have access now, which only removing the person ends. */
const INVITE_USED_CODE = "INVITE_USED";

// Create an invite for a thread
export const createThreadInvite = authMutation
    .use(rateLimit("sharing/create"))
    .input({
        customHours: v.optional(v.number()),
        expirationType: v.union(v.literal("1_day"), v.literal("7_days"), v.literal("custom")),
        invitedEmail: v.string().max(MAX_LENGTH.short),
        permission: v.union(v.literal("read"), v.literal("write"), v.literal("admin")),
        threadId: v.id("threads"),
    })
    .output(v.object({ expiresAt: v.number(), inviteToken: v.string() }))
    .mutation(async ({ args: { customHours, expirationType, invitedEmail: address, permission, threadId }, ctx: context }) => {
        const { userId } = context.user;

        // Validate threadId is not empty
        if (!threadId || threadId.trim() === "") {
            throw new LunoraError("BAD_REQUEST", "Thread ID is required");
        }

        // Check if user has admin access to this thread
        const accessResult = await context.runQuery(internal.chat.sharing.checkThreadAccessWithData, {
            requiredPermission: "admin",
            threadId,
            userId,
        });

        if (!accessResult.hasAccess || !accessResult.thread.userId) {
            throw new LunoraError("FORBIDDEN", "Admin access required to create invites");
        }

        // The trash ends every share of a chat, and restoring it brings none back.
        if (accessResult.thread.deleted === true) {
            throw new LunoraError("BAD_REQUEST", "Restore this chat from the trash before you share it.");
        }

        refuseHostThread(accessResult.thread, "shared");

        // As an account's address is stored, so that account's erasure finds the invite (`agent/gdpr.ts#eraseThreadInvitesForUser`).
        const invitedEmail = address.trim().toLowerCase();

        // Check if invite already exists for this email and thread
        const invites = await context.runQuery(internal.agent.sharing.listThreadInvites, {
            threadId,
        });

        const existingInvite = invites.find((invite) => invite.invitedEmail === invitedEmail && invite.status === "pending");

        if (existingInvite) {
            throw new LunoraError("BAD_REQUEST", "An invite already exists for this email");
        }

        // Sharing makes the thread one others can post in, so the sharer follows it by default; an explicit choice is kept.
        // Before the invite: if this write fails, no pending invite blocks a retry, and a retry re-runs it as a no-op.
        await ensureThreadFollowDefault(context, { now: context.now, state: "on", threadId, userId });

        const inviteToken = generateToken();
        const expiresAt = calculateExpirationTime(expirationType, customHours);

        await context.runMutation(internal.agent.sharing.createThreadInvite, {
            expiresAt,
            invitedBy: userId,
            invitedEmail,
            inviteToken,
            // The thread's shard: the invitee redeems from their own, and the
            // grant it writes is what later admits them to this one.
            ownerId: accessResult.thread.userId,
            permission,
            threadId,
            viaAdmin: viaAdminOf(context.user),
        });

        context.log.event("chat.create_thread_invite", { expirationType, permission });

        return {
            expiresAt,
            inviteToken,
        };
    });

// Get pending invites for a thread
const vGetThreadInvitesOutput = v.array(
    v.object({
        _id: v.string(),
        expiresAt: v.number(),
        invitedAt: v.number(),
        invitedEmail: v.string(),
        permission: v.union(v.literal("read"), v.literal("write"), v.literal("admin")),
        status: v.union(v.literal("pending"), v.literal("accepted"), v.literal("expired"), v.literal("revoked")),
    }),
);

export const getThreadInvites = authQuery
    .input({
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.from(vGetThreadInvitesOutput))
    .query(async ({ args: { threadId, unlockProof }, ctx: context }): Promise<Infer<typeof vGetThreadInvitesOutput>> => {
        const { userId } = context.user;

        if (!threadId || threadId.trim() === "") {
            throw new LunoraError("BAD_REQUEST", "Thread ID is required");
        }

        // Direct handler call — bypasses runQuery validator overhead on complex invite type
        const invites = await getThreadInvitesWithAccessCheckHandler(context, {
            threadId: threadId as Id<"threads">,
            unlockProof,
            userId,
        });

        if (!invites) {
            throw new LunoraError("FORBIDDEN", "Access denied to this thread");
        }

        // Never the token: whoever made the invite was handed it once, and an admin grantee who could read the others' would keep a way
        // back into the chat after their own access is removed.
        return invites.map((invite) => {
            return {
                _id: invite._id,
                expiresAt: invite.expiresAt,
                invitedAt: invite._creationTime,
                invitedEmail: invite.invitedEmail,
                permission: invite.permission,
                status: invite.status,
            };
        });
    });

// Revoke an invite
export const revokeThreadInvite = authMutation
    .use(rateLimit("sharing/update"))
    .input({
        inviteId: v.id("threadInvites"),
    })
    .mutation(async ({ args: { inviteId }, ctx: context }) => {
        const { userId } = context.user;

        // Get invite using component function
        const invite = await context.runQuery(internal.agent.sharing.getThreadInviteById, {
            inviteId,
        });

        if (!invite) {
            throw new LunoraError("NOT_FOUND", "Invite not found");
        }

        if ((await chatWhoseSharesEnd(context, invite.threadId, userId)) === null) {
            throw new LunoraError("FORBIDDEN", "Admin access required to revoke invites");
        }

        const { applied, status } = await context.runMutation(internal.agent.sharing.updateThreadInvite, {
            inviteId,
            onlyPending: true,
            status: "revoked",
        });

        if (!applied && status === "accepted") {
            throw new LunoraError("CONFLICT", "This invite was already used. Remove the person's access instead.", { data: { code: INVITE_USED_CODE } });
        }

        // Only a pending invite was ended by this call; an expired or revoked one changes nothing.
        if (applied && invite.ownerId !== undefined) {
            await recordSharingEvent(context, {
                actorId: userId,
                itemId: invite.threadId,
                itemKind: "thread",
                kind: "thread.invite_revoked",
                levelFrom: invite.permission,
                ownerId: invite.ownerId,
                viaAdmin: viaAdminOf(context.user),
            });
        }

        context.log.event("chat.revoke_thread_invite", { revoked: true });
    });

export const acceptThreadInvite = authMutation
    .use(rateLimit("sharing/update"))
    .input({
        inviteToken: v.sensitive(v.string().max(MAX_LENGTH.short)),
    })
    // `ownerId` is the shard the thread lives on — the client routes every call
    // about this thread there.
    .output(v.object({ ownerId: v.string(), permission: v.union(v.literal("read"), v.literal("write"), v.literal("admin")), threadId: v.string() }))
    .mutation(async ({ args: { inviteToken }, ctx: context }) => {
        const { userId } = context.user;

        const invite = await context.runQuery(internal.agent.sharing.getThreadInvite, {
            inviteToken,
        });

        if (!invite) {
            throw new LunoraError("NOT_FOUND", "Invalid invite token");
        }

        if (invite.status !== "pending") {
            throw new LunoraError("BAD_REQUEST", "Invite is no longer valid");
        }

        const { ownerId } = invite;

        if (!ownerId) {
            throw new LunoraError("BAD_REQUEST", "Invite is no longer valid");
        }

        if (invite.expiresAt < context.now) {
            await context.runMutation(internal.agent.sharing.updateThreadInvite, {
                inviteId: invite._id,
                status: "expired",
            });
            throw new LunoraError("BAD_REQUEST", "Invite has expired");
        }

        // The client routes this chat to `ownerId`: an invite of a merging guest names a shard the merge is emptying.
        await refuseGrantOnMergingOwner(context, ownerId);

        // Before either grant path: a chat being deleted, alone or with its owner's account, is joined neither by a new grant nor by an
        // existing one the invite raises.
        const isGoing = async (): Promise<boolean> =>
            (await context.runQuery(internal.agent.sharing.isThreadBeingDeleted, { threadId: invite.threadId })) || (await isErasing(context, ownerId));

        // An admin grantee's invites end with their admin access, as a page's do (`pages/sharing.ts#redeemPageInvite`): a person who was
        // removed cannot come back by a link they kept.
        const inviterMayShare = async (): Promise<boolean> => {
            if (invite.invitedBy === ownerId) {
                return true;
            }

            // Past row-level security, for the decision alone: the inviter's grant is not the caller's to read.
            const grant = await findLiveGrant({ db: systemDb(context) }, invite.threadId, invite.invitedBy, { primary: true });

            return grant !== null && (grant.expiresAt === undefined || grant.expiresAt > context.now) && meetsThreadPermission(grant.permission, "admin");
        };

        const [isLeaving, mayShare] = await Promise.all([isGoing(), inviterMayShare()]);

        if (isLeaving) {
            throwThreadPurged();
        }

        if (!mayShare) {
            throw new LunoraError("BAD_REQUEST", "Invite is no longer valid");
        }

        // Check if user already has access
        const existingAccess = await context.runQuery(internal.agent.sharing.getThreadAccess, {
            threadId: invite.threadId,
            userId,
        });

        // An invite only raises access; lowering goes through the grant editors.
        const kept = existingAccess ? meetsThreadPermission(existingAccess.permission, invite.permission) : false;

        // The grant this accept wrote, if any: taken back below when the owner's merge started meanwhile.
        let written: { accessId: Id<"threadAccess">; previous?: ThreadPermission; revision: number } | undefined;

        // The role the grant gives after this accept, when it already gave as much.
        let keptPermission = kept ? existingAccess?.permission : undefined;

        if (existingAccess) {
            if (!kept) {
                // The role replaced is the one the conditional write read, not this earlier read: a change between the
                // two is what an undo must restore, and one that already gives as much is kept.
                const raised = await context.runMutation(internal.agent.sharing.raiseInviteGrant, {
                    accessId: existingAccess._id,
                    permission: invite.permission,
                });

                if (raised.kind === "raised") {
                    written = { accessId: existingAccess._id, previous: raised.previous, revision: raised.revision };
                } else {
                    keptPermission = raised.permission;
                }
            }
        } else {
            // Create new access
            written = await context.runMutation(internal.agent.sharing.createThreadAccess, {
                grantedBy: invite.invitedBy,
                ownerId,
                permission: invite.permission,
                requireAccounts: true,
                threadId: invite.threadId,
                userId,
            });
        }

        // A person invited to a thread follows it from the moment they accept; an explicit choice made before is kept.
        // Written before the invite is marked accepted, so a failed write leaves the invite pending and the accept retryable.
        const followed = await ensureThreadFollowDefault(context, { now: context.now, state: "on", threadId: invite.threadId, userId });

        // The merge may have started since the check above. Refused, the invite stays pending and is opened again later, so
        // the grant write and the follow, which committed on their own (`.global()` writes are not one transaction), are
        // taken back first: a refusal leaves no grant it gave and no follow of a chat not joined; a follow that stood
        // before this call, or one the person changed since, is kept. Not under the chat's revoke hold
        // (`holdFollowupRevoke`): that lease is on the chat's row, on the owner's shard, and this runs on the invitee's;
        // the grant taken back is this call's.
        const takeBack = async (): Promise<void> => {
            if (written !== undefined) {
                await context.runMutation(internal.agent.sharing.undoInviteGrant, written);
            }

            // Only while it is still the default written here: a choice the person made since is theirs and is kept.
            if (followed !== null) {
                await withdrawThreadFollowDefault(context, followed);
            }
        };

        // The mark seen decides the refusal: the merge may end before a second look, and its grant is already taken back.
        // The same for a deletion of the chat that began since: a new grant has looked again itself, a raised one has not.
        // And for the inviter's admin access, which may have been removed since.
        const [mergedInto, isDeleting, stillMayShare] = await Promise.all([mergedGuestTarget(context, ownerId), isGoing(), inviterMayShare()]);

        if (mergedInto !== null || isDeleting || !stillMayShare) {
            await takeBack();

            if (isDeleting) {
                throwThreadPurged();
            }

            if (mergedInto === null) {
                throw new LunoraError("BAD_REQUEST", "Invite is no longer valid");
            }

            throwOwnerMerging();
        }

        const marked = await context.runMutation(internal.agent.sharing.updateThreadInvite, {
            acceptedAt: context.now,
            acceptedBy: userId,
            inviteId: invite._id,
            onlyPending: true,
            status: "accepted",
        });

        // Revoked since it was read above: whoever revoked it was told that it cannot be used, so the grant goes again. The same person
        // accepting twice at once is no revoke, and keeps what the first accept gave.
        if (!marked.applied && !(marked.status === "accepted" && marked.acceptedBy === userId)) {
            await takeBack();

            throw new LunoraError("BAD_REQUEST", "Invite is no longer valid");
        }

        // After the invite is marked accepted and past the merge's undo above: the grant stands. The person appears here, and nowhere on
        // the invite itself; the address it was sent to never does.
        await recordSharingEvent(context, {
            actorId: userId,
            itemId: invite.threadId,
            itemKind: "thread",
            kind: "thread.invite_accepted",
            levelFrom: existingAccess?.permission,
            levelTo: keptPermission ?? invite.permission,
            ownerId,
            subjectId: userId,
            viaAdmin: viaAdminOf(context.user),
        });

        context.log.event("chat.accept_thread_invite", {
            alreadyHadAccess: Boolean(existingAccess),
            kept: keptPermission !== undefined,
            permission: invite.permission,
        });

        return {
            ownerId,
            permission: keptPermission ?? invite.permission,
            threadId: invite.threadId,
        };
    });

// Remove user access from thread
export const removeThreadAccess = authMutation
    .use(rateLimit("sharing/update"))
    .input({
        targetUserId: v.string().max(MAX_LENGTH.id),
        threadId: v.id("threads"),
    })
    .mutation(async ({ args: { targetUserId, threadId }, ctx: context }) => {
        const { userId } = context.user;

        const thread = await chatWhoseSharesEnd(context, threadId, userId);

        if (thread === null) {
            throw new LunoraError("FORBIDDEN", "Admin access required to remove users");
        }

        // Don't allow removing the thread owner
        if (thread.userId === targetUserId) {
            throw new LunoraError("BAD_REQUEST", "Cannot remove thread owner");
        }

        // The removal holds the chat's suggestion requests back while the grant goes: a request in flight is waited for, as a delete
        // waits for it, and none can start on the chat until the hold is released (`holdFollowupRevoke`). The grant is global, so the
        // hold cannot share its transaction; the hold is what closes the window.
        const revokeClaim = await context.runMutation(internal.agent.followup_suggestions.holdFollowupRevoke, { threadId });

        if (revokeClaim === null) {
            throw new LunoraError("CONFLICT", "A suggestion is being generated for this chat. Try again in a moment.");
        }

        try {
            // On the primary: a grant made a moment ago that a replica misses would read as "nothing to remove", and the caller would be told
            // that the person's access is gone.
            const access = await context.runQuery(internal.agent.sharing.getThreadAccess, {
                primary: true,
                threadId,
                userId: targetUserId,
            });

            // A person who leaves the thread loses their follow row. The admin's view cannot read another person's row (owner-only
            // RLS), so the trusted internal mutation deletes it. Before the grant: the writes commit separately, and a failed
            // cleanup must leave the grant in place so the removal can be retried.
            await context.runMutation(internal.chat.follows.functions.deleteFollowRowOfRemovedMember, { threadId, userId: targetUserId });

            // Every copy: nothing makes a grant unique, and one left behind would keep the person in.
            for (let copies = 0, grant = access; grant && copies < GRANT_COPIES_SCANNED; copies += 1) {
                // Renewed right before the grant goes: the steps above may have taken a while, and a hold that lapsed would let a request
                // start on the chat before the grant is deleted. A hold that cannot be renewed stops the removal.
                if (!(await context.runMutation(internal.agent.followup_suggestions.renewFollowupRevoke, { claimedAt: revokeClaim, threadId }))) {
                    throw new LunoraError("CONFLICT", "A suggestion is being generated for this chat. Try again in a moment.");
                }

                await context.runMutation(internal.agent.sharing.deleteThreadAccess, {
                    accessId: grant._id,
                });

                grant = await context.runQuery(internal.agent.sharing.getThreadAccess, { primary: true, threadId, userId: targetUserId });
            }

            // Only a grant that existed was removed. The owner's id is the thread's, never the caller's: an admin grantee removes too.
            if (access && thread.userId !== undefined) {
                await recordSharingEvent(context, {
                    actorId: userId,
                    itemId: threadId,
                    itemKind: "thread",
                    kind: "thread.access_removed",
                    levelFrom: access.permission,
                    ownerId: thread.userId,
                    subjectId: targetUserId,
                    viaAdmin: viaAdminOf(context.user),
                });
            }

            // Again once the grant is gone: a change the member made between the two writes wrote a row back, and with no grant
            // `setThreadFollow`'s primary check now refuses any further one.
            await context.runMutation(internal.chat.follows.functions.deleteFollowRowOfRemovedMember, { threadId, userId: targetUserId });

            context.log.event("chat.remove_thread_access", { removed: Boolean(access) });
        } finally {
            await context.runMutation(internal.agent.followup_suggestions.releaseFollowupRevoke, { claimedAt: revokeClaim, threadId });
        }
    });

// Toggle thread public visibility
export const toggleThreadVisibility = authMutation
    .use(rateLimit("sharing/update"))
    .input({
        isPublic: v.boolean(),
        threadId: v.id("threads"),
    })
    .output(v.object({ isPublic: v.boolean(), publicAccessToken: v.optional(v.string()) }))
    .mutation(async ({ args: { isPublic, threadId }, ctx: context }) => {
        const { userId } = context.user;

        // Check if user has admin access and get thread data in one call
        // Using checkThreadAccessWithData eliminates a duplicate thread fetch
        const accessResult = await context.runQuery(internal.chat.sharing.checkThreadAccessWithData, {
            requiredPermission: "admin",
            threadId,
            userId,
        });

        if (!accessResult.hasAccess || !accessResult.thread) {
            throw new LunoraError("FORBIDDEN", "Admin access required to change thread visibility");
        }

        // A locked chat is never published: its passcode would not protect the public copy.
        if (isPublic && isThreadLocked(accessResult.thread)) {
            throw new LunoraError("BAD_REQUEST", "Unlock and stop locking this chat before you share it.");
        }

        if (isPublic) {
            refuseHostThread(accessResult.thread, "made public");
        }

        const newToken = isPublic ? generateToken() : undefined;
        const previousToken = accessResult.thread.publicAccessToken;

        // Update thread visibility using component function
        await context.runMutation(internal.agent.threads.updateThreadVisibility, {
            actorId: userId,
            isPublic,
            publicAccessToken: newToken,
            threadId: threadId as Id<"threads">,
            viaAdmin: viaAdminOf(context.user),
        });

        // The anonymous share page resolves its token to this thread's shard
        // through `shardRoutes`; a rotated or withdrawn token stops routing.
        if (previousToken) {
            await deleteShardRoute(context, "thread-public", previousToken);
        }

        if (newToken && accessResult.thread.userId) {
            await setShardRoute(context, "thread-public", newToken, accessResult.thread.userId);
            await setShardRoute(context, "thread-share", threadId, accessResult.thread.userId);
        } else {
            await deleteShardRoute(context, "thread-share", threadId);
        }

        context.log.event("chat.toggle_thread_visibility", { isPublic, tokenIssued: newToken !== undefined });

        return {
            isPublic,
            publicAccessToken: newToken,
        };
    });

/** Share tokens are `crypto.randomUUID()` — anything far longer is not one. */
const MAX_PUBLIC_ACCESS_TOKEN_LENGTH = 128;

const vPublicThread = v.object({
    createdAt: v.number(),
    messages: v.array(vPublicThreadMessage),
    title: v.optional(v.string()),
    /** More rows exist than `MAX_PUBLIC_THREAD_ROWS`; only the latest are shown. */
    truncated: v.boolean(),
});

/**
 * The anonymous share page's only read (`/thread/$token`).
 *
 * Not-found, made-private, revoked (the token is rotated on every re-publish),
 * deleted and temporary all answer `null` alike, so a token probe learns nothing
 * beyond "not a live share". The output is an allow-list projection
 * (`chat/lib/public-thread.ts`): no thread id, user id, system prompt, tool
 * input/output, reasoning or user-uploaded file URL leaves here.
 */
export const getPublicThread = publicAction
    .input({
        publicAccessToken: v.sensitive(v.string().max(MAX_LENGTH.short)),
    })
    .use(rateLimit("share/view"))
    .output(v.from(v.union(vPublicThread, v.null())))
    .action(async ({ args: { publicAccessToken }, ctx: context }): Promise<Infer<typeof vPublicThread> | null> => {
        if (publicAccessToken.length === 0 || publicAccessToken.length > MAX_PUBLIC_ACCESS_TOKEN_LENGTH) {
            return null;
        }

        // The thread lives on its owner's shard, which an anonymous caller is
        // never admitted to. So the token is resolved to that shard here
        // (`shardRoutes`, `.global()`), and the read runs there as the system —
        // the internal query re-checks the token itself.
        const ownerId = await context.runQuery(internal.chat.sharing.getPublicThreadOwner, { publicAccessToken });

        if (!ownerId) {
            return null;
        }

        // Per-link bucket, now that the token is known to be a live link: a rate-limit row
        // is written only for a real share (see `shareLinkBucket`).
        await rateLimitGuard({
            ...context,
            identifier: await shareLinkBucket(publicAccessToken),
            rateLimitKey: "share/view",
            user: null,
        } as never);

        const thread = await callOnShard(internal.chat.sharing.readPublicThread, { publicAccessToken }, { shardKey: ownerId });

        context.log.event("chat.get_public_thread", { found: thread !== null });

        return thread;
    });

/**
 * The share token of a PUBLIC thread someone else owns, for `/chat/<id>` opened
 * by a signed-in viewer with no grant on it: they belong on `/thread/<token>`.
 *
 * Before per-user sharding the redacted `getThread` carried the token; now that
 * read lands on the viewer's OWN shard, where the thread is not. So the id is
 * resolved to its owner through `shardRoutes` (`thread-share`, kept by
 * `toggleThreadVisibility`) and the token read on that shard as the system —
 * the internal query answers only for a live public thread. Anything else is
 * `null`, which the page treats as not found.
 */
export const getThreadShareToken = authAction
    .use(rateLimit("sharing/create"))
    .input({ threadId: v.id("threads") })
    .output(v.union(v.string(), v.null()))
    .action(async ({ args: { threadId }, ctx: context }): Promise<string | null> => {
        const ownerId = await context.runQuery(internal.lib.shard_routes.getRouteOwner, { kind: "thread-share", value: threadId });

        if (!ownerId || ownerId === context.user.userId) {
            return null;
        }

        const token = await callOnShard(internal.chat.sharing.readThreadShareToken, { threadId }, { shardKey: ownerId });

        context.log.event("chat.get_thread_share_token", { found: token !== null });

        return token;
    });

/** Whether a chat's public link shows it. Not in the trash, and not while it is deleted for good, page by page, with the link's route perhaps still there. */
const isPubliclyReadable = (thread: Pick<Doc<"threads">, "deleted" | "deletingAt" | "isPublic" | "isTemporary">): boolean =>
    thread.isPublic === true && thread.deleted !== true && thread.deletingAt === undefined && thread.isTemporary !== true;

/** `getThreadShareToken`'s read, on the thread owner's shard. */
export const readThreadShareToken = internalQuery
    .input({ threadId: v.id("threads") })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args: { threadId }, ctx: context }): Promise<string | null> => {
        const thread = await systemDb(context).get("threads", threadId);

        if (!thread || !isPubliclyReadable(thread)) {
            return null;
        }

        return typeof thread.publicAccessToken === "string" && thread.publicAccessToken.length > 0 ? thread.publicAccessToken : null;
    });

export const getPublicThreadOwner = internalQuery
    .input({ publicAccessToken: v.sensitive(v.string()) })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args: { publicAccessToken }, ctx }) => await shardRouteOwner(ctx, "thread-public", publicAccessToken));

/** `getPublicThread`'s read, on the thread owner's shard. */
export const readPublicThread = internalQuery
    .input({
        publicAccessToken: v.sensitive(v.string()),
    })
    .output(v.from(v.union(vPublicThread, v.null())))
    .query(async ({ args: { publicAccessToken }, ctx: context }): Promise<Infer<typeof vPublicThread> | null> => {
        if (publicAccessToken.length === 0 || publicAccessToken.length > MAX_PUBLIC_ACCESS_TOKEN_LENGTH) {
            return null;
        }

        // The token is the capability: looked up past row-level security, then
        // admitted as the `public` view so the message reads below go through.
        const thread = await systemDb(context)
            .query("threads")
            .withIndex("by_publicAccessToken", (q) => q.eq("publicAccessToken", publicAccessToken))
            .first();

        if (!thread || !isPubliclyReadable(thread)) {
            return null;
        }

        admitThread(context, thread._id, "public");

        // Latest rows first, so a thread past the cap shows its most recent turns.
        // `toUIMessages` re-sorts ascending and groups tool rows into their turn.
        // A branched thread shows only its ACTIVE path, as in the app: sibling
        // replies share an `order`, and `toUIMessages` would merge them.
        const pathPage = await listActivePathPage(context, thread, { cursor: null, numItems: MAX_PUBLIC_THREAD_ROWS });
        const rows = pathPage
            ? { ...pathPage, page: pathPage.page.filter((row) => row.status === "success") }
            : await listMessagesByThreadIdHandler(context, {
                  order: "desc",
                  paginationOpts: { cursor: null, numItems: MAX_PUBLIC_THREAD_ROWS },
                  statuses: ["success"],
                  threadId: thread._id,
              });
        // Same re-brand as `getThreadUIMessages`: raw rows whose JSON columns the
        // generated model types as `unknown`, identical at runtime to `MessageDoc`.
        // A row masked in a shared thread (`maskOwner`) shows as the label here: a public viewer is nobody's author, so no term is
        // restored and none reaches the page.
        const viewedRows = await viewRowsFor(context, null, rows.page);
        // One read of the page's chat files, for the signing and for the screening verdicts both.
        const chatFiles = await loadChatFiles(context, referenceFileIds(viewedRows as unknown as ReferenceRow[]));
        const uiMessages = toUIMessages(await signDocsForDisplay(context, viewedRows as unknown as MessageDoc[], { chatFiles }));

        return {
            createdAt: thread._creationTime,
            messages: toPublicThreadMessages(withTurnFileIds(uiMessages, viewedRows as unknown as ReferenceRow[]), nsfwStatusesOf(chatFiles)),
            title: typeof thread.title === "string" && thread.title.length > 0 ? thread.title : undefined,
            truncated: !rows.isDone,
        };
    });
