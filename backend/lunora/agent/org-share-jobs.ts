/**
 * Ending organization shares (`agent/org-share.ts`, which holds the state table) that no procedure of the owner's is there to end.
 *
 * - Queued from better-auth's routes (`auth.ts`) on `__root__`, a page per run: an organization deleted
 *   ({@link eraseOrganizationShares}), a member who owns shared chats removed or gone ({@link pruneOrganizationShares}). They delete
 *   rows only, each by its own id: rows are immutable, so a newer share's row is never the one read. The thread's field stays,
 *   which fails closed (a field with no row grants nothing); the per-shard sweep clears it once it is old.
 * - A daily backstop on `__root__` ({@link sweepOrphanedOrganizationShares}) for the removals the queue never delivered.
 * - Two housekeeping sweeps on the owner's shard ({@link sweepOrgSharedFields}, {@link sweepOrgShareRows}), the only ones that can
 *   compare a field with its rows. Both only END things, both are age-gated, and neither ever writes a row.
 *
 * Access never waits for these: a read re-checks the field, the row and both memberships itself. Safe to run twice.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { currentUserShard, ROOT_SHARD_KEY } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { storedPage, storedRows } from "../lib/stored-row";
import { MERGE_MARKER_MAX_AGE_MS } from "../lib/account-moves";
import { mergedGuestTarget } from "../lib/shard-routes";
import { MAX_LENGTH } from "../lib/validators";
import { clearOrgSharedField, membersAmong, rowsOfThread, SHARE_GRACE_MS, shareMarkerAge } from "./org-share";

const shareLogger = logger.scope("org-share");

/**
 * Page sizes, set by the worst case in D1 statements (`.global()` tables only; a Worker invocation has 50, and the scheduler and
 * the owner's shard-local reads and writes cost none). A read is one statement and a delete is TWO, as the repo counts it
 * (`grant-revision.ts`: `WRITE_STATEMENTS`). Each job is planned under 25:
 *
 * - erase:  1 page read + at most ERASE_PAGE deletes             = 1 + 2 * 10 = 21
 * - prune:  1 page read + 1 membership read + PRUNE_PAGE deletes = 2 + 2 * 10 = 22
 * - sweep:  1 page read + 1 organization read + at most SWEEP_PAGE membership reads (one per organization in the page, each `IN`
 *           its owners) + at most SWEEP_PAGE deletes             = 2 + 7 + 2 * 7 = 23
 * - fields: 2 merge checks + 1 read of the page's rows by marker; the clears are shard-local = 3
 * - rows:   2 merge checks + 1 page read of the owner's rows + at most ROW_PAGE deletes     = 3 + 2 * 10 = 23
 */
export const ERASE_PAGE = 10;
export const PRUNE_PAGE = 10;
export const SWEEP_PAGE = 7;
export const FIELD_PAGE = 20;
export const ROW_PAGE = 10;
/** Rows one drain of a refiled chat's share rows reads and deletes: 1 read + 2 * 10 deletes = 21. */
export const DRAIN_PAGE = 10;

/**
 * Whether an account merge is running for the user: as the source (a guest whose merge has started, the mark `setThreadOrgShare`
 * also refuses on) or as the target (the merge's `importing` marker). It is read once per sweep page. A merge copies threads to the
 * target and clears them from the source before its global phase re-points the rows' owner, so for that while a sweep would find a
 * live row with no thread, or a field with no row, and end a share that is only moving. The sweeps wait for the merge to finish. A
 * guest joins no organization and so holds no share; this keeps the sweeps from depending on that.
 */
export const mergeRunning = async (ctx: MutationCtx, userId: string): Promise<boolean> => {
    const { page } = await ctx.db.accountMoves.findMany({ consistency: "primary", where: { userId } });
    const marked = page.some((row) => (row.kind === "merging" || row.kind === "importing") && row.createdAt > ctx.now - MERGE_MARKER_MAX_AGE_MS);

    return marked || (await mergedGuestTarget(ctx, userId)) !== null;
};

/**
 * One page of the owner's chats that name a share, on the owner's shard: a field whose marker has no row, and is older than the
 * grace, is cleared (by its own marker). The state that leaves one is a revoke whose field clear failed, or a row pruned or erased:
 * either way the chat must read as unshared, and the sweep never recreates a row, so a share the owner revoked can never come back
 * from here. A young marker is a share in flight (its row is inserted in the same mutation, but a commit takes a moment): left alone.
 */
const sweepFieldsPage = async (ctx: MutationCtx, cursor: string | null): Promise<void> => {
    const userId = currentUserShard();

    if (userId === undefined || (await mergeRunning(ctx, userId))) {
        return;
    }

    const page = await ctx.db
        .query("threads")
        .withIndex("by_user_and_orgSharedWith", (q) => q.eq("userId", userId).gt("orgSharedWith", ""))
        .paginate({ cursor, numItems: FIELD_PAGE });

    if (page.page.length > 0) {
        // One read of the page's rows, on the primary, by marker: a thread is settled while a row carries the marker its field carries.
        const markers = page.page.flatMap((thread) => (thread.orgShareId === undefined ? [] : [thread.orgShareId]));
        const { page: rows } =
            markers.length === 0
                ? { page: [] }
                : await ctx.db.threadShares.findMany({ consistency: "primary", limit: markers.length, where: { shareId: { in: markers } } });
        const settled = new Set(storedRows(rows).map((row) => row.shareId));
        const unsettled = page.page.filter(
            (thread) => (thread.orgShareId === undefined || !settled.has(thread.orgShareId)) && shareMarkerAge(thread.orgShareId, ctx.now) > SHARE_GRACE_MS,
        );

        for (const thread of unsettled) {
            await clearOrgSharedField(ctx, thread._id, { ifShareId: thread.orgShareId });
        }
    }

    if (!page.isDone) {
        await runAfterOnShard(ctx.scheduler, 0, internal.agent.org_share_jobs.sweepOrgSharedFieldsContinue, { cursor: page.continueCursor }, userId);
    }
};

/** Housekeeping sweep (`shardSweeps()`), on the owner's shard: fields whose share has no row (see {@link sweepFieldsPage}). */
export const sweepOrgSharedFields = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        await sweepFieldsPage(ctx, null);

        return null;
    });

/** The next page of {@link sweepOrgSharedFields}. */
export const sweepOrgSharedFieldsContinue = internalMutation
    .input({ cursor: v.string().max(MAX_LENGTH.cursor) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await sweepFieldsPage(ctx, args.cursor);

        return null;
    });

/**
 * One page of the owner's share rows, on the owner's shard (the thread rows are here): a row whose `shareId` is not its thread's
 * current marker, or whose thread is gone, is deleted, but only once the ROW itself is older than the grace. A row is inserted
 * moments before its field commits, so a young one with no field yet is a share in flight and is never touched; a leftover of a
 * failed commit or an earlier share is old, and goes.
 */
const sweepRowsPage = async (ctx: MutationCtx, cursor: string | null): Promise<void> => {
    const userId = currentUserShard();

    if (userId === undefined || (await mergeRunning(ctx, userId))) {
        return;
    }

    const rows = storedPage(await ctx.db.threadShares.findMany({ consistency: "primary", cursor, limit: ROW_PAGE, where: { ownerId: userId } }));

    const aged = rows.page.filter((candidate) => ctx.now - candidate.orgSharedAt > SHARE_GRACE_MS);

    for (const row of aged) {
        const thread = await ctx.db.get("threads", row.threadId);

        if (thread === null || thread.orgShareId !== row.shareId) {
            await ctx.db.delete("threadShares", row._id);
        }
    }

    if (!rows.isDone && rows.continueCursor) {
        await runAfterOnShard(ctx.scheduler, 0, internal.agent.org_share_jobs.sweepOrgShareRowsContinue, { cursor: rows.continueCursor }, userId);
    }
};

/** Housekeeping sweep (`shardSweeps()`), on the owner's shard: rows that are not their thread's current share (see {@link sweepRowsPage}). */
export const sweepOrgShareRows = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        await sweepRowsPage(ctx, null);

        return null;
    });

/** The next page of {@link sweepOrgShareRows}. */
export const sweepOrgShareRowsContinue = internalMutation
    .input({ cursor: v.string().max(MAX_LENGTH.cursor) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await sweepRowsPage(ctx, args.cursor);

        return null;
    });

/** An organization deleted: every one of its share rows goes. Rows are deleted as the page is read, so the next run starts from the top. */
export const eraseOrganizationShares = internalMutation
    .input({ organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { organizationId }, ctx }) => {
        const { page } = await ctx.db.threadShares.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { organizationId } });

        for (const row of storedRows(page)) {
            await ctx.db.delete("threadShares", row._id);
        }

        if (page.length >= ERASE_PAGE) {
            await ctx.scheduler.runAfter(0, internal.agent.org_share_jobs.eraseOrganizationShares, { organizationId });
        }

        return null;
    });

/**
 * A membership changed: the rows of owners who are no longer members go, a page at a time by cursor (the rows kept stay). Each row
 * is deleted by its own id; an owner who rejoined and shared again has a different, newer row, which this never read.
 */
export const pruneOrganizationShares = internalMutation
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)), organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { cursor, organizationId }, ctx }) => {
        const shares = storedPage(
            await ctx.db.threadShares.findMany({ consistency: "primary", cursor: cursor ?? null, limit: PRUNE_PAGE, where: { organizationId } }),
        );
        const owners = [...new Set(shares.page.map((row) => row.ownerId))];

        if (owners.length === 0) {
            return null;
        }

        // On a full page (duplicate member rows) an owner not returned may still be a member: its shares are kept (`membersAmong`).
        const { complete, present } = await membersAmong(ctx, organizationId, owners);
        const departed = complete ? shares.page.filter((share) => !present.has(share.ownerId)) : [];

        for (const row of departed) {
            await ctx.db.delete("threadShares", row._id);
        }

        if (!shares.isDone && shares.continueCursor) {
            await ctx.scheduler.runAfter(0, internal.agent.org_share_jobs.pruneOrganizationShares, { cursor: shares.continueCursor, organizationId });
        }

        return null;
    });

/** The organizations among `organizationIds` that still exist, in one read; `null` when it failed, which keeps every share (a failed read never deletes). */
const existingOrganizations = async (db: MutationCtx["db"], organizationIds: string[]): Promise<Set<string> | null> => {
    try {
        const { page } = await db.organization.findMany({
            consistency: "primary",
            limit: organizationIds.length,
            where: { _id: { in: organizationIds.map((id) => db.asId("organization", id)) } },
        });

        return new Set(page.map((organization) => organization._id as string));
    } catch (error) {
        shareLogger.error("Reading organizations during the share sweep failed; their shares are kept", { error });

        return null;
    }
};

/**
 * The daily backstop for the queued removals above (`crons.ts`): one page of every share row, by cursor, deleting those whose
 * organization is gone or whose owner is no longer a member. It repairs a removal whose enqueue failed after the membership or
 * organization had changed. Rows it keeps stay for the next run. Statements per page: see the arithmetic at the page sizes.
 */
export const sweepOrphanedOrganizationShares = internalMutation
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const shares = storedPage(await ctx.db.threadShares.findMany({ consistency: "primary", cursor: args.cursor ?? null, limit: SWEEP_PAGE }));
        const organizationIds = [...new Set(shares.page.map((row) => row.organizationId))];
        const existing = organizationIds.length === 0 ? new Set<string>() : await existingOrganizations(ctx.db, organizationIds);
        // The owners of each organization that still exists, read once per organization and exact (`IN` its owners in this page).
        const members = new Map<string, Set<string>>();
        // Organizations whose members could not be read: their shares are kept, as those of an unreadable organization are.
        const unreadable = new Set<string>();

        if (existing !== null) {
            const live = organizationIds.filter((id) => existing.has(id));

            for (const organizationId of live) {
                const owners = [...new Set(shares.page.filter((row) => row.organizationId === organizationId).map((row) => row.ownerId))];

                try {
                    const { complete, present } = await membersAmong(ctx, organizationId, owners);

                    // A full page (duplicate member rows) proves nothing about an owner it did not return: keep that organization's shares.
                    if (complete) {
                        members.set(organizationId, present);
                    } else {
                        unreadable.add(organizationId);
                    }
                } catch (error) {
                    shareLogger.error("Reading an organization's members during the share sweep failed; its shares are kept", { error, organizationId });
                    unreadable.add(organizationId);
                }
            }
        }

        // Kept unless the organization read worked and says it is gone, or says it exists without the owner.
        const orphans =
            existing === null
                ? []
                : shares.page.filter(
                      (row) => !unreadable.has(row.organizationId) && (!existing.has(row.organizationId) || !members.get(row.organizationId)?.has(row.ownerId)),
                  );

        for (const row of orphans) {
            await ctx.db.delete("threadShares", row._id);
        }

        if (!shares.isDone && shares.continueCursor) {
            await ctx.scheduler.runAfter(0, internal.agent.org_share_jobs.sweepOrphanedOrganizationShares, { cursor: shares.continueCursor });
        }

        return null;
    });

/** Queues {@link eraseOrganizationShares}. Never throws: the organization is already gone, and a read checks membership itself. */
export const queueOrganizationShareErase = async (organizationId: string): Promise<void> => {
    try {
        await enqueueJob(internal.agent.org_share_jobs.eraseOrganizationShares, { organizationId }, { shardKey: ROOT_SHARD_KEY });
    } catch (error) {
        shareLogger.error("Queueing a deleted organization's share removal failed", { error, organizationId });
    }
};

/**
 * Schedules {@link pruneOrganizationShares} with the transaction that deleted the memberships, so a rolled-back deletion
 * schedules nothing and a committed one cannot lose it.
 */
export const schedulePrune = async (ctx: Pick<MutationCtx, "scheduler">, organizationId: string): Promise<void> => {
    await runAfterOnShard(ctx.scheduler, 0, internal.agent.org_share_jobs.pruneOrganizationShares, { organizationId }, ROOT_SHARD_KEY);
};

/** Queues {@link pruneOrganizationShares} from outside a transaction (better-auth's route hook). Never throws: the membership change has already happened. */
export const queueOrganizationSharePrune = async (organizationId: string): Promise<void> => {
    try {
        await enqueueJob(internal.agent.org_share_jobs.pruneOrganizationShares, { organizationId }, { shardKey: ROOT_SHARD_KEY });
    } catch (error) {
        shareLogger.error("Queueing the pruning of an organization's shares failed", { error, organizationId });
    }
};

/**
 * The rest of a refiled chat's share rows, after the refile's own inline pass (`revokeOrgShare` reads a page): a chat re-shared many
 * times has more rows than one page, and each is a row of the organization the chat left. Deletes this chat's rows that its current marker
 * does not name, a page at a time, and schedules itself while a full page was read. Runs on the owner's shard; safe to run twice.
 */
export const drainThreadShareRows = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const userId = currentUserShard();
        const thread = await ctx.db.get("threads", args.threadId);

        // A chat this shard no longer holds (an account merge moved it after the drain was queued) has its rows on the destination, where they
        // may be current: nothing is deleted here. The row sweep ends a row whose chat is truly gone, once it is old.
        if (thread === null) {
            return null;
        }

        const found = await rowsOfThread(ctx, args.threadId);
        const rows = found.filter((row) => row.shareId !== thread.orgShareId);

        for (const row of rows) {
            await ctx.db.delete("threadShares", row._id);
        }

        if (userId !== undefined && rows.length > 0 && found.length >= DRAIN_PAGE) {
            await runAfterOnShard(ctx.scheduler, 0, internal.agent.org_share_jobs.drainThreadShareRows, { threadId: args.threadId }, userId);
        }

        return null;
    });
