/**
 * The usage page's activity heatmap and per-skill breakdown.
 *
 * Both read `usageDaily`, a per-day rollup on the user's shard fed once per
 * reply through {@link recordReplyUsage}: by `afterRun` (`chat/lib/agent-run.ts`)
 * for interactive replies and group-chat speakers, by `runHeadlessAgent` for
 * tasks, triggers, evals, sub-agents and messenger replies, and by the Daily
 * Brief. Replies from before the rollup existed are filled in by the backfill
 * (`backfill.ts`). Never a scan of the user's messages: the heatmap reads at
 * most {@link HEATMAP_DAYS} total rows, the breakdown at most
 * {@link BREAKDOWN_ROW_LIMIT} per-skill rows, both through an index on
 * `(userId, …, date)`.
 *
 * A reply is counted once: `usageReplies` holds the key of every reply in the
 * rollup, so a redelivered record — or one the backfill already counted — adds
 * nothing.
 *
 * A reply in a thread that belongs to a project is also filed under that
 * project, as the thread stands when the record lands; moving the thread later
 * leaves its earlier usage where it was. The project breakdown and a project's
 * totals read those rows ({@link getProjectBreakdown}, {@link getProjectUsage}).
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { authQuery } from "../lib/crpc";
import { logger } from "../lib/logger";
import { noteRetentionWake } from "../lib/shard-housekeeping";
import { runAfterOnShard, runAfterWithRetry } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";
import { readableProject, readableProjectGrantsMeasured, readableProjectTitles, type ProjectTitleGrant } from "../projects/functions";
import { retentionExpiryOf } from "../gdpr/retention";
import { insertContributor } from "./cohorts";
import { deletionUnderwayOnPrimary, PROJECT_POSITION, TITLE_ID_BYTES, TITLE_PIECE_BYTES, USAGE_TITLE_STEP } from "./gdpr";
import { leadThreadOf } from "../sub-agents/worker-thread";
import type { Attribution, AttributionIncrement, ReplyUsageArgs, RollupIncrement } from "./activity-logic";
import {
    addDays,
    attributionRows,
    BREAKDOWN_ROW_LIMIT,
    foldDayTotals,
    foldProjectTotals,
    foldSkillTotals,
    HEATMAP_DAYS,
    isDayKey,
    ORGANIZATION_RECORD_LATE_MS,
    PROJECT_ROW_LIMIT,
    PROJECT_SKILL_KEY,
    RECORD_RETRY,
    remainderOf,
    RETRY_COUNTS_WITHIN_MS,
    sumRows,
    TOTAL_SKILL_KEY,
    withDayTotals,
} from "./activity-logic";

const usageLogger = logger.scope("usage");

/** A `YYYY-MM-DD` argument, refused at the boundary when it is anything else. */
const vDayKey = () => v.string().check(isDayKey, { message: "Expected a YYYY-MM-DD date", schema: { maxLength: 10, minLength: 10 } });

/** `skillKey`s the rollup keeps for itself; a reply never records under one. */
const RESERVED_SKILL_KEYS = new Set([PROJECT_SKILL_KEY, TOTAL_SKILL_KEY]);

type DbCtx = Pick<MutationCtx, "db">;

/** A context that only reads. */
type ReadCtx = Pick<MutationCtx | QueryCtx, "db">;

/** Whether the reply keyed `replyKey` is already in the user's rollup. */
export const isReplyRecorded = async (ctx: DbCtx, userId: string, replyKey: string): Promise<boolean> =>
    (await ctx.db.usageReplies.findFirst({ where: { replyKey, userId } })) !== null;

/** `withoutProject`: the reply was counted while its project could not be read; a retry still files the project. */
export const markReplyRecorded = async (ctx: DbCtx, userId: string, replyKey: string, at: number, withoutProject = false): Promise<void> => {
    await ctx.db.insert("usageReplies", { recordedAt: at, replyKey, userId, ...(withoutProject && { withoutProject: true }) });
};

/** Where a reply in `thread` is filed besides the total: its project. */
const attributionOf = (thread: { projectId?: string | null } | null): Attribution => (thread?.projectId ? { projectKey: thread.projectId } : {});

/** Sub-agent threads started from sub-agent threads followed up to a lead with a project, at most. */
const LEAD_HOPS = 4;

/**
 * What replies in `threadId` are filed under: its project, or — for a sub-agent's or worker's thread, which is in no
 * project — its lead thread's, followed through nested runs. A run whose link has been pruned (`subAgentRuns`
 * retention) has no lead to follow, and counts under no project.
 */
const threadProject = async (ctx: ReadCtx, threadId: string): Promise<Attribution> => {
    // From the primary: a thread moved to another project must file its reply under the new one, not the one a lagging replica still shows.
    let current: { projectId?: string | null } | null = await ctx.db.threads.findFirst({
        consistency: "primary",
        where: { _id: threadId as Id<"threads"> },
    });
    let currentId = threadId;

    for (let hop = 0; hop < LEAD_HOPS && current && !current.projectId; hop += 1) {
        const lead = await leadThreadOf(ctx, currentId);

        if (lead === undefined) {
            break;
        }

        currentId = lead;
        // From the primary, as the first read: a lead moved to another project files the child's reply under the new one.
        current = await ctx.db.threads.findFirst({ consistency: "primary", where: { _id: lead as Id<"threads"> } });
    }

    return attributionOf(current);
};

/**
 * `attribution` as `userId` may file it: without a project they cannot open (a confirmed lack of access — a teammate's
 * personal project, or an organization they have left). A read that fails throws: the caller counts the total without the
 * project and retries the project (`RECORD_RETRY`), never filing it as if the user had no access. The project's organization comes
 * from the same read, so an organization is never a separate read after the reply's rows are written; an organization in
 * `attribution` is ignored, as it was not read here.
 */
const readableAttribution = async (ctx: MutationCtx | QueryCtx, attribution: Attribution, userId: string): Promise<Attribution> => {
    if (attribution.projectKey === undefined) {
        return {};
    }

    // From the primary: a replica that still holds a project's old organization would file the reply under it.
    const project = await readableProject(ctx, attribution.projectKey as Id<"projects">, userId, { primary: true });

    if (!project) {
        return {};
    }

    return {
        projectKey: attribution.projectKey,
        ...(project.organizationId && { organizationId: project.organizationId }),
    };
};

/** What `userId`'s reply in `threadId` is filed under: the thread's (or its lead's) project, when they can open it. */
const attributionFor = async (ctx: MutationCtx | QueryCtx, threadId: string | undefined, userId: string): Promise<Attribution> =>
    threadId === undefined || threadId.length === 0 ? {} : await readableAttribution(ctx, await threadProject(ctx, threadId), userId);

// The organization a forwarded attribution carries is only for the record's shape: `readableAttribution` reads it again where the reply lands.
const vAttribution = v.object({ organizationId: v.optional(v.string()), projectKey: v.optional(v.string()) });

/**
 * Records a reply under the organization its project belonged to when the reply was counted (`readableAttribution`): a row with the
 * reply's instant and that organization, so a later move of the project does not change what the organization's view shows. A reply
 * has one row. A reply whose project could not be read when it was counted gets no row (`countedLate`). No read of the project happens
 * here, so nothing that can fail runs after the reply's total is written.
 */
const recordOrganizationReply = async (
    ctx: MutationCtx,
    reply: { at: number; costMicrodollars: number; organizationId?: string; projectKey: string; replyKey: string; tokens: number; userId: string },
): Promise<void> => {
    // A personal project has no organization, and so no row. Nor does a reply recorded too long after it was made: the organization view
    // may already show its week (`ORGANIZATION_RECORD_LATE_MS`), and the row would change that week's total by this one reply.
    if (!reply.organizationId || ctx.now - reply.at > ORGANIZATION_RECORD_LATE_MS) {
        return;
    }

    const { organizationId } = reply;

    // From the primary: a lagging replica would count a redelivered reply twice. The first count of a reply runs once: its marker is written in
    // the same mutation, and a redelivery finds the marker and writes nothing here. So a read that fails is not a reason to leave the row
    // out (a failure must not cost the reply's organization usage); the marker is what stops a second copy.
    let existing: unknown;

    try {
        existing = await ctx.db.usageOrganizationReplies.findFirst({
            consistency: "primary",
            where: { replyKey: reply.replyKey, userId: reply.userId },
        });
    } catch (error) {
        usageLogger.warn("[usage] the organization ledger's duplicate check failed; the row is written, the reply's marker guards a second copy", {
            error,
            userId: reply.userId,
        });
    }

    if (existing) {
        // A redelivery repairs the entry too: the first delivery may have failed to book it, and the reply is then in the ledger already.
        await bookContributor(ctx, { at: reply.at, organizationId, userId: reply.userId });

        return;
    }

    await ctx.db.insert("usageOrganizationReplies", {
        at: reply.at,
        costMicrodollars: reply.costMicrodollars,
        organizationId: reply.organizationId,
        projectKey: reply.projectKey,
        replyKey: reply.replyKey,
        tokens: reply.tokens,
        userId: reply.userId,
    });

    // The shard's next wake for this row's expiry (`gdpr/retention.ts`): a shard with no other timed work would otherwise never wake for it.
    const expiresAt = retentionExpiryOf({ ledgerAt: reply.at });

    if (expiresAt !== undefined) {
        await noteRetentionWake(ctx, expiresAt);
    }

    await bookContributor(ctx, { at: reply.at, organizationId, userId: reply.userId });
};

/**
 * Books the member's contributor entry under the organization, when they have none yet. The entry is set after the reply's mutation commits,
 * by `reconcileOrganizationContributor` on the member's shard: a mutation that aborts then leaves no entry, and one that commits gets it.
 * Where the reconcile cannot be scheduled, the entry is booked here instead. Booking never costs the reply's total.
 */
const bookContributor = async (ctx: MutationCtx, reply: { at: number; organizationId: string; userId: string }): Promise<void> => {
    // A read that fails is taken as not listed: the reconcile only sets the entry to match the rows, so running it when there is one is harmless.
    let listed: unknown;

    try {
        // The primary: a stale hit on an entry pruning just removed would skip the reconcile that restores it, and the row would stay out of
        // the view until the member's next reply.
        listed = await ctx.db.usageOrganizationContributors.findFirst({
            consistency: "primary",
            where: { organizationId: reply.organizationId, userId: reply.userId },
        });
    } catch (error) {
        usageLogger.warn("[usage] the organization contributor read failed; the reconcile settles it", { error, userId: reply.userId });
    }

    if (listed) {
        return;
    }

    try {
        await runAfterOnShard(
            ctx.scheduler,
            0,
            internal.usage.organization.reconcileOrganizationContributor,
            { organizationId: reply.organizationId, userId: reply.userId },
            reply.userId,
            RECORD_RETRY,
        );
    } catch (error) {
        usageLogger.warn("[usage] the organization contributor reconcile could not be scheduled; booking the entry here", { error, userId: reply.userId });

        try {
            await insertContributor(ctx, { createdAt: reply.at, organizationId: reply.organizationId, userId: reply.userId });
        } catch (bookingError) {
            usageLogger.warn("[usage] the organization contributor could not be booked; the next reply books it", {
                error: bookingError,
                userId: reply.userId,
            });
        }
    }
};

/** Adds `increments` to the user's per-day project rows. */
const addToAttributionRollup = async (ctx: DbCtx, userId: string, increments: ReadonlyArray<AttributionIncrement>, at: number): Promise<void> => {
    for (const { costMicrodollars, date, projectKey, reasoningTokens, replies, skillKey, tokens } of attributionRows(increments)) {
        const existing = await ctx.db.usageDaily.findFirst({ where: { date, projectKey, skillKey, userId } });

        if (existing) {
            await ctx.db.patch("usageDaily", existing._id, {
                costMicrodollars: existing.costMicrodollars + costMicrodollars,
                replies: existing.replies + replies,
                tokens: existing.tokens + tokens,
                updatedAt: at,
                ...(reasoningTokens !== undefined && { reasoningTokens: (existing.reasoningTokens ?? 0) + reasoningTokens }),
            });
        } else {
            await ctx.db.insert("usageDaily", {
                costMicrodollars,
                date,
                projectKey,
                replies,
                skillKey,
                tokens,
                updatedAt: at,
                userId,
                ...(reasoningTokens !== undefined && { reasoningTokens }),
            });
        }
    }
};

/**
 * Adds `increments` (and their day totals) to the user's rows. `renames` lets an
 * increment's `skillName` replace an existing row's — the live path does, so a
 * renamed skill reads by its current name; the backfill's names are older than
 * whatever a row already holds and only label rows it creates.
 */
export const addToRollup = async (ctx: DbCtx, userId: string, increments: ReadonlyArray<RollupIncrement>, at: number, renames: boolean): Promise<void> => {
    for (const increment of withDayTotals(increments)) {
        const { costMicrodollars, date, reasoningTokens, replies, skillKey, skillName, tokens } = increment;
        const existing = await ctx.db.usageDaily.findFirst({ where: { date, skillKey, userId } });

        if (existing) {
            await ctx.db.patch("usageDaily", existing._id, {
                costMicrodollars: existing.costMicrodollars + costMicrodollars,
                replies: existing.replies + replies,
                tokens: existing.tokens + tokens,
                updatedAt: at,
                ...(reasoningTokens !== undefined && { reasoningTokens: (existing.reasoningTokens ?? 0) + reasoningTokens }),
                ...(renames && skillName !== undefined && { skillName }),
            });
        } else {
            await ctx.db.insert("usageDaily", {
                costMicrodollars,
                date,
                replies,
                skillKey,
                tokens,
                updatedAt: at,
                userId,
                ...(reasoningTokens !== undefined && { reasoningTokens }),
                ...(skillName !== undefined && { skillName }),
            });
        }
    }
};

/**
 * One finished reply: adds to the day's total row and to the day's row for the
 * skill that answered, once per `replyKey`. `at` is the caller's clock, so the
 * handler stays deterministic.
 */
export const recordReplyUsage = internalMutation
    .input({
        at: v.number(),
        costMicrodollars: v.number(),
        date: v.string(),
        /** The project could not be read where the record was sent from: count the total now, and file no project. */
        projectUnread: v.optional(v.boolean()),
        reasoningTokens: v.optional(v.number()),
        replyKey: v.string(),
        /** A record sent by a retry: with the reply's key missing it counts the reply only while the reply is recent. */
        retry: v.optional(v.boolean()),
        skillKey: v.string(),
        skillName: v.optional(v.string()),
        // Worked out where the thread is readable when the reply ran in another user's thread (`forwardReplyUsage`).
        threadAttribution: v.optional(vAttribution),
        threadId: v.optional(v.string()),
        tokens: v.number(),
        userId: v.string(),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        if (!isDayKey(args.date) || RESERVED_SKILL_KEYS.has(args.skillKey) || args.replyKey.length === 0) {
            return null;
        }

        // A row written behind the deletion workflow's step would survive the erasure.
        if (await deletionUnderwayOnPrimary(ctx, args.userId)) {
            return null;
        }

        const costMicrodollars = Math.max(0, Math.round(args.costMicrodollars));
        const tokens = Math.max(0, Math.round(args.tokens));
        const reasoning = args.reasoningTokens === undefined ? {} : { reasoningTokens: Math.max(0, Math.round(args.reasoningTokens)) };

        // A project read by the caller is checked again here: access revoked since that read files none.
        const attributionNow = async (): Promise<Attribution> =>
            args.threadAttribution === undefined
                ? await attributionFor(ctx, args.threadId, args.userId)
                : await readableAttribution(ctx, args.threadAttribution, args.userId);
        // `countedLate`: the reply's total went in without its project, and the project is filed now. Its organization is the one it has
        // now, not the one the reply had when it was made, so no organization row is written for it: the reply stays out of the organization
        // view, as the recording-time rule (`recordOrganizationReply`) requires.
        const fileProject = async (attribution: Attribution, { countedLate = false }: { countedLate?: boolean } = {}): Promise<void> => {
            if (attribution.projectKey === undefined) {
                return;
            }

            await addToAttributionRollup(
                ctx,
                args.userId,
                [{ costMicrodollars, date: args.date, projectKey: attribution.projectKey, replies: 1, tokens, ...reasoning }],
                args.at,
            );
            await recordOrganizationReply(ctx, {
                at: args.at,
                costMicrodollars,
                ...(!countedLate && { organizationId: attribution.organizationId }),
                projectKey: attribution.projectKey,
                replyKey: args.replyKey,
                tokens,
                userId: args.userId,
            });
        };
        const countTotal = async (): Promise<void> => {
            await addToRollup(
                ctx,
                args.userId,
                [
                    {
                        costMicrodollars,
                        date: args.date,
                        replies: 1,
                        skillKey: args.skillKey,
                        tokens,
                        ...reasoning,
                        ...(args.skillName !== undefined && { skillName: args.skillName }),
                    },
                ],
                args.at,
                true,
            );
        };
        const recorded = await ctx.db.usageReplies.findFirst({ where: { replyKey: args.replyKey, userId: args.userId } });

        // A redelivered job, or a reply the totals backfill already counted: counted once. A reply the backfill counted
        // stays under "No project" (project usage starts at deploy, `usage/AGENTS.md`). One counted without its project
        // (its read failed) is filed here once its project reads: a failed read throws, and the scheduler retries this.
        // One a late retry's record noted (`awaitingTotal`) is counted now, by its first record, with the noted project.
        if (recorded) {
            // The project of a reply counted without it: the one a late retry noted on the key, else the thread's.
            const projectNow = async (): Promise<Attribution> =>
                recorded.deferredProjectKey === undefined
                    ? await attributionNow()
                    : await readableAttribution(ctx, { projectKey: recorded.deferredProjectKey }, args.userId);

            if (recorded.awaitingTotal === true && args.retry !== true) {
                await countTotal();

                // The noted project, checked again: access revoked since files none. A check that fails never costs the
                // total, counted already: the reply is marked without its project, and the project is tried again.
                let project: Attribution | undefined;

                try {
                    project = await projectNow();
                } catch (error) {
                    usageLogger.warn("[usage] the noted project could not be read; counting the reply now and trying the project again", {
                        error,
                        replyKey: args.replyKey,
                    });
                    await ctx.db.patch("usageReplies", recorded._id, { awaitingTotal: false, withoutProject: true });
                    await runAfterWithRetry(
                        ctx.scheduler,
                        RECORD_RETRY.baseMs,
                        internal.usage.activity.recordReplyUsage,
                        { ...args, retry: true },
                        RECORD_RETRY,
                    ).catch((bookingError: unknown) => {
                        usageLogger.warn("[usage] the project retry could not be booked; the reply stays without its project", {
                            error: bookingError,
                            replyKey: args.replyKey,
                        });
                    });
                }

                // Only the access check is guarded: the project row and the flag are written once it has answered.
                if (project !== undefined) {
                    await fileProject(project);
                    await ctx.db.patch("usageReplies", recorded._id, { awaitingTotal: false });
                }
            } else if (recorded.withoutProject === true && (args.projectUnread !== true || args.retry === true)) {
                // A retry: a read that fails throws, and the scheduler runs it again (`RECORD_RETRY`).
                await fileProject(await projectNow(), { countedLate: true });
                await ctx.db.patch("usageReplies", recorded._id, { withoutProject: false });
            }

            return null;
        }

        // A retry's record whose reply is no longer known: a recent reply's record simply has not landed yet, so this one
        // counts it. An old one may have had its key pruned after its total was counted, or its first record may still be
        // on its way: it counts nothing, and notes the project it read on the key, so a first record still to come counts
        // the total with it (`RETRY_COUNTS_WITHIN_MS`). A pruned reply's note is pruned in turn.
        if (args.retry === true && ctx.now - args.at > RETRY_COUNTS_WITHIN_MS) {
            const attribution = await attributionNow();

            // Stamped with when it is written, so the prune keeps it as long as any key, for the first record to find.
            await ctx.db.insert("usageReplies", {
                awaitingTotal: true,
                recordedAt: ctx.now,
                replyKey: args.replyKey,
                userId: args.userId,
                ...(attribution.projectKey !== undefined && { deferredProjectKey: attribution.projectKey }),
            });

            return null;
        }

        // The total and skill rows land now, whatever the project read does: a read that fails counts the reply without
        // its project and tries the project again on its own (`RECORD_RETRY`).
        let attribution: Attribution = {};
        let projectUnread = args.projectUnread === true;

        if (!projectUnread) {
            try {
                attribution = await attributionNow();
            } catch (error) {
                usageLogger.warn("[usage] the reply's project could not be read; counting it now and trying the project again", {
                    error,
                    replyKey: args.replyKey,
                    threadId: args.threadId,
                    userId: args.userId,
                });
                projectUnread = true;
                // Booking the retry never costs the total: if it fails, the reply is counted without its project.
                await runAfterWithRetry(
                    ctx.scheduler,
                    RECORD_RETRY.baseMs,
                    internal.usage.activity.recordReplyUsage,
                    { ...args, retry: true },
                    RECORD_RETRY,
                ).catch((bookingError: unknown) => {
                    usageLogger.warn("[usage] the project retry could not be booked; the reply stays without its project", {
                        error: bookingError,
                        replyKey: args.replyKey,
                    });
                });
            }
        }

        await markReplyRecorded(ctx, args.userId, args.replyKey, args.at, projectUnread);
        await countTotal();

        await fileProject(attribution);

        return null;
    });

/**
 * A reply that ran in another user's thread (shared with the replier) is recorded on the replier's own shard, where the
 * thread is not stored. This runs first on the thread's shard, works out the thread's project, and forwards the
 * record to the replier's shard with it.
 */
export const forwardReplyUsage = internalMutation
    .input({
        at: v.number(),
        costMicrodollars: v.number(),
        date: v.string(),
        /** A retry for the project alone: the reply's total has been sent already. */
        projectRetry: v.optional(v.boolean()),
        reasoningTokens: v.optional(v.number()),
        replyKey: v.string(),
        skillKey: v.string(),
        skillName: v.optional(v.string()),
        threadId: v.string(),
        tokens: v.number(),
        userId: v.string(),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { projectRetry, ...usage } = args;
        let threadAttribution: Attribution;

        try {
            threadAttribution = await attributionFor(ctx, usage.threadId, usage.userId);
        } catch (error) {
            // A retry that fails again throws, and the scheduler runs it again (`RECORD_RETRY`).
            if (projectRetry === true) {
                throw error;
            }

            // The total and skill rows go now, without the project; the project is tried again from here.
            usageLogger.warn("[usage] the thread's project could not be read; forwarding the reply's total and trying the project again", {
                error,
                replyKey: usage.replyKey,
                threadId: usage.threadId,
                userId: usage.userId,
            });
            await runAfterOnShard(ctx.scheduler as never, 0, internal.usage.activity.recordReplyUsage, { ...usage, projectUnread: true }, usage.userId);
            // Booking the retry never costs the total sent above: if it fails, the reply stays without its project.
            await runAfterWithRetry(
                ctx.scheduler,
                RECORD_RETRY.baseMs,
                internal.usage.activity.forwardReplyUsage,
                { ...usage, projectRetry: true },
                RECORD_RETRY,
            ).catch((bookingError: unknown) => {
                usageLogger.warn("[usage] the project retry could not be booked; the reply stays without its project", {
                    error: bookingError,
                    replyKey: usage.replyKey,
                });
            });

            return null;
        }

        // A retry's record is a full one: nothing orders it after the total record the first try sent, and the reply's
        // key keeps whichever lands second from counting the total again. Marked as a retry, it counts nothing for a reply
        // old enough that its key may have been pruned.
        const record: ReplyUsageArgs & { retry?: boolean; threadAttribution: Attribution } = {
            ...usage,
            threadAttribution,
            ...(projectRetry === true && { retry: true }),
        };

        // A retry's record may find the reply counted without its project and re-check access: a read that fails there
        // throws, so it runs under the same retry policy as the local path's retry.
        await runAfterOnShard(
            ctx.scheduler as never,
            0,
            internal.usage.activity.recordReplyUsage,
            { ...record },
            usage.userId,
            projectRetry === true ? RECORD_RETRY : undefined,
        );

        return null;
    });

/**
 * The heatmap: one entry per active day in the 53 weeks ending `toDate` (the
 * viewer's today), plus the first day the rollup has for the user.
 */
export const getActivityHeatmap = authQuery
    .input({ toDate: vDayKey() })
    .output(
        v.object({
            days: v.array(
                v.object({ costMicrodollars: v.number(), date: v.string(), reasoningTokens: v.optional(v.number()), replies: v.number(), tokens: v.number() }),
            ),
            trackingSince: v.optional(v.string()),
        }),
    )
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const fromDate = addDays(args.toDate, -(HEATMAP_DAYS - 1));
        const [recent, first] = await Promise.all([
            ctx.db.usageDaily.findMany({
                limit: HEATMAP_DAYS + 7,
                orderBy: [{ date: "desc" }],
                where: { date: { gte: fromDate, lte: args.toDate }, skillKey: TOTAL_SKILL_KEY, userId },
            }),
            ctx.db.usageDaily.findFirst({ orderBy: [{ date: "asc" }], where: { skillKey: TOTAL_SKILL_KEY, userId } }),
        ]);

        return {
            days: foldDayTotals(recent.page),
            ...(first && { trackingSince: first.date }),
        };
    });

/**
 * Replies, tokens and cost per skill from `fromDate` on. `truncated` is set when
 * the window held more rows than one read takes — the oldest days are the ones
 * left out.
 */
export const getSkillBreakdown = authQuery
    .input({ fromDate: vDayKey() })
    .output(
        v.object({
            skills: v.array(
                v.object({
                    costMicrodollars: v.number(),
                    reasoningTokens: v.optional(v.number()),
                    replies: v.number(),
                    skillKey: v.string(),
                    skillName: v.optional(v.string()),
                    tokens: v.number(),
                }),
            ),
            truncated: v.boolean(),
        }),
    )
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const rows = await ctx.db.usageDaily.findMany({
            limit: BREAKDOWN_ROW_LIMIT,
            orderBy: [{ date: "desc" }],
            // Project rows are another breakdown's; they must not use up this read's bound.
            where: { date: { gte: args.fromDate }, skillKey: { ne: PROJECT_SKILL_KEY }, userId },
        });

        return {
            skills: foldSkillTotals(rows.page),
            truncated: rows.page.length >= BREAKDOWN_ROW_LIMIT,
        };
    });

const vTotals = { costMicrodollars: v.number(), reasoningTokens: v.optional(v.number()), replies: v.number(), tokens: v.number() };

/** Projects one breakdown names, costliest first; the rest are summed as `otherProjects`, with no title read. */
const PROJECTS_LISTED = 100;

/** Total rows one project breakdown sums: one a day, two years of them. */
const TOTAL_ROW_LIMIT = HEATMAP_DAYS * 2;

/** Total rows from `fromDate` on, summed: one per day, so a year is a bounded read. */
const totalSince = async (ctx: Pick<QueryCtx, "db">, userId: string, fromDate: string) => {
    // One row past the limit tells a full read from a cut one.
    const read = await ctx.db.usageDaily.findMany({
        limit: TOTAL_ROW_LIMIT + 1,
        orderBy: [{ date: "desc" }],
        where: { date: { gte: fromDate }, skillKey: TOTAL_SKILL_KEY, userId },
    });
    const truncated = read.page.length > TOTAL_ROW_LIMIT;
    const page = read.page.slice(0, TOTAL_ROW_LIMIT);

    // When the read stopped short, the total covers only from its oldest day on: whatever is summed beside it must too.
    return { coveredFrom: truncated ? page.at(-1)?.date : undefined, rows: page, total: sumRows(page), truncated };
};

/**
 * Replies, tokens and cost per project from `fromDate` on, with what no project
 * accounts for (`noProject`) and the overall `total` — the projects and
 * `noProject` add up to it. A project the caller can no longer read has no
 * `title`. Past the {@link PROJECTS_LISTED} costliest projects, the rest are summed as `otherProjects`. `truncated` as in {@link getSkillBreakdown}.
 */
export const getProjectBreakdown = authQuery
    .input({ fromDate: vDayKey() })
    .output(
        v.object({
            noProject: v.object({ ...vTotals }),
            otherProjects: v.optional(v.object({ ...vTotals })),
            projects: v.array(v.object({ ...vTotals, projectKey: v.string(), title: v.optional(v.string()) })),
            total: v.object({ ...vTotals }),
            truncated: v.boolean(),
        }),
    )
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const [totals, read] = await Promise.all([
            totalSince(ctx, userId, args.fromDate),
            ctx.db.usageDaily.findMany({
                limit: PROJECT_ROW_LIMIT + 1,
                orderBy: [{ date: "desc" }],
                where: { date: { gte: args.fromDate }, skillKey: PROJECT_SKILL_KEY, userId },
            }),
        ]);
        // When either read stopped short, both cover only the days after the oldest day the shorter one reached — that
        // day may be read only in part — so the projects and "No project" are taken over the same whole days as the
        // total and add up to it.
        const projectsCut = read.page.length > PROJECT_ROW_LIMIT;
        const rows = { page: read.page.slice(0, PROJECT_ROW_LIMIT) };
        const projectsFrom = projectsCut ? rows.page.at(-1)?.date : undefined;
        const coveredFrom = [totals.coveredFrom, projectsFrom]
            .filter((date) => date !== undefined)
            .toSorted((a, b) => a!.localeCompare(b!))
            .at(-1);
        const projects = foldProjectTotals(coveredFrom === undefined ? rows.page : rows.page.filter((row) => row.date > coveredFrom));
        const total = coveredFrom === undefined ? totals.total : sumRows(totals.rows.filter((row) => row.date > coveredFrom));

        const listed = projects.slice(0, PROJECTS_LISTED);
        const others = projects.slice(PROJECTS_LISTED);
        // A few reads for all the listed projects, whatever their number: their rows, then the caller's memberships.
        const titles = await readableProjectTitles(
            ctx,
            listed.map((project) => project.projectKey as Id<"projects">),
            userId,
        );
        const titled = listed.map((project) => {
            const title = titles.get(project.projectKey);

            return { ...project, ...(title !== undefined && { title }) };
        });

        return {
            noProject: remainderOf(total, projects),
            ...(others.length > 0 && { otherProjects: sumRows(others) }),
            projects: titled,
            total,
            truncated: totals.truncated || projectsCut,
        };
    });

/** Project rows one project read sums: one row per day the project was used, two years of them. */
const PROJECT_USAGE_ROW_LIMIT = HEATMAP_DAYS * 2;

/**
 * The caller's replies, tokens and cost in one project from `fromDate` on. `truncated` is set when the period held more
 * rows than one read sums — the oldest days are the ones left out.
 */
export const getProjectUsage = authQuery
    .input({ fromDate: vDayKey(), projectId: v.id("projects") })
    .output(v.object({ ...vTotals, truncated: v.boolean() }))
    .query(async ({ args, ctx }) => {
        const { page } = await ctx.db.usageDaily.findMany({
            limit: PROJECT_USAGE_ROW_LIMIT + 1,
            orderBy: [{ date: "desc" }],
            where: { date: { gte: args.fromDate }, projectKey: args.projectId as string, userId: ctx.user.userId },
        });

        return { ...sumRows(page.slice(0, PROJECT_USAGE_ROW_LIMIT)), truncated: page.length > PROJECT_USAGE_ROW_LIMIT };
    });

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;

/** The ids of one `projects` piece (a rows page's projects, stored with that page), or null when it is not stored. */
const projectIdsAt = async (ctx: MutationCtx, requestId: string, pass: number, userId: string, seq: number): Promise<string[] | null> => {
    const piece = await ctx.db.usageExportPieces.findFirst({ consistency: "primary", where: { kind: "projects", pass, requestId, seq, userId } });

    return piece ? (JSON.parse(piece.payload) as string[]) : null;
};

const titleStepInput = {
    budgetBytes: v.number(),
    from: v.number(),
    pass: v.number(),
    requestId: v.string().max(MAX_LENGTH.id),
    seq: v.number(),
    userId: v.string().max(MAX_LENGTH.id),
};

const titleStepOutput = v.object({ bytes: v.number(), done: v.boolean(), next: v.number(), titles: v.number() });

/**
 * The titles and grants of a bounded run of a pass's projects, for one title step. `from` is a position: the rows page the step
 * starts in, times `PROJECT_POSITION`, plus its offset among that page's projects. The step reads four projects at a time and stops
 * once it has read `budgetBytes` of project documents. `done` when no page is left; otherwise `next` is where the following step
 * starts. `kind` is the piece the step writes: `titles` for the first read, `verified` for the re-check before the usage action.
 */
const runTitleStep = async (
    ctx: MutationCtx,
    args: { budgetBytes: number; from: number; pass: number; requestId: string; seq: number; userId: string },
    kind: "verified",
): Promise<{ bytes: number; done: boolean; next: number; titles: number }> => {
    const { budgetBytes, from, pass, requestId, seq, userId } = args;
    // A retried step reads afresh: the group is the export's last check, so it never reuses a read made under older access.
    const kept = await ctx.db.usageExportPieces.findFirst({
        consistency: "primary",
        where: { kind, pass, requestId, seq, userId },
    });

    if (kept) {
        await ctx.db.delete("usageExportPieces", kept._id);
    }

    if (await deletionUnderwayOnPrimary(ctx, userId)) {
        throw new Error("Account deletion is underway; the usage export stops");
    }

    const grants = new Map<string, ProjectTitleGrant>();
    let next = from;
    let readBytes = 0;
    let payloadBytes = 0;
    // The page's projects the step is reading: one page is read once, not once per group.
    let readPage = -1;
    let pageIds: string[] | null = null;

    while (readBytes < budgetBytes) {
        const pageAt = Math.floor(next / PROJECT_POSITION);

        if (pageAt !== readPage) {
            readPage = pageAt;
            pageIds = await projectIdsAt(ctx, requestId, pass, userId, pageAt);
        }

        if (pageIds === null) {
            break;
        }

        const offset = next - pageAt * PROJECT_POSITION;

        if (offset >= pageIds.length) {
            next = (pageAt + 1) * PROJECT_POSITION;
            continue;
        }

        const group = pageIds.slice(offset, offset + USAGE_TITLE_STEP);
        const measured = await readableProjectGrantsMeasured(ctx, group as Id<"projects">[], userId, { primary: true });

        readBytes += measured.readBytes + group.length * TITLE_ID_BYTES;

        // The group's titles would take the piece past its cap: this step stops before it, and the next step reads it.
        const groupBytes = [...measured.grants].reduce((sum, entry) => sum + utf8Bytes(JSON.stringify(entry)), 0);

        if (grants.size > 0 && payloadBytes + groupBytes > TITLE_PIECE_BYTES) {
            break;
        }

        payloadBytes += groupBytes;

        for (const [projectId, grant] of measured.grants) {
            grants.set(projectId, grant);
        }

        next += group.length;
    }

    // A page read through is passed over, so `next` is where the following step starts: the first page with projects left.
    let endAt = Math.floor(next / PROJECT_POSITION);
    let endIds = await projectIdsAt(ctx, requestId, pass, userId, endAt);

    while (endIds !== null && next - endAt * PROJECT_POSITION >= endIds.length) {
        endAt += 1;
        next = endAt * PROJECT_POSITION;
        endIds = await projectIdsAt(ctx, requestId, pass, userId, endAt);
    }

    const payload = JSON.stringify(Object.fromEntries(grants));
    const bytes = utf8Bytes(payload);

    await ctx.db.insert("usageExportPieces", {
        bytes,
        createdAt: ctx.now,
        kind,
        pass,
        payload,
        projectIds: [],
        requestId,
        rowCount: grants.size,
        seq,
        userId,
    });

    return { bytes, done: endIds === null, next, titles: grants.size };
};

/** The re-check of a pass's projects just before the usage action builds the file, in bounded steps of its own. */
export const verifyUsageTitles = internalMutation
    .input(titleStepInput)
    .output(titleStepOutput)
    .mutation(async ({ args, ctx }) => await runTitleStep(ctx, args, "verified"));

/**
 * The organizations of `organizationIds` the user is still a member of, read from the primary. The usage action re-checks memberships
 * with it just before the file is built: a membership reads one small row per organization, so the check's cost does not follow the
 * size of the projects.
 */
export const stillMemberOf = internalQuery
    .input({ organizationIds: v.array(v.string().max(MAX_LENGTH.id)), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.array(v.string()))
    .query(async ({ args: { organizationIds, userId }, ctx }) => {
        // Every page is read: a user with more matching memberships than one page holds keeps the titles of the rest.
        const organizations: string[] = [];
        let cursor: string | null = null;

        for (;;) {
            const result: { continueCursor: string | null; isDone: boolean; page: { organizationId: string }[] } = await ctx.db.member.findMany({
                consistency: "primary",
                cursor,
                where: { organizationId: { in: organizationIds }, userId },
            });

            organizations.push(...result.page.map((membership) => membership.organizationId));

            if (result.isDone) {
                return organizations;
            }

            cursor = result.continueCursor;
        }
    });
