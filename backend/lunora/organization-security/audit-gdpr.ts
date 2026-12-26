/**
 * Erasure, export and retention of the audit log.
 *
 * Erasing an account PSEUDONYMISES: its id becomes `deleted-user` and the row stays, because the log is the organization's record of what
 * happened to it. The rows hold no name, address or text, so nothing else is left to blank. A deleted organization's log goes with it, and
 * every row goes after 12 months.
 *
 * Budget: each call stays inside the Worker's 50 D1 statements.
 */
import { canonicalEmail } from "@lunora/auth";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation, internalQuery } from "../_generated/server";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { MAX_LENGTH } from "../lib/validators";
import { AUDIT_RETENTION_MS } from "./audit-kinds";

const auditLogger = logger.scope("organization-audit");

/** Rows one call rewrites a column of, or deletes. */
const ERASE_PAGE = 10;

const EXPORT_PAGE = 100;

/** One batch of an account's rows, drained by the deletion workflow. A rewritten row stops matching, so the drain ends. */
export const anonymiseAuditEvents = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const acted = await ctx.db.organizationAuditEvents.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { actorId: userId } });

        for (const row of acted.page) {
            await ctx.db.patch("organizationAuditEvents", row._id, { actorId: DELETED_USER_MARKER });
        }

        const suffered = await ctx.db.organizationAuditEvents.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { subjectId: userId } });

        for (const row of suffered.page) {
            await ctx.db.patch("organizationAuditEvents", row._id, { subjectId: DELETED_USER_MARKER });
        }

        return { hasMore: acted.page.length >= ERASE_PAGE || suffered.page.length >= ERASE_PAGE };
    });

/** A deleted organization's log: a page a call, rescheduled while a full page was read. Safe to run twice. */
export const eraseAuditEventsOfOrganization = internalMutation
    .input({ organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { organizationId }, ctx }) => {
        const { page } = await ctx.db.organizationAuditEvents.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { organizationId } });

        for (const row of page) {
            await ctx.db.delete("organizationAuditEvents", row._id);
        }

        if (page.length >= ERASE_PAGE) {
            await ctx.scheduler.runAfter(0, internal.organization_security.audit_gdpr.eraseAuditEventsOfOrganization, { organizationId });
        }

        return null;
    });

/** Queues {@link eraseAuditEventsOfOrganization} from better-auth's delete route. Never throws: the 12-month sweep is the backstop. */
export const queueOrganizationAuditErase = async (organizationId: string): Promise<void> => {
    try {
        await enqueueJob(internal.organization_security.audit_gdpr.eraseAuditEventsOfOrganization, { organizationId }, { shardKey: ROOT_SHARD_KEY });
    } catch (error) {
        auditLogger.error("Queueing the removal of a deleted organization's audit log failed", { error, organizationId });
    }
};

/** Daily cron job (`crons.ts` PERIODIC_JOBS): rows past their 12 months, a page a call. */
export const sweepExpiredAuditEvents = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const { page } = await ctx.db.organizationAuditEvents.findMany({
            consistency: "primary",
            limit: ERASE_PAGE,
            orderBy: [{ at: "asc" }],
            where: { at: { lt: ctx.now - AUDIT_RETENTION_MS } },
        });

        for (const row of page) {
            await ctx.db.delete("organizationAuditEvents", row._id);
        }

        if (page.length >= ERASE_PAGE) {
            await ctx.scheduler.runAfter(0, internal.organization_security.audit_gdpr.sweepExpiredAuditEvents, {});
        }

        return null;
    });

/**
 * One page of the rows that name the person, for their data export: what was recorded, when, and whether they did it or it was done to
 * them. Never another person's id.
 */
export const listAuditEventsForExport = internalQuery
    .input({
        cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
        role: v.union(v.literal("actor"), v.literal("subject")),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(
                v.object({
                    at: v.number(),
                    from: v.optional(v.string()),
                    itemId: v.optional(v.string()),
                    kind: v.string(),
                    organizationId: v.string(),
                    role: v.union(v.literal("actor"), v.literal("subject")),
                    to: v.optional(v.string()),
                }),
            ),
        }),
    )
    .query(async ({ args, ctx }) => {
        const result = await ctx.db.organizationAuditEvents.findMany({
            consistency: "primary",
            cursor: args.cursor,
            limit: EXPORT_PAGE,
            orderBy: [{ _id: "asc" }],
            where: args.role === "actor" ? { actorId: args.userId } : { subjectId: args.userId },
        });

        return {
            continueCursor: result.continueCursor,
            isDone: result.isDone,
            page: result.page.map((row) => {
                return {
                    at: row.at,
                    kind: row.kind,
                    organizationId: row.organizationId,
                    role: args.role,
                    ...(row.from !== undefined && { from: row.from }),
                    ...(row.itemId !== undefined && { itemId: row.itemId }),
                    ...(row.to !== undefined && { to: row.to }),
                };
            }),
        };
    });

/** The other rows of an organization that name the person, in the shape of its log, but for the directory's. A person is in few organizations: one page is all. */
export const listOrganizationRecordsForExport = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.array(
            v.object({
                at: v.optional(v.number()),
                kind: v.union(v.literal("member.kept_out"), v.literal("sso.connected")),
                organizationId: v.string(),
                role: v.union(v.literal("actor"), v.literal("subject")),
            }),
        ),
    )
    .query(async ({ args: { userId }, ctx }) => {
        const [exclusions, providers] = await Promise.all([
            ctx.db.organizationExclusions.findMany({ consistency: "primary", limit: EXPORT_PAGE, where: { userId } }),
            ctx.db.ssoProvider.findMany({ consistency: "primary", limit: EXPORT_PAGE, where: { userId } }),
        ]);

        return [
            ...exclusions.page.map((row) => {
                return { at: row.createdAt, kind: "member.kept_out" as const, organizationId: row.organizationId, role: "subject" as const };
            }),
            ...providers.page.map((row) => {
                return { kind: "sso.connected" as const, organizationId: row.organizationId ?? "", role: "actor" as const };
            }),
        ];
    });

/** One page of what the directories of organizations sent about the person: by the account they closed, or by its address. */
export const listDirectoryRecordsForExport = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(
                v.object({
                    at: v.number(),
                    kind: v.literal("scim.listed"),
                    organizationId: v.string(),
                    role: v.literal("subject"),
                    sent: v.object({
                        active: v.boolean(),
                        address: v.string(),
                        displayName: v.optional(v.string()),
                        externalId: v.optional(v.string()),
                        userName: v.string(),
                    }),
                }),
            ),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const user = await ctx.db.user.findFirst({ where: { _id: ctx.db.asId("user", userId) } });
        const result = await ctx.db.scimUsers.findMany({
            consistency: "primary",
            limit: EXPORT_PAGE,
            orderBy: [{ _id: "asc" }],
            where: user ? { OR: [{ userId }, { address: canonicalEmail(user.email) }] } : { userId },
            ...(cursor !== null && { cursor }),
        });

        return {
            continueCursor: result.continueCursor,
            isDone: result.isDone,
            page: result.page.map((row) => {
                return {
                    at: row.createdAt,
                    kind: "scim.listed" as const,
                    organizationId: row.organizationId,
                    role: "subject" as const,
                    sent: {
                        active: row.active,
                        address: row.address,
                        userName: row.userName,
                        ...(row.displayName !== undefined && { displayName: row.displayName }),
                        ...(row.externalId !== undefined && { externalId: row.externalId }),
                    },
                };
            }),
        };
    });
