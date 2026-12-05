/**
 * Ending organization shares (`agent/org-share.ts`) that no procedure of the owner's is there to end: an organization deleted,
 * a member who owns shared chats removed or gone. Queued from better-auth's routes (`auth.ts`) on `__root__`, a page per run.
 *
 * Access never waits for these: a read re-checks membership itself. They keep the table and the gate's join small, and clear
 * the thread field on the owner's shard, so a chat that lost its share reads as unshared again. Safe to run twice.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { currentUserShard, ROOT_SHARD_KEY } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { storedPage, storedRows } from "../lib/stored-row";
import { MAX_LENGTH } from "../lib/validators";
import { clearOrgSharedField, deleteShareRowIfSame, FINISH_RETRY, finishOrgShare as finishOrgShareRow, SHARE_GRACE_MS, shareMarkerAge } from "./org-share";

const shareLogger = logger.scope("org-share");

/**
 * Page sizes, set by the worst case in D1 statements (`.global()` tables only; a Worker invocation has 50, and the scheduler and
 * the owner's shard-local writes cost none):
 *
 * - erase:  1 page read + at most ERASE_PAGE deletes                       = 1 + 20 = 21
 * - prune:  1 page read + 1 membership read (`IN` the page's owners) + at most PRUNE_PAGE conditional deletes, 2 statements each
 *           (the delete names the row and its marker, so it reads the row again) = 2 + 2 * 10 = 22
 * - sweep:  1 page read + 1 organization read (`IN`) + at most SWEEP_PAGE membership reads (one per organization in the page,
 *           each `IN` its owners, so the answer is exact) + at most SWEEP_PAGE conditional deletes, 2 statements each
 *           = 2 + 7 + 2 * 7 = 23
 * - fields: 1 share read (`IN` the page's threads), the clears being shard-local                    = 1
 *
 * Each stays under 25 with room for the races that re-read.
 */
export const ERASE_PAGE = 20;
export const PRUNE_PAGE = 10;
export const SWEEP_PAGE = 7;

/**
 * Clears `orgSharedWith` on the owner's shard, but only while the thread still carries `shareId`, the marker of the share whose
 * row was deleted: a share written since has a fresh one, and this is then a no-op (compare and clear, in the owner's own
 * transaction, so it is atomic with the field read). A share still waiting for its row carries a marker of its own, which a clear
 * queued for the revoked row never matches, so this cannot undo a brand-new share. Runs on the owner's shard.
 */
export const clearOrgShareField = internalMutation
    .input({ shareId: v.optional(v.string()), threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await clearOrgSharedField(ctx, args.threadId, { ifShareId: args.shareId });

        return null;
    });

/** The row of a share whose field committed (`writeOrgShare`), on the owner's shard; a no-op when the share has been replaced since. */
export const finishOrgShare = internalMutation
    .input({ organizationId: v.string().max(MAX_LENGTH.id), shareId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await finishOrgShareRow(ctx, args, ctx.now);

        return null;
    });

/** Chats one pass of {@link sweepOrgSharedFields} looks at: their share rows are read in one statement. */
export const FIELD_PAGE = 20;

const sweepFieldsPage = async (ctx: MutationCtx, cursor: string | null): Promise<void> => {
    const userId = currentUserShard();

    if (userId === undefined) {
        return;
    }

    const page = await ctx.db
        .query("threads")
        .withIndex("by_user_and_orgSharedWith", (q) => q.eq("userId", userId).gt("orgSharedWith", ""))
        .paginate({ cursor, numItems: FIELD_PAGE });

    if (page.page.length > 0) {
        // One read of the page's rows, on the primary. A thread is settled only when its row carries the marker its field carries: a
        // re-share whose row step ran out of retries leaves the OLD row beside the NEW marker, and counts as missing like no row at all.
        const ids = page.page.map((thread) => thread._id);
        const { page: rows } = await ctx.db.threadShares.findMany({ consistency: "primary", limit: ids.length, where: { threadId: { in: ids } } });
        const rowMarkers = new Map(storedRows(rows).map((row) => [row.threadId as string, row.shareId]));

        // Only a field older than the grace: a share just written is field-only until its row step has run (`SHARE_GRACE_MS`).
        const unsettled = page.page.filter(
            (candidate) => rowMarkers.get(candidate._id) !== candidate.orgShareId && shareMarkerAge(candidate.orgShareId, ctx.now) > SHARE_GRACE_MS,
        );

        // Repair by running the row step again for the field's current marker, in a job of its own (each costs several statements): it
        // revalidates the owner, the organization and the chat, then writes or rewrites the row, or ends the share if it no longer
        // holds. The owner asked for this share, so it is completed, not cleared; and the step is idempotent, so a thread seen
        // again by the next sweep before it ran is harmless.
        for (const thread of unsettled) {
            // A field with no marker cannot be completed (nothing says which share it was): it only ever came from a failed write.
            if (thread.orgShareId === undefined) {
                await clearOrgSharedField(ctx, thread._id, { ifShareId: undefined });

                continue;
            }

            await runAfterOnShard(
                ctx.scheduler,
                0,
                internal.agent.org_share_jobs.finishOrgShare,
                { organizationId: thread.orgSharedWith as string, shareId: thread.orgShareId as string, threadId: thread._id },
                userId,
                FINISH_RETRY,
            );
        }
    }

    if (!page.isDone) {
        await runAfterOnShard(ctx.scheduler, 0, internal.agent.org_share_jobs.sweepOrgSharedFieldsContinue, { cursor: page.continueCursor }, userId);
    }
};

/**
 * Housekeeping sweep (`shardSweeps()`), on the owner's shard: a thread that names a share whose row is gone has its field cleared.
 * The queued clear (`clearOrgShareField`) can fail after the row was deleted, and the row-based sweep above cannot find the field.
 */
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

/** An organization deleted: every one of its shares goes. Rows are deleted as the page is read, so the next run starts from the top. */
export const eraseOrganizationShares = internalMutation
    .input({ organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { organizationId }, ctx }) => {
        const { page } = await ctx.db.threadShares.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { organizationId } });

        for (const row of storedRows(page)) {
            await ctx.db.delete("threadShares", row._id);
            await runAfterOnShard(
                ctx.scheduler,
                0,
                internal.agent.org_share_jobs.clearOrgShareField,
                { shareId: row.shareId, threadId: row.threadId },
                row.ownerId,
            );
        }

        if (page.length >= ERASE_PAGE) {
            await ctx.scheduler.runAfter(0, internal.agent.org_share_jobs.eraseOrganizationShares, { organizationId });
        }

        return null;
    });

/** A membership changed: the shares of owners who are no longer members go, a page at a time by cursor (the rows kept stay). */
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

        const { page: members } = await ctx.db.member.findMany({
            consistency: "primary",
            limit: owners.length,
            where: { organizationId, userId: { in: owners } },
        });
        const stillMembers = new Set(storedRows(members).map((member) => member.userId));

        const departed = shares.page.filter((share) => !stillMembers.has(share.ownerId));

        for (const row of departed) {
            // Only the row read here: an owner who rejoined and shared again between the read and this delete keeps the new share.
            if (!(await deleteShareRowIfSame(ctx, row))) {
                continue;
            }

            await runAfterOnShard(
                ctx.scheduler,
                0,
                internal.agent.org_share_jobs.clearOrgShareField,
                { shareId: row.shareId, threadId: row.threadId },
                row.ownerId,
            );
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
 * The daily backstop for the queued removals above (`crons.ts`): one page of every share, by cursor, deleting those whose
 * organization is gone or whose owner is no longer a member, and clearing the field on the owner's shard. It repairs a
 * removal whose enqueue failed after the membership or organization had changed. Rows it keeps stay for the next run.
 * Statements per page: see the arithmetic at the page sizes.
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
            const present = organizationIds.filter((id) => existing.has(id));

            for (const organizationId of present) {
                const owners = [...new Set(shares.page.filter((row) => row.organizationId === organizationId).map((row) => row.ownerId))];

                try {
                    const { page } = await ctx.db.member.findMany({
                        consistency: "primary",
                        limit: owners.length,
                        where: { organizationId, userId: { in: owners } },
                    });

                    members.set(organizationId, new Set(storedRows(page).map((member) => member.userId)));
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
            if (!(await deleteShareRowIfSame(ctx, row))) {
                continue;
            }

            await runAfterOnShard(
                ctx.scheduler,
                0,
                internal.agent.org_share_jobs.clearOrgShareField,
                { shareId: row.shareId, threadId: row.threadId },
                row.ownerId,
            );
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
