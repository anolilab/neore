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
 *   invite they accepted ({@link listJoinedPages});
 * - version snapshots they authored on SOMEONE ELSE'S page hold that owner's
 *   content, so they stay — with the author id replaced by the deleted marker.
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { BATCH, type BatchResult, full } from "../gdpr/batch";
import { pickFields, RECORD_PAGE_ROWS } from "../gdpr/records-export";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { SWEEP_CALL_BUDGET } from "../gdpr/owner-sweep";
import { callOnShard } from "../lib/cross-shard";
import { gdprLogger } from "../lib/logger";
import { MAX_LENGTH } from "../lib/validators";
import { deletePageRows } from "./functions";
import { MAX_PAGES_PER_USER } from "./logic";

/** Pages fully deleted per call: each drags its comments, versions and grants along. */
const PAGES_PER_CALL = 10;

const EXPORT_VERSIONS_PER_PAGE = 20;

/** An invite the account accepted, with every id its rows on that owner's shard can carry. */
const vJoinedPage = v.object({ authorIds: v.array(v.string()), inviteId: v.id("pageInvites"), ownerId: v.string() });

/**
 * The invites to other people's pages the account accepted, a page at a time: the one way to the shards it wrote on, since a person joins a
 * page only by an invite (`sharing.ts#redeemPageInvite`). A guest that merged into the account wrote under its own id before, and the account
 * under its id after, so both are named.
 */
export const listJoinedPages = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), limit: v.number(), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ continueCursor: v.union(v.string(), v.null()), isDone: v.boolean(), page: v.array(vJoinedPage) }))
    .query(async ({ args: { cursor, limit, userId }, ctx }) => {
        const result = await ctx.db.pageInvites.findMany({ consistency: "primary", cursor: cursor ?? undefined, limit, where: { acceptedBy: userId } });

        return {
            continueCursor: result.continueCursor ?? null,
            isDone: result.isDone,
            page: result.page.flatMap(({ _id, acceptedAs, ownerId }) =>
                ownerId ? [{ authorIds: [...new Set([acceptedAs ?? userId, userId])], inviteId: _id, ownerId }] : [],
            ),
        };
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
    let inviteCursor: string | null = null;
    let invitesDone = false;

    while (!invitesDone) {
        const invites: { continueCursor: string | null; isDone: boolean; page: Infer<typeof vJoinedPage>[] } = await ctx.runQuery(
            internal.pages.gdpr.listJoinedPages,
            { cursor: inviteCursor, limit: BATCH, userId },
        );

        const authors = invites.page.flatMap(({ authorIds, ownerId }) =>
            authorIds.map((authorId) => {
                return { authorId, ownerId };
            }),
        );

        for (const { authorId, ownerId } of authors) {
            const key = `${ownerId}:${authorId}`;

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
                        { authorId, cursor },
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

        inviteCursor = invites.continueCursor;
        invitesDone = invites.isDone;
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

/** Accepted invites one sweep action reads and {@link deletePageInvites} deletes: two D1 statements a delete. */
const JOINED_PER_ACTION = 15;

export const deletePageInvites = internalMutation
    .input({ inviteIds: v.array(v.id("pageInvites")) })
    .output(v.null())
    .mutation(async ({ args: { inviteIds }, ctx }) => {
        for (const inviteId of inviteIds) {
            await ctx.db.delete("pageInvites", inviteId);
        }

        return null;
    });

/**
 * Erases what the user wrote on other people's pages, from each owner's shard, and an owner's invites only once that shard holds nothing of
 * them: nothing else leads back there. After {@link deleteUserPages}, which removes their grants, so nothing new is written behind it. Stops
 * within `SWEEP_CALL_BUDGET` calls; the next action starts from the first invite left.
 */
export const erasePageTracesOnOwnerShards = internalAction
    .input({ userId: v.string() })
    .output(v.object({ hasMore: v.boolean() }))
    .action(async ({ args: { userId }, ctx }) => {
        const { page } = await ctx.runQuery(internal.pages.gdpr.listJoinedPages, { cursor: null, limit: JOINED_PER_ACTION, userId });
        // The read above is the first.
        let calls = 1;

        const invitesByOwner = Map.groupBy(page, (invite) => invite.ownerId);

        for (const [ownerId, joined] of invitesByOwner) {
            const authorIds = new Set(joined.flatMap((invite) => invite.authorIds));

            for (const authorId of authorIds) {
                let more = true;

                while (more) {
                    // Room for this batch and for the delete that ends the owner.
                    if (calls + 2 > SWEEP_CALL_BUDGET) {
                        return { hasMore: true };
                    }

                    ({ hasMore: more } = await callOnShard(internal.pages.gdpr.erasePageTracesOnShard, { userId: authorId }, { shardKey: ownerId }));
                    calls += 1;
                }
            }

            await ctx.runMutation(internal.pages.gdpr.deletePageInvites, { inviteIds: joined.map((invite) => invite.inviteId) });
            calls += 1;
        }

        // Only an empty read ends it: more invites than one action reads are behind these.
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

/** A page invite as the export carries it: the page, the access offered and its state. Never the token, the owner, nor the person on the other side of it. */
export const pageInviteRow = (row: Pick<Doc<"pageInvites">, "_id" | "acceptedAt" | "createdAt" | "expiresAt" | "pageId" | "permission" | "status">) => {
    return { ...pickFields(row, ["acceptedAt", "createdAt", "expiresAt", "pageId", "permission", "status"] as const), id: row._id as string };
};

/** One page of the invites the person made to their pages, for the export's records (`gdpr/records-section.ts`). */
export const collectPageInvitesSentForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), rows: v.array(v.any()) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db.pageInvites.findMany({
            ...(cursor !== undefined && cursor !== null && { cursor }),
            limit: RECORD_PAGE_ROWS,
            where: { userId },
        });

        return { cursor: page.isDone ? null : (page.continueCursor ?? null), rows: page.page.map((row) => pageInviteRow(row)) };
    });

/** One page of the invites to other people's pages the person accepted, for the export's records (`gdpr/records-section.ts`). */
export const collectPageInvitesAcceptedForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), rows: v.array(v.any()) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db.pageInvites.findMany({
            ...(cursor !== undefined && cursor !== null && { cursor }),
            limit: RECORD_PAGE_ROWS,
            where: { acceptedBy: userId },
        });

        return { cursor: page.isDone ? null : (page.continueCursor ?? null), rows: page.page.map((row) => pageInviteRow(row)) };
    });
