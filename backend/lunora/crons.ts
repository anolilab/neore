import type { FunctionReference } from "lunorash/client";
import { cronJobs } from "lunorash/server";
import { v } from "lunorash/server";

import { internal } from "./_generated/internal";
import type { ActionCtx } from "./_generated/server";
import { internalAction, internalMutation } from "./_generated/server";
import { isUnusedFileDue } from "./agent/files";
import { leaseTemporaryThreadMarkers } from "./agent/table-writes";
import type { PeriodicJob } from "./lib/cron-schedule";
import { dueJobs } from "./lib/cron-schedule";
import { HISTORY_PAGE } from "./lib/document-history";
import { cronsLogger } from "./lib/logger";

export const crons = cronJobs();

export const deleteUnusedFiles = internalMutation
    .input({ cursor: v.optional(v.string()) })
    .output(v.null())
    .mutation(async ({ args: arguments_, ctx: context }) => {
        const files = await context.runQuery(internal.agent.files.getFilesToDelete, {
            paginationOpts: {
                cursor: arguments_.cursor ?? null,
                numItems: 100,
            },
        });
        const toDelete = files.page.filter((f) => isUnusedFileDue(f, context.now));

        if (toDelete.length > 0) {
            cronsLogger.debug(`Deleting ${toDelete.length} files...`);
        }

        // The objects go after the rows, through the deletes `deleteFiles` records and schedules.
        await context.runMutation(internal.agent.files.deleteFiles, {
            fileIds: toDelete.map((f) => f._id),
        });

        if (arguments_.cursor === undefined) {
            // Its own invocation: object deletes that did not finish, and uploads no row took, are deleted again (`retryObjectDeletes`).
            await context.scheduler.runAfter(0, internal.agent.files.retryObjectDeletes, {});
        }

        if (!files.isDone) {
            cronsLogger.debug(`Deleted ${toDelete.length} files but not done yet, continuing...`);
            await context.scheduler.runAfter(0, internal.crons.deleteUnusedFiles, {
                // Lunora's paginate returns `null` once exhausted; the recursive arg
                // is `v.optional(v.string())`.
                cursor: files.continueCursor ?? undefined,
            });
        }

        return null;
    });

// Reclaim expired `actionCache` rows.
//
// Expiry is lazy by design: a read past `expiresAt` reports a miss and leaves
// the row, which keeps reads in a query with no write. That means nothing
// reclaims the space unless this runs — and the heaviest writers are LLM
// responses, so the table grows without bound otherwise.
//
// `purgeExpired` deletes one bounded batch and reports how many it took, so this
// keeps calling it until a round comes back empty. A single batch per hour is not
// a sweep: the heaviest writers here are LLM responses, and any hour that expires
// more rows than one batch holds leaves the table permanently ahead of the purge.
//
// ponytail: capped at PURGE_ROUNDS_PER_RUN rounds so one cron tick cannot run
// unbounded; the next tick continues where this one stopped.
const PURGE_ROUNDS_PER_RUN = 20;

export const purgeActionCache = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx: context }) => {
        let deleted = 0;

        for (let round = 0; round < PURGE_ROUNDS_PER_RUN; round += 1) {
            const batch = await context.runMutation(internal.lib.action_cache.purgeExpired, {});

            deleted += batch;

            if (batch === 0) {
                break;
            }
        }

        if (deleted > 0) {
            cronsLogger.debug(`Purged ${String(deleted)} expired action-cache row(s)`);
        }

        return null;
    });

/**
 * Retention for `documentHistory`.
 *
 * `vacuumHistory` has existed since the port and nothing ever called it — no
 * cron did either, checked against the tree before
 * it was deleted. That was survivable there only because the audit triggers were
 * DEAD: nothing imported `auditTriggers.ts`, so the sole writers were eight
 * explicit `recordHistory` calls for `threads`.
 *
 * Wiring the triggers onto all 19 tables in `AUDIT_TABLES` fixed the GDPR gap
 * (`listUserActivity` was returning a fraction of a user's activity) and, in the
 * same stroke, turned an effectively-idle table into one that takes a row on
 * every insert, update and delete across the schema. A writer without a reaper
 * is a disk-usage incident on a slow fuse, so the reaper lands with the writer.
 *
 * 90 days matches the retention the component's own README documents.
 */
const HISTORY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export const vacuumDocumentHistory = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx: context }) => {
        const removed = await context.runMutation(internal.lib.document_history.vacuumHistory, {
            minTsToKeep: context.now - HISTORY_RETENTION_MS,
        });

        // `vacuumHistory` deletes at most HISTORY_PAGE per call so one mutation
        // never opens an unbounded transaction. A full batch means there is
        // probably more, so continue rather than waiting a day per 200 rows —
        // on a backlog that would never converge.
        if (removed >= HISTORY_PAGE) {
            cronsLogger.debug(`vacuumDocumentHistory: removed ${removed}, continuing`);
            await context.scheduler.runAfter(0, internal.crons.vacuumDocumentHistory, {});
        } else if (removed > 0) {
            cronsLogger.info(`vacuumDocumentHistory: removed ${removed} expired history rows`);
        }

        return null;
    });

// Batch size for processing temporary threads to avoid timeouts
const TEMPORARY_THREAD_BATCH_SIZE = 50;
// How long a claimed thread stays out of the expired set while its deletion chain runs.
const TEMPORARY_THREAD_LEASE_MS = 10 * 60_000;

export const deleteExpiredTemporaryChats = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx: context }) => {
        // Expired ids straight off the `by_expiresAt` index. This used to read
        // `api.agent.threads.getTemporaryThreadsByThreadIds`, a CLIENT query that
        // answers only for the caller's own threads — and a cron has no caller, so
        // it always answered `{}` and no temporary chat was ever deleted.
        const expiredThreadIds = await context.runQuery(internal.agent.threads.getExpiredTemporaryThreadIds, { now: context.now });

        if (expiredThreadIds.length === 0) {
            cronsLogger.debug("deleteExpiredTemporaryChats: No expired temporary threads found");

            return null;
        }

        cronsLogger.info(`deleteExpiredTemporaryChats: Found ${expiredThreadIds.length} expired temporary threads`);

        // Process only the first batch in this run
        const batch = expiredThreadIds.slice(0, TEMPORARY_THREAD_BATCH_SIZE);
        let deletedCount = 0;

        for (const threadId of batch) {
            try {
                // The marker is leased, not deleted. `deleteAllForThreadIdAsync` deletes
                // it when the message chain finishes, and that chain runs on the
                // scheduler: without a lease every run here found the same ids and
                // started a duplicate chain. If the chain dies, the lease lapses and the
                // thread is selected again.
                await leaseTemporaryThreadMarkers(context.db, threadId, context.now + TEMPORARY_THREAD_LEASE_MS);

                // Delete the thread and all its associated data (messages, streams).
                // repo-rule-disable-next-line run-inside-transaction -- a failed delete keeps what it wrote (no savepoint); the lease above stays, so the thread is picked again when it lapses and the delete goes on from where it stopped
                await context.runMutation(internal.agent.threads.deleteAllForThreadIdAsync, {
                    threadId,
                });

                deletedCount += 1;
            } catch (error) {
                cronsLogger.error(`deleteExpiredTemporaryChats: Failed to delete thread ${threadId}:`, error);
            }
        }

        cronsLogger.info(`deleteExpiredTemporaryChats: Deleted ${deletedCount} expired temporary threads`);

        // If there are more expired threads, schedule another run. The threads done
        // here are leased, so the next run selects the ones not yet claimed; the wait
        // only spaces out the batches.
        if (expiredThreadIds.length > TEMPORARY_THREAD_BATCH_SIZE) {
            cronsLogger.debug(`deleteExpiredTemporaryChats: More expired threads remain, scheduling follow-up`);
            await context.scheduler.runAfter(10_000, internal.crons.deleteExpiredTemporaryChats, {});
        }

        return null;
    });

// ─── The one cron trigger ─────────────────────────────────────────────────────
//
// Cloudflare allows at most 3 Cron Triggers per Worker and these jobs used six
// distinct expressions, so a single one-minute tick runs them all: the
// one-minute jobs every tick, the rest when their slot is due
// (`lib/cron-schedule.ts`). Each job keeps the cadence its old expression gave it.

type CronCtx = Pick<ActionCtx, "runMutation">;

/** A job is an argument-less internal mutation; the tick calls `ctx.runMutation(ref, {})`. */
interface CronJob {
    name: string;
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- the generated type of an argument-less mutation.
    ref: FunctionReference<"mutation", {}, unknown>;
}

/** Run every tick. */
const EVERY_MINUTE_JOBS: ReadonlyArray<CronJob> = [
    { name: "checkDueTriggers", ref: internal.triggers.schedule.checkDueTriggers },
    { name: "cleanupExpiredPersistentStreams", ref: internal.chat.streaming.persistent.crons.cleanupExpiredStreams },
    // Removes disconnected users' workflow presence.
    { name: "cleanupStaleWorkflowPresence", ref: internal.workflow.presence.cleanupStalePresence },
    // Queue jobs whose delivery died mid-run: fail their pending state (`lib/claim-once.ts`).
    { name: "reapLapsedClaims", ref: internal.lib.claim_once.reapLapsedClaims },
    // Owed route restores a refused pin write queued that its queue send did not run (`chat/pins/functions.ts`).
    { name: "restorePendingPinRoutes", ref: internal.chat.pins.functions.restorePendingPinRoutes },
    // Every job above sweeps `__root__` only. The same sweeps on each USER shard,
    // where those rows now live, are fanned out through the `.global()` census
    // (`lib/shard-housekeeping.ts`).
    { name: "dispatchDueShards", ref: internal.lib.shard_housekeeping.dispatchDueShards },
];

/** Run when due. The schedules reproduce the expressions they replaced (noted per job). */
export const PERIODIC_JOBS: ReadonlyArray<CronJob & PeriodicJob> = [
    // The per-user cleanup sweeps, on each shard that needs them (`lib/shard-housekeeping.ts`).
    { name: "dispatchShardHousekeeping", ref: internal.lib.shard_housekeeping.dispatchShardHousekeeping, schedule: { everyMinutes: 10, kind: "interval" } },
    // 0 */1 * * *
    {
        name: "deleteUnusedFiles",
        ref: internal.crons.deleteUnusedFiles,
        schedule: { everyMinutes: 60, kind: "interval" },
    },
    {
        name: "purgeActionCache",
        ref: internal.crons.purgeActionCache,
        schedule: { everyMinutes: 60, kind: "interval" },
    },
    {
        name: "deleteExpiredTemporaryChats",
        ref: internal.crons.deleteExpiredTemporaryChats,
        schedule: { everyMinutes: 60, kind: "interval" },
    },
    // Rate-limit rows past every window: our limits (`lib/rate-limit-sweep.ts`) and better-auth's (`auth/rate-limit-sweep.ts`).
    { name: "sweepExpiredRateLimits", ref: internal.lib.rate_limit_sweep.sweepExpiredRateLimits, schedule: { everyMinutes: 60, kind: "interval" } },
    // Dormant shards, which housekeeping no longer visits, still get the `rateLimits` sweep (`lib/shard-housekeeping.ts`).
    {
        name: "dispatchDormantRateLimitSweeps",
        ref: internal.lib.shard_housekeeping.dispatchDormantRateLimitSweeps,
        schedule: { hourUTC: 5, kind: "daily", minuteUTC: 0 },
    },
    { name: "sweepExpiredAuthRateLimits", ref: internal.auth.rate_limit_sweep.sweepExpiredAuthRateLimits, schedule: { everyMinutes: 60, kind: "interval" } },
    // better-auth's one-time tokens past their expiry (`auth/verification-sweep.ts`).
    { name: "sweepExpiredVerifications", ref: internal.auth.verification_sweep.sweepExpiredVerifications, schedule: { everyMinutes: 60, kind: "interval" } },
    // Claim-once rows past their TTL (`lib/claim-once.ts`).
    { name: "purgeIdempotencyClaims", ref: internal.lib.claim_once.purgeExpiredClaims, schedule: { everyMinutes: 60, kind: "interval" } },
    // Rule files a failed project delete left marked (`projects/gdpr.ts`).
    {
        name: "sweepUnfinishedRuleFileErasures",
        ref: internal.projects.gdpr.sweepUnfinishedRuleFileErasures,
        schedule: { hourUTC: 4, kind: "daily", minuteUTC: 45 },
    },
    // Team notes a failed project delete left marked (`project-notes/gdpr.ts`).
    {
        name: "sweepUnfinishedProjectNoteErasures",
        ref: internal.project_notes.gdpr.sweepUnfinishedProjectNoteErasures,
        schedule: { hourUTC: 4, kind: "daily", minuteUTC: 40 },
    },
    // Snapshot links past their expiry (`chat/snapshots.ts`); reads already refuse them, this reclaims the rows.
    { name: "sweepExpiredSnapshots", ref: internal.chat.snapshots.sweepExpiredSnapshots, schedule: { everyMinutes: 30, kind: "interval" } },
    // Snapshot places no link names, left by a create that died or a build that does not know places (`chat/snapshots.ts`); a daily pass in pages.
    // Its first page also starts `repairSnapshotMakerCaps`, which trims a maker a rollout left above the link cap.
    {
        name: "sweepOrphanSnapshotSlots",
        ref: internal.chat.snapshots.sweepOrphanSnapshotSlots,
        schedule: { hourUTC: 4, kind: "daily", minuteUTC: 55 },
    },
    // Suggestions nobody decided, suggested text past its keep time and headers past retention (`content-proposals/jobs.ts`).
    {
        name: "sweepContentProposals",
        ref: internal.content_proposals.jobs.sweepContentProposals,
        schedule: { hourUTC: 5, kind: "daily", minuteUTC: 20 },
    },
    // Sharing-history rows past their 12 months (`sharing-history/retention.ts`); a daily pass in pages.
    {
        name: "sweepExpiredSharingEvents",
        ref: internal.sharing_history.retention.sweepExpiredSharingEvents,
        schedule: { hourUTC: 5, kind: "daily", minuteUTC: 10 },
    },
    // Cancellations and withdrawals past their six years (`billing/declarations.ts`).
    {
        name: "sweepExpiredDeclarations",
        ref: internal.billing.declarations.sweepExpiredDeclarations,
        schedule: { hourUTC: 5, kind: "daily", minuteUTC: 30 },
    },
    // Audit-log rows past their 12 months (`organization-security/audit-gdpr.ts`); a daily pass in pages.
    {
        name: "sweepExpiredAuditEvents",
        ref: internal.organization_security.audit_gdpr.sweepExpiredAuditEvents,
        schedule: { hourUTC: 5, kind: "daily", minuteUTC: 25 },
    },
    // Erasing markers of the admin cleanup whose user is gone, left by a release that failed every retry (`lib/account-moves-sweep.ts`).
    {
        name: "sweepOrphanedEraseMarkers",
        ref: internal.lib.account_moves_sweep.sweepOrphanedEraseMarkers,
        schedule: { hourUTC: 4, kind: "daily", minuteUTC: 50 },
    },
    // 0 */6 * * *
    {
        name: "cleanupExpiredExports",
        ref: internal.gdpr.request_sweeps.cleanupExpiredExports,
        schedule: { everyMinutes: 360, kind: "interval" },
    },
    // 30 3 * * *
    {
        name: "vacuumDocumentHistory",
        ref: internal.crons.vacuumDocumentHistory,
        schedule: { hourUTC: 3, kind: "daily", minuteUTC: 30 },
    },
    // Policies whose organization is gone, for a removal the queue never delivered (`auth/organization-policy-erase.ts`).
    {
        name: "sweepOrphanedOrganizationPolicies",
        ref: internal.auth.organization_policy_erase.sweepOrphanedOrganizationPolicies,
        schedule: { hourUTC: 4, kind: "daily", minuteUTC: 15 },
    },
    // Whether proved company domains still carry their DNS record (`organization-security/domain-recheck.ts`).
    {
        name: "recheckOrganizationDomains",
        ref: internal.organization_security.domain_recheck.startDomainRecheck,
        schedule: { hourUTC: 6, kind: "daily", minuteUTC: 5 },
    },
    // The security settings of an organization that is gone, for a removal the queue never delivered (`organization-security/erase.ts`).
    {
        name: "sweepOrphanedOrganizationSecurity",
        ref: internal.organization_security.erase.sweepOrphanedOrganizationSecurity,
        schedule: { hourUTC: 4, kind: "daily", minuteUTC: 25 },
    },
    // Organization shares of a chat whose organization is gone or whose owner left, for a removal the queue never delivered (`agent/org-share-jobs.ts`).
    {
        name: "sweepOrphanedOrganizationShares",
        ref: internal.agent.org_share_jobs.sweepOrphanedOrganizationShares,
        schedule: { hourUTC: 4, kind: "daily", minuteUTC: 20 },
    },
    // The next shards of the census go to the backfill of rows that outlived their parent: counts, and deletes only while its switch is on (`lib/orphan-backfill.ts`).
    { name: "dispatchOrphanBackfill", ref: internal.lib.orphan_backfill.dispatchOrphanBackfill, schedule: { everyMinutes: 10, kind: "interval" } },
    // Organizations with no member left: counts what the look of an erased account would do with each, and queues it only while its own switch is on (`auth/organizations-without-member-sweep.ts`).
    {
        name: "sweepOrganizationsWithoutMember",
        ref: internal.auth.organizations_without_member_sweep.sweepOrganizationsWithoutMember,
        schedule: { hourUTC: 5, kind: "daily", minuteUTC: 10 },
    },
    // The teams of an organization that is gone, and the settings of a team that is gone: counts, and deletes only while its switch is on (`auth/organization-teams-sweep.ts`).
    {
        name: "sweepOrphanedOrganizationTeams",
        ref: internal.auth.organization_teams_sweep.sweepOrphanedOrganizationTeams,
        schedule: { hourUTC: 4, kind: "daily", minuteUTC: 40 },
    },
    // Team notes of a project that is gone, of a member who left, and replacements half written (`project-notes/sweep.ts`).
    {
        name: "sweepProjectNotes",
        ref: internal.project_notes.sweep.sweepProjectNotes,
        schedule: { hourUTC: 4, kind: "daily", minuteUTC: 35 },
    },
    // Repository rows of a deleted organization's ownerless projects, for a removal the queue never delivered (`projects/gdpr.ts`).
    {
        name: "sweepOrphanedOrganizationRepositories",
        ref: internal.projects.gdpr.sweepOrphanedOrganizationRepositories,
        schedule: { hourUTC: 4, kind: "daily", minuteUTC: 30 },
    },
    // 0 0 * * *
    {
        // eslint-disable-next-line no-secrets/no-secrets -- a function name, not a secret: the rule scores it on entropy
        name: "handleGdprRequestTimeouts",
        ref: internal.gdpr.request_sweeps.handleGdprRequestTimeouts,
        schedule: { hourUTC: 0, kind: "daily", minuteUTC: 0 },
    },
];

/**
 * Claim every periodic job due at `now` and return their names. A mutation, so
 * two ticks arriving together (a retried or duplicated cron fire) are
 * serialised and the second finds each slot claimed: a job runs at most once
 * per slot. Claimed before it runs, so a job that then fails waits for its next
 * slot — what a failed cron fire did before.
 */
export const claimDueCronJobs = internalMutation
    .input({ now: v.number() })
    .output(v.array(v.string()))
    .mutation(async ({ args: { now }, ctx }) => {
        const names = PERIODIC_JOBS.map((job) => job.name);
        const { page: rows } = await ctx.db.cronRuns.findMany({ limit: names.length, where: { name: { in: names } } });
        const byName = new Map<string, (typeof rows)[number]>();

        for (const row of rows) {
            // First row wins if duplicate slot rows ever exist, as the per-job `.first()` did.
            if (!byName.has(row.name)) {
                byName.set(row.name, row);
            }
        }

        const due = dueJobs(PERIODIC_JOBS, Object.fromEntries([...byName].map(([name, row]) => [name, row.lastSlot])), now);

        for (const { name, slot } of due) {
            const existing = byName.get(name);

            if (existing) {
                await ctx.db.patch("cronRuns", existing._id, { lastRunAt: now, lastSlot: slot });
            } else {
                await ctx.db.insert("cronRuns", { lastRunAt: now, lastSlot: slot, name });
            }
        }

        return due.map((job) => job.name);
    });

/**
 * The tick: every one-minute job, then each periodic job this tick claimed.
 * Jobs run one after another and a failure is logged without stopping the
 * rest, as the runtime did for jobs sharing an expression.
 */
export const runCronTick = async (ctx: CronCtx, now: number): Promise<{ failed: string[]; ran: string[] }> => {
    const ran: string[] = [];
    const failed: string[] = [];
    const run = async (job: CronJob): Promise<void> => {
        try {
            await ctx.runMutation(job.ref, {});
            ran.push(job.name);
        } catch (error) {
            failed.push(job.name);
            cronsLogger.error(`[cron] ${job.name} failed:`, error);
        }
    };

    for (const job of EVERY_MINUTE_JOBS) {
        await run(job);
    }

    const due = await ctx.runMutation(internal.crons.claimDueCronJobs, { now });

    for (const job of PERIODIC_JOBS) {
        if (due.includes(job.name)) {
            await run(job);
        }
    }

    return { failed, ran };
};

export const cronTick = internalAction
    .input({})
    .output(v.null())
    .action(async ({ ctx }) => {
        await runCronTick(ctx, Date.now());

        return null;
    });

crons.interval("tick", { minutes: 1 }, internal.crons.cronTick, {});

// Cron jobs require a default export
export default crons;
