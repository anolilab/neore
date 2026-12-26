/** The writes of an organization's domains, each proving the owner from the primary. `domains.ts` asks DNS and calls them. */
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { requireTeamPlan } from "../billing/team-plan";
import { isUniqueViolation } from "../lib/error-helpers";
import { MAX_LENGTH } from "../lib/validators";
import { recordAuditEvent } from "./audit-record";
import { requireOwnSession } from "./own-session";

/** Domains one organization may list, proved or not. */
export const MAX_DOMAINS = 20;

interface Caller {
    organizationId: string;
    sessionId: string | null;
    userId: string;
}

/** An owner by the primary, in their own web sign-in: a domain decides whom the organization's provider signs in. */
const requireOwner = async (ctx: MutationCtx, { organizationId, sessionId, userId }: Caller): Promise<void> => {
    const member = await getMemberByOrganizationAndUser(ctx, organizationId, userId, "primary");

    if (member?.role !== "owner") {
        throw new LunoraError("FORBIDDEN", "Only organization owners can manage the organization's domains");
    }

    await requireOwnSession(ctx, sessionId, userId);
};

/**
 * Brings the identity provider's domains in line with the proved ones: it may sign in the organization's own addresses and no others, and
 * nobody once the last domain is gone. Written after the domain row, so a provider is at worst stricter than the list for a moment.
 */
export const syncProviderDomains = async (ctx: Pick<MutationCtx, "db">, organizationId: string): Promise<void> => {
    const provider = await ctx.db.ssoProvider.findFirst({ consistency: "primary", where: { organizationId } });

    if (!provider) {
        return;
    }

    const { page } = await ctx.db.organizationDomains.findMany({ consistency: "primary", limit: MAX_DOMAINS, where: { organizationId } });
    const proved = page.filter((row) => row.verifiedDomain !== undefined).map((row) => row.domain);

    await ctx.db.patch("ssoProvider", provider._id, proved.length === 0 ? { domainVerified: false } : { domain: proved.join(","), domainVerified: true });
};

export const addDomainRow = internalMutation
    .input({
        domain: v.string().max(253),
        organizationId: v.string().max(MAX_LENGTH.id),
        sessionId: v.union(v.string().max(MAX_LENGTH.id), v.null()),
        token: v.sensitive(v.string().max(MAX_LENGTH.id)),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { domain, organizationId, token, userId } = args;

        await requireOwner(ctx, args);
        // After the role, and after the flag the action asked. Listing a domain is new and needs Team, a domain that lapsed included: removing it and
        // adding it again is a new listing. Proving a listed domain, re-checking it and removing it ask elsewhere or never (below).
        await requireTeamPlan(ctx, organizationId);

        const { page } = await ctx.db.organizationDomains.findMany({ consistency: "primary", limit: MAX_DOMAINS, where: { organizationId } });

        if (page.some((row) => row.domain === domain)) {
            throw new LunoraError("CONFLICT", "This domain is on the list already");
        }

        if (page.length >= MAX_DOMAINS) {
            throw new LunoraError("BAD_REQUEST", `An organization can list at most ${String(MAX_DOMAINS)} domains`);
        }

        await ctx.db.insert("organizationDomains", { createdAt: ctx.now, domain, organizationId, token });
        await recordAuditEvent(ctx, organizationId, { actorId: userId, kind: "domain.added", to: domain });

        return null;
    });

/** The domain's row with its proof, for the action that asks DNS. */
const findRow = async (ctx: Pick<MutationCtx, "db">, organizationId: string, domainId: string): Promise<Doc<"organizationDomains">> => {
    const row = await ctx.db.organizationDomains.findFirst({
        consistency: "primary",
        where: { _id: ctx.db.asId("organizationDomains", domainId), organizationId },
    });

    if (!row) {
        throw new LunoraError("NOT_FOUND", "This domain is not on your organization's list");
    }

    return row;
};

export const readDomainForCheck = internalMutation
    .input({
        domainId: v.string().max(MAX_LENGTH.id),
        organizationId: v.string().max(MAX_LENGTH.id),
        sessionId: v.union(v.string().max(MAX_LENGTH.id), v.null()),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ domain: v.string(), isVerified: v.boolean(), token: v.string() }))
    .mutation(async ({ args, ctx }) => {
        await requireOwner(ctx, args);

        const row = await findRow(ctx, args.organizationId, args.domainId);

        // A proved domain is asked again for free: that is a read, and the daily re-check goes on whatever the plan. A domain that was proved once and
        // lapsed (its record went missing) keeps `verifiedAt` (`domain-recheck.ts`), so proving it again is a repair and needs no Team, though it is
        // unproved everywhere it counts (`verifiedDomain` is what sign-in and joining read). Only a domain never proved opens new addresses to the
        // organization, which is new. If another organization proved the domain meanwhile, the unique column refuses, as it always did.
        if (row.verifiedAt === undefined) {
            await requireTeamPlan(ctx, args.organizationId);
        }

        return { domain: row.domain, isVerified: row.verifiedDomain !== undefined, token: row.token };
    });

/** DNS carried the proof: the domain is this organization's. A domain belongs to one organization at a time, which the unique column holds. */
export const markDomainVerified = internalMutation
    .input({
        domainId: v.string().max(MAX_LENGTH.id),
        organizationId: v.string().max(MAX_LENGTH.id),
        sessionId: v.union(v.string().max(MAX_LENGTH.id), v.null()),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { domainId, organizationId, userId } = args;

        await requireOwner(ctx, args);

        const row = await findRow(ctx, organizationId, domainId);

        if (row.verifiedDomain !== undefined) {
            return null;
        }

        // Again, where the write is: DNS was asked in between, and Team may have ended while it answered. Not for a domain proved once before.
        if (row.verifiedAt === undefined) {
            await requireTeamPlan(ctx, organizationId);
        }

        try {
            await ctx.db.patch("organizationDomains", row._id, { verifiedAt: ctx.now, verifiedDomain: row.domain });
        } catch (error) {
            if (isUniqueViolation(error)) {
                throw new LunoraError("CONFLICT", "Another organization has verified this domain. Contact support if it is yours.");
            }

            throw error;
        }

        await syncProviderDomains(ctx, organizationId);
        await recordAuditEvent(ctx, organizationId, { actorId: userId, kind: "domain.verified", to: row.domain });

        return null;
    });

export const removeDomainRow = internalMutation
    .input({
        domainId: v.string().max(MAX_LENGTH.id),
        organizationId: v.string().max(MAX_LENGTH.id),
        sessionId: v.union(v.string().max(MAX_LENGTH.id), v.null()),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { domainId, organizationId, userId } = args;

        await requireOwner(ctx, args);

        const row = await findRow(ctx, organizationId, domainId);

        await ctx.db.delete("organizationDomains", row._id);
        await syncProviderDomains(ctx, organizationId);
        await recordAuditEvent(ctx, organizationId, { actorId: userId, kind: "domain.removed", to: row.domain });

        return null;
    });
