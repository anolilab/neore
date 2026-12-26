/**
 * Pages in the GDPR export and account deletion.
 *
 * Wired into `gdpr/workflows/export-workflow.ts` ("collect-pages") and
 * `gdpr/workflows/deletion-workflow.ts` ("delete-user-pages"), following the
 * residual steps' contract (`gdpr/steps/residual-deletion-steps.ts`): at most
 * `BATCH` rows per table per call, `{ hasMore }` back, idempotent on retry.
 *
 * What is the user's:
 * - pages they own, with everything hanging off them (other people's comments
 *   and grants on those pages go too — the page they point at is gone);
 * - comments they wrote, grants they hold, their favorites and presence rows,
 *   on anyone's page: what is on another owner's shard is reached through the
 *   invite they accepted ({@link listJoinedPageOwners});
 * - version snapshots they authored on SOMEONE ELSE'S page hold that owner's
 *   content, so they stay — with the author id replaced by the deleted marker.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { BATCH, type BatchResult, full } from "../gdpr/batch";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { type ClaimRoute, SWEEP_CALL_BUDGET, sweepClaimOwners } from "../gdpr/owner-sweep";
import { callOnShard } from "../lib/cross-shard";
import { gdprLogger } from "../lib/logger";
import { MAX_LENGTH } from "../lib/validators";
import { deletePageRows } from "./functions";
import { MAX_PAGES_PER_USER } from "./logic";

/** Pages fully deleted per call: each drags its comments, versions and grants along. */
const PAGES_PER_CALL = 10;

const EXPORT_VERSIONS_PER_PAGE = 20;

/**
 * The owners whose pages the account joined, a page of accepted invites at a time, each with the id its rows on that owner's shard carry (the
 * account's own, or a guest's that merged into it). A person joins a page only by an invite (`sharing.ts#redeemPageInvite`).
 */
export const listJoinedPageOwners = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), limit: v.number(), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(v.object({ ownerId: v.string(), senderId: v.string() })),
        }),
    )
    .query(async ({ args: { cursor, limit, userId }, ctx }) => {
        const result = await ctx.db.pageInvites.findMany({ consistency: "primary", cursor: cursor ?? undefined, limit, where: { acceptedBy: userId } });
        const owners = new Map<string, ClaimRoute>();

        for (const { acceptedAs, ownerId } of result.page) {
            if (!ownerId) {
                continue;
            }

            const senderId = acceptedAs ?? userId;

            owners.set(`${ownerId}:${senderId}`, { ownerId, senderId });
        }

        return { continueCursor: result.continueCursor ?? null, isDone: result.isDone, page: [...owners.values()] };
    });

const COMMENTS_PER_EXPORT_PAGE = 200;

/** What the user's own shard and the global tables hold of their pages. */
export const collectOwnPagesForExport = internalQuery
    .input({ userId: v.string() })
    .output(v.object({ comments: v.array(v.any()), favorites: v.array(v.any()), grants: v.array(v.any()), pages: v.array(v.any()) }))
    .query(async ({ args: { userId }, ctx }) => {
        const [pages, comments, grants, favorites] = await Promise.all([
            ctx.db
                .query("pages")
                .withIndex("by_user", (q) => q.eq("userId", userId))
                .take(MAX_PAGES_PER_USER),
            ctx.db
                .query("pageComments")
                .withIndex("by_user", (q) => q.eq("userId", userId))
                .take(10_000),
            ctx.db.pageAccess.findMany({ limit: MAX_PAGES_PER_USER, where: { userId } }).then((result) => result.page),
            ctx.db
                .query("pageFavorites")
                .withIndex("by_user_and_page", (q) => q.eq("userId", userId))
                .take(MAX_PAGES_PER_USER),
        ]);

        const withVersions = await Promise.all(
            pages.map(async ({ publicAccessToken: _token, searchText: _search, ...page }) => {
                const versions = await ctx.db
                    .query("pageVersions")
                    .withIndex("by_page_and_created", (q) => q.eq("pageId", page._id))
                    .order("desc")
                    .take(EXPORT_VERSIONS_PER_PAGE);

                return { ...page, versions };
            }),
        );

        return {
            comments,
            favorites: favorites.map((favorite) => {
                return { createdAt: favorite.createdAt, pageId: favorite.pageId };
            }),
            grants: grants.map((grant) => {
                return { grantedAt: grant.grantedAt, pageId: grant.pageId, permission: grant.permission };
            }),
            pages: withVersions,
        };
    });

/** A page of the comments `authorId` wrote on the pages of this shard's owner. Without `anchorText`, which quotes the owner's page. */
export const listCommentsByAuthorForExport = internalQuery
    .input({ authorId: v.string().max(MAX_LENGTH.id), cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()) })
    .output(v.object({ continueCursor: v.union(v.string(), v.null()), isDone: v.boolean(), page: v.array(v.any()) }))
    .query(async ({ args: { authorId, cursor }, ctx }) => {
        const { continueCursor, isDone, page } = await ctx.db
            .query("pageComments")
            .withIndex("by_user", (q) => q.eq("userId", authorId))
            .paginate({ cursor, numItems: COMMENTS_PER_EXPORT_PAGE });

        return { continueCursor, isDone, page: page.map(({ anchorText: _anchorText, ...comment }) => comment) };
    });

/** {@link collectOwnPagesForExport} with the comments the user wrote on other people's pages, read from each owner's shard. */
export const collectPagesForExport = internalAction.input({ userId: v.string() }).action(async ({ args: { userId }, ctx }) => {
    const own = await ctx.runQuery(internal.pages.gdpr.collectOwnPagesForExport, { userId });
    const commentsOnOthersPages: unknown[] = [];
    const read = new Set<string>();
    let unreadableOwners = 0;
    let routeCursor: string | null = null;
    let routesDone = false;

    while (!routesDone) {
        const routes: { continueCursor: string | null; isDone: boolean; page: ClaimRoute[] } = await ctx.runQuery(internal.pages.gdpr.listJoinedPageOwners, {
            cursor: routeCursor,
            limit: BATCH,
            userId,
        });

        for (const { ownerId, senderId } of routes.page) {
            const key = `${ownerId}:${senderId}`;

            // Two pages of one owner are two invites, and their comments sit on the one shard.
            if (read.has(key)) {
                continue;
            }

            read.add(key);

            try {
                let cursor: string | null = null;
                let isDone = false;

                while (!isDone) {
                    const result: { continueCursor: string | null; isDone: boolean; page: unknown[] } = await callOnShard(
                        internal.pages.gdpr.listCommentsByAuthorForExport,
                        { authorId: senderId, cursor },
                        { shardKey: ownerId },
                    );

                    commentsOnOthersPages.push(...result.page);
                    cursor = result.continueCursor;
                    ({ isDone } = result);
                }
            } catch (error) {
                // One owner's shard that cannot be read must not fail the whole export, and the file says so (as the shared pins do).
                gdprLogger.error("Failed to read page comments from a page owner:", error);
                unreadableOwners += 1;
            }
        }

        routeCursor = routes.continueCursor;
        routesDone = routes.isDone;
    }

    return { ...own, commentsOnOthersPages, ...(unreadableOwners > 0 && { unreadableOwners }) };
});

/**
 * One batch of what the user wrote on pages this shard holds: their comments, presence, stars and the author id of their versions. Their own
 * pages are gone by then on their own shard; on another owner's shard this is all that is theirs ({@link erasePageTracesOnShard}). The ids in a
 * page's `lastEditedBy` and a comment's `resolvedBy` stay: they name no account once the user row is gone, and carry nothing else.
 */
const erasePageTraces = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const [comments, presence, authored, favorites] = await Promise.all([
        ctx.db
            .query("pageComments")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("pagePresence")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("pageVersions")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .take(BATCH),
        ctx.db
            .query("pageFavorites")
            .withIndex("by_user_and_page", (q) => q.eq("userId", userId))
            .take(BATCH),
    ]);

    // Replies by OTHER people under the user's root comment go with it, or
    // they would dangle under a missing root.
    for (const comment of comments) {
        if (comment.parentId === undefined) {
            const pageComments = await ctx.db
                .query("pageComments")
                .withIndex("by_page_and_created", (q) => q.eq("pageId", comment.pageId))
                .collect();
            const replies = pageComments.filter((reply) => reply.parentId === comment._id);

            for (const reply of replies) {
                await ctx.db.delete("pageComments", reply._id);
            }
        }

        await ctx.db.delete("pageComments", comment._id).catch(() => undefined);
    }

    for (const row of presence) {
        await ctx.db.delete("pagePresence", row._id);
    }

    for (const row of favorites) {
        await ctx.db.delete("pageFavorites", row._id);
    }

    for (const version of authored) {
        await ctx.db.patch("pageVersions", version._id, { userId: DELETED_USER_MARKER });
    }

    return { hasMore: [comments, presence, authored, favorites].some((rows) => full(rows)) };
};

/** {@link erasePageTraces} on another owner's shard, for {@link erasePageTracesOnOwnerShards}. */
export const erasePageTracesOnShard = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => await erasePageTraces(ctx, userId));

/** Accepted invites one sweep action reads, and one {@link deleteAcceptedPageInvites} deletes: two D1 statements a delete. */
const JOINED_PER_ACTION = 15;

/** Deletes the invites the account accepted on `ownerId`'s pages, once nothing of it is left on that shard. */
export const deleteAcceptedPageInvites = internalMutation
    .input({ accountId: v.string().max(MAX_LENGTH.id), ownerId: v.string().max(MAX_LENGTH.id), senderId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { accountId, ownerId, senderId }, ctx }) => {
        const { page } = await ctx.db.pageInvites.findMany({ consistency: "primary", limit: JOINED_PER_ACTION, where: { acceptedBy: accountId, ownerId } });

        for (const invite of page) {
            if ((invite.acceptedAs ?? accountId) === senderId) {
                await ctx.db.delete("pageInvites", invite._id);
            }
        }

        return null;
    });

/**
 * Erases what the user wrote on other people's pages, from each owner's shard, and then the invites that lead there. After
 * {@link deleteUserPages}, which removes their grants, so nothing new is written behind it.
 */
export const erasePageTracesOnOwnerShards = internalAction
    .input({ userId: v.string() })
    .output(v.object({ hasMore: v.boolean() }))
    .action(async ({ args: { userId }, ctx }) => {
        const { page } = await ctx.runQuery(internal.pages.gdpr.listJoinedPageOwners, { cursor: null, limit: JOINED_PER_ACTION, userId });

        await sweepClaimOwners(
            page,
            {
                dropRoute: async ({ ownerId, senderId }) => {
                    await ctx.runMutation(internal.pages.gdpr.deleteAcceptedPageInvites, { accountId: userId, ownerId, senderId });
                },
                eraseBatch: async ({ ownerId, senderId }) =>
                    await callOnShard(internal.pages.gdpr.erasePageTracesOnShard, { userId: senderId }, { shardKey: ownerId }),
            },
            { budget: SWEEP_CALL_BUDGET - 1 },
        );

        // An owner that is done is gone from the list, and one with more invites than a call deletes comes back: only an empty read ends it.
        return { hasMore: page.length > 0 };
    });

export const deleteUserPages = internalMutation
    .input({ userId: v.string() })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const owned = await ctx.db
            .query("pages")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .take(PAGES_PER_CALL);

        // Children first is not needed here: every page of the user goes, and
        // `deletePageRows` removes only rows keyed by the page itself.
        for (const page of owned) {
            await deletePageRows(ctx, page._id as Id<"pages">);
        }

        const traces = await erasePageTraces(ctx, userId);
        const [grants, invites] = await Promise.all([
            ctx.db.pageAccess.findMany({ limit: BATCH, where: { userId } }).then((result) => result.page),
            ctx.db.pageInvites.findMany({ limit: BATCH, where: { userId } }).then((result) => result.page),
        ]);

        for (const row of grants) {
            await ctx.db.delete("pageAccess", row._id);
        }

        for (const row of invites) {
            // One that somebody else accepted leads their own erasure to this page's owner: it stays, without who made it.
            await (row.acceptedBy === undefined || row.acceptedBy === userId
                ? ctx.db.delete("pageInvites", row._id)
                : ctx.db.patch("pageInvites", row._id, { userId: DELETED_USER_MARKER }));
        }

        return { hasMore: owned.length >= PAGES_PER_CALL || traces.hasMore || [grants, invites].some((rows) => full(rows)) };
    });
