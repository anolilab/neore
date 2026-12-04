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
import { clearOrgSharedField, isOrgMember, readOrgShare } from "./org-share";

const shareLogger = logger.scope("org-share");

/** Share rows one run looks at: each costs a delete, and a field clear scheduled on its owner's shard. */
const PAGE = 25;

/**
 * Clears `orgSharedWith` on the owner's shard, unless a share row exists by now: a re-share may have landed between the delete
 * that queued this and its run. Runs on the owner's shard.
 */
export const clearOrgShareField = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        if ((await readOrgShare(ctx, args.threadId, { primary: true })) === null) {
            await clearOrgSharedField(ctx, args.threadId);
        }

        return null;
    });

/** Chats one pass of {@link sweepOrgSharedFields} looks at: each costs a read of its share row on the primary. */
const FIELD_PAGE = 20;

const sweepFieldsPage = async (ctx: MutationCtx, cursor: string | null): Promise<void> => {
    const userId = currentUserShard();

    if (userId === undefined) {
        return;
    }

    const page = await ctx.db
        .query("threads")
        .withIndex("by_user_and_orgSharedWith", (q) => q.eq("userId", userId).gt("orgSharedWith", ""))
        .paginate({ cursor, numItems: FIELD_PAGE });

    for (const thread of page.page) {
        // The row is read on the primary, so a re-share that landed meanwhile keeps its field.
        if ((await readOrgShare(ctx, thread._id, { primary: true })) === null) {
            await clearOrgSharedField(ctx, thread._id);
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
        const { page } = await ctx.db.threadShares.findMany({ consistency: "primary", limit: PAGE, where: { organizationId } });

        for (const row of storedRows(page)) {
            await ctx.db.delete("threadShares", row._id);
            await runAfterOnShard(ctx.scheduler, 0, internal.agent.org_share_jobs.clearOrgShareField, { threadId: row.threadId }, row.ownerId);
        }

        if (page.length >= PAGE) {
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
            await ctx.db.threadShares.findMany({ consistency: "primary", cursor: cursor ?? null, limit: PAGE, where: { organizationId } }),
        );
        const owners = [...new Set(shares.page.map((row) => row.ownerId))];
        const { page: members } = await ctx.db.member.findMany({ consistency: "primary", limit: PAGE, where: { organizationId, userId: { in: owners } } });
        const stillMembers = new Set(storedRows(members).map((member) => member.userId));

        const departed = shares.page.filter((share) => !stillMembers.has(share.ownerId));

        for (const row of departed) {
            await ctx.db.delete("threadShares", row._id);
            await runAfterOnShard(ctx.scheduler, 0, internal.agent.org_share_jobs.clearOrgShareField, { threadId: row.threadId }, row.ownerId);
        }

        if (!shares.isDone && shares.continueCursor) {
            await ctx.scheduler.runAfter(0, internal.agent.org_share_jobs.pruneOrganizationShares, { cursor: shares.continueCursor, organizationId });
        }

        return null;
    });

/** Whether an organization still exists: `"unreadable"` when the read failed, which keeps the share (a failed read never deletes). */
const organizationState = async (db: MutationCtx["db"], organizationId: string): Promise<"exists" | "missing" | "unreadable"> => {
    try {
        return (await db.organization.findFirst({ consistency: "primary", where: { _id: db.asId("organization", organizationId) } })) === null
            ? "missing"
            : "exists";
    } catch (error) {
        shareLogger.error("Reading an organization during the share sweep failed; its shares are kept", { error, organizationId });

        return "unreadable";
    }
};

/**
 * The daily backstop for the queued removals above (`crons.ts`): one page of every share, by cursor, deleting those whose
 * organization is gone or whose owner is no longer a member, and clearing the field on the owner's shard. It repairs a
 * removal whose enqueue failed after the membership or organization had changed. Rows it keeps stay for the next run.
 */
export const sweepOrphanedOrganizationShares = internalMutation
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const shares = storedPage(await ctx.db.threadShares.findMany({ consistency: "primary", cursor: args.cursor ?? null, limit: PAGE }));

        for (const row of shares.page) {
            const organization = await organizationState(ctx.db, row.organizationId);

            if (organization === "unreadable" || (organization === "exists" && (await isOrgMember(ctx, row.organizationId, row.ownerId, { primary: true })))) {
                continue;
            }

            await ctx.db.delete("threadShares", row._id);
            await runAfterOnShard(ctx.scheduler, 0, internal.agent.org_share_jobs.clearOrgShareField, { threadId: row.threadId }, row.ownerId);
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
