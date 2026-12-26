/**
 * Removing an organization's security settings with the organization, queued from better-auth's delete route (`auth.ts`).
 * Safe to run twice. The queue is only the prompt path: the daily sweep removes what it never delivered.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";

const securityLogger = logger.scope("organization-security");

const SWEEP_PAGE = 100;

/** Deleted organizations one sweep call works on: a step of one is most of the call's own D1 budget. */
const SWEEP_ERASES = 1;

/** Rows one step removes. */
const ERASE_PAGE = 10;

/** Tables with rows of an organization that end with it, in the order the sweep reads them. */
const SWEPT_TABLES = ["organizationSecurity", "organizationDomains", "organizationExclusions", "scimTokens", "scimUsers", "ssoProvider"] as const;

/** How long an owner's removal keeps an address out after the person erased their account: nobody can ask for its removal by name any more. */
const ERASED_EXCLUSION_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Removes an organization's rules, domains and identity provider, with the sign-ins linked to it, one step a call: `hasMore` asks for the
 * next. A call stays inside the Worker's 50 D1 statements, and a linked sign-in costs three (read, delete, its history row).
 */
const eraseOrganization = async (ctx: MutationCtx, organizationId: string): Promise<{ hasMore: boolean }> => {
    const provider = await ctx.db.ssoProvider.findFirst({ consistency: "primary", where: { organizationId } });

    // The links first: the provider's row is what still names them.
    if (provider) {
        const { page: links } = await ctx.db.account.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { providerId: provider.providerId } });

        for (const link of links) {
            await ctx.db.delete("account", link._id);
        }

        if (links.length === 0) {
            await ctx.db.delete("ssoProvider", provider._id);
        }

        return { hasMore: true };
    }

    const { page: domains } = await ctx.db.organizationDomains.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { organizationId } });

    for (const domain of domains) {
        await ctx.db.delete("organizationDomains", domain._id);
    }

    if (domains.length > 0) {
        return { hasMore: true };
    }

    const { page: exclusions } = await ctx.db.organizationExclusions.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { organizationId } });

    for (const exclusion of exclusions) {
        await ctx.db.delete("organizationExclusions", exclusion._id);
    }

    if (exclusions.length > 0) {
        return { hasMore: true };
    }

    const token = await ctx.db.scimTokens.findFirst({ consistency: "primary", where: { organizationId } });

    if (token) {
        await ctx.db.delete("scimTokens", token._id);
    }

    const { page: people } = await ctx.db.scimUsers.findMany({ consistency: "primary", limit: ERASE_PAGE, where: { organizationId } });

    for (const person of people) {
        await ctx.db.delete("scimUsers", person._id);
    }

    if (people.length > 0) {
        return { hasMore: true };
    }

    const row = await ctx.db.organizationSecurity.findFirst({ consistency: "primary", where: { organizationId } });

    if (row) {
        await ctx.db.delete("organizationSecurity", row._id);
    }

    return { hasMore: false };
};

export const deleteOrganizationSecurity = internalMutation
    .input({ organizationId: v.string() })
    .output(v.null())
    .mutation(async ({ args: { organizationId }, ctx }) => {
        const { hasMore } = await eraseOrganization(ctx, organizationId);

        if (hasMore) {
            await ctx.scheduler.runAfter(0, internal.organization_security.erase.deleteOrganizationSecurity, { organizationId });
        }

        return null;
    });

/** Queue the removal of a deleted organization's security settings. Never throws. */
export const queueOrganizationSecurityErase = async (organizationId: string): Promise<void> => {
    try {
        await enqueueJob(internal.organization_security.erase.deleteOrganizationSecurity, { organizationId }, { shardKey: ROOT_SHARD_KEY });
    } catch (error) {
        securityLogger.error("Queueing the removal of an organization's security settings failed", { error, organizationId });
    }
};

/** The organizations of a page that are gone. None when the organization table could not be read: their settings are kept. */
const goneOrganizations = async (db: MutationCtx["db"], organizationIds: string[]): Promise<string[]> => {
    if (organizationIds.length === 0) {
        return [];
    }

    try {
        const { page } = await db.organization.findMany({
            consistency: "primary",
            limit: SWEEP_PAGE,
            where: { _id: { in: organizationIds.map((id) => db.asId("organization", id)) } },
        });
        const present = new Set(page.map((row) => row._id as string));

        return organizationIds.filter((id) => !present.has(id));
    } catch (error) {
        securityLogger.error("Reading the organizations during the security sweep failed; their settings are kept", { error });

        return [];
    }
};

const readPage = async (db: MutationCtx["db"], table: (typeof SWEPT_TABLES)[number], cursor: string | undefined) => {
    const page = { cursor, limit: SWEEP_PAGE };

    if (table === "organizationDomains") {
        return await db.organizationDomains.findMany(page);
    }

    if (table === "organizationExclusions") {
        return await db.organizationExclusions.findMany(page);
    }

    if (table === "scimTokens") {
        return await db.scimTokens.findMany(page);
    }

    if (table === "scimUsers") {
        return await db.scimUsers.findMany(page);
    }

    return table === "ssoProvider" ? await db.ssoProvider.findMany(page) : await db.organizationSecurity.findMany(page);
};

/** Daily cron job (`crons.ts` PERIODIC_JOBS), a page of one table at a time. */
export const sweepOrphanedOrganizationSecurity = internalMutation
    .input({
        cursor: v.optional(v.string()),
        table: v.optional(
            v.union(
                v.literal("organizationSecurity"),
                v.literal("organizationDomains"),
                v.literal("organizationExclusions"),
                v.literal("scimTokens"),
                v.literal("scimUsers"),
                v.literal("ssoProvider"),
            ),
        ),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const table = args.table ?? SWEPT_TABLES[0];
        const page = await readPage(ctx.db, table, args.cursor);
        const organizationIds = [...new Set(page.page.flatMap((row) => (row.organizationId === undefined ? [] : [row.organizationId])))];

        if (table === "organizationExclusions") {
            const { page: lapsed } = await ctx.db.organizationExclusions.findMany({
                limit: ERASE_PAGE,
                where: { createdAt: { lt: ctx.now - ERASED_EXCLUSION_MS }, userId: { isNull: true } },
            });

            for (const row of lapsed) {
                await ctx.db.delete("organizationExclusions", row._id);
            }
        }

        // What a disconnected directory left when its own job never ran: it still keeps accounts closed.
        if (table === "scimUsers" && organizationIds.length > 0) {
            const { page: connected } = await ctx.db.scimTokens.findMany({ consistency: "primary", where: { organizationId: { in: organizationIds } } });

            const disconnected = organizationIds.filter((id) => connected.every((token) => token.organizationId !== id));

            for (const organizationId of disconnected) {
                await enqueueJob(internal.scim.functions.forgetDirectory, { organizationId }, { shardKey: ROOT_SHARD_KEY });
            }
        }

        const gone = await goneOrganizations(ctx.db, organizationIds);
        const now = gone.slice(0, SWEEP_ERASES);
        let hasMore = gone.length > now.length;

        for (const organizationId of now) {
            // Asked again by itself before anything goes: a page that came back short must not cost a live organization its sign-in.
            if ((await ctx.db.organization.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("organization", organizationId) } })) !== null) {
                continue;
            }

            const result = await eraseOrganization(ctx, organizationId);

            hasMore ||= result.hasMore;
        }

        const again = async (next: { cursor?: string; table: (typeof SWEPT_TABLES)[number] }): Promise<void> => {
            await ctx.scheduler.runAfter(0, internal.organization_security.erase.sweepOrphanedOrganizationSecurity, next);
        };

        // The same page again until nothing on it is left to clear: what was cleared is no longer on it, so this ends.
        if (hasMore) {
            await again({ table, ...(args.cursor !== undefined && { cursor: args.cursor }) });

            return null;
        }

        if (!page.isDone && page.continueCursor) {
            await again({ cursor: page.continueCursor, table });

            return null;
        }

        const nextTable = SWEPT_TABLES[SWEPT_TABLES.indexOf(table) + 1];

        if (nextTable) {
            await again({ table: nextTable });
        }

        return null;
    });
