/**
 * Joining an organization by a company address, for an account that is there already: the offer, and taking it. The person decides, since
 * membership holds their whole account to the organization's sign-in rules. For a new account see `domain-join.ts`.
 */
import { canonicalEmail } from "@lunora/auth";
import { LunoraError, v } from "lunorash/server";

import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { queueSeatSync } from "../billing/seats";
import { hasTeamPlan, requireTeamPlan } from "../billing/team-plan";
import { MEMBERSHIP_LIMIT } from "../lib/constants";
import { authMutation, authQuery, rateLimit, refuseImpersonated } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { recordAuditEvent } from "../organization-security/audit-record";
import { domainOfEmail } from "../organization-security/domain-name";
import { requireOwnSession } from "../organization-security/own-session";
import { excludedAddressDigest } from "./lib/excluded-address";

interface Offer {
    asksMoreOfSignIn: boolean;
    name: string;
    organizationId: string;
}

/**
 * The organization this account may join by its own address, or `null`. Read from the primary: the address must be proved, the domain
 * proved and open for joining, and the person neither in the organization nor removed from it by an owner.
 */
const findOffer = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<Offer | null> => {
    const user = await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", userId) } });
    const domain = user?.emailVerified === true && user.isAnonymous !== true ? domainOfEmail(user.email) : undefined;
    const proved = domain === undefined ? null : await ctx.db.organizationDomains.findFirst({ consistency: "primary", where: { verifiedDomain: domain } });

    if (!proved || !user) {
        return null;
    }

    const { organizationId } = proved;
    const addressDigest = await excludedAddressDigest(user.email);
    const [rules, listed, member, exclusion, organization] = await Promise.all([
        ctx.db.organizationSecurity.findFirst({ consistency: "primary", where: { organizationId } }),
        ctx.db.scimUsers.findFirst({ consistency: "primary", where: { address: canonicalEmail(user.email), organizationId } }),
        ctx.db.member.findFirst({ consistency: "primary", where: { organizationId, userId } }),
        ctx.db.organizationExclusions.findFirst({
            consistency: "primary",
            where: { OR: [{ addressDigest }, { userId }], organizationId },
        }),
        ctx.db.organization.findFirst({ where: { _id: ctx.db.asId("organization", organizationId) } }),
    ]);

    // The organization's directory (`scim/`) decides for whom it names; for anyone else the owner's switch does.
    const isOpen = listed ? listed.active : rules?.domainJoin === true;

    if (!isOpen || member || exclusion || !organization) {
        return null;
    }

    return { asksMoreOfSignIn: rules?.signInRule !== undefined, name: organization.name, organizationId };
};

/** The organization whose people the caller belongs to by their address, if it lets them join. Answers its name and nothing else of it. */
export const getJoinOffer = authQuery
    .input({})
    .output(v.union(v.object({ asksMoreOfSignIn: v.boolean(), name: v.string(), organizationId: v.string() }), v.null()))
    .query(async ({ ctx }) => {
        const offer = await findOffer(ctx, ctx.user.userId);

        // Without Team nobody can join (`joinByDomain` refuses it), and why is not a stranger's business: there is no offer then.
        return offer && (await hasTeamPlan(ctx, offer.organizationId)) ? offer : null;
    });

/** Ends the open invitations of an address: one left open would bring the person back after a later removal, with its old role. */
const cancelInvitations = async (ctx: MutationCtx, organizationId: string, email: string): Promise<void> => {
    const { page } = await ctx.db.invitation.findMany({ limit: 10, where: { email: canonicalEmail(email), organizationId, status: "pending" } });

    for (const invitation of page) {
        await ctx.db.patch("invitation", invitation._id, { status: "canceled" });
    }
};

/** Takes the offer. The mutation runs on the caller's own shard, so two of theirs at once cannot both find no membership. */
export const joinByDomain = authMutation
    .use(refuseImpersonated("An organization cannot be joined while impersonating"))
    .use(rateLimit("organization/security"))
    .input({ organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const identity = await ctx.auth.getIdentity();

        // Joining holds the whole account to the organization's rules: the person's own click in their own web sign-in, not an app's.
        await requireOwnSession(ctx, typeof identity?.sessionId === "string" ? identity.sessionId : null, userId);

        const offer = await findOffer(ctx, userId);

        // The id is only compared: which organization it is follows from the account's own address.
        if (offer?.organizationId !== args.organizationId) {
            throw new LunoraError("FORBIDDEN", "You cannot join this organization with your address");
        }

        const { organizationId } = offer;

        await requireTeamPlan(ctx, organizationId);

        const { page: members } = await ctx.db.member.findMany({ consistency: "primary", limit: MEMBERSHIP_LIMIT, where: { organizationId } });

        if (members.length >= MEMBERSHIP_LIMIT) {
            throw new LunoraError("BAD_REQUEST", "This organization has no room for another member. Ask one of its owners.");
        }

        const id = await ctx.db.insert("member", { createdAt: ctx.now, organizationId, role: "member", userId });
        const { page: mine } = await ctx.db.member.findMany({ consistency: "primary", limit: 2, where: { organizationId, userId } });

        // An invitation accepted in the same moment, by better-auth's own route: that membership stays.
        if (mine.length > 1) {
            await ctx.db.delete("member", id);

            return null;
        }

        await cancelInvitations(ctx, organizationId, ctx.user.email);
        await recordAuditEvent(ctx, organizationId, { actorId: userId, kind: "member.joined", to: "member" });
        await queueSeatSync(organizationId);

        return null;
    });

/** The second try at the row that keeps a removed member out (`domain-join.ts`), on the jobs queue. Safe to run twice. */
export const keepOutOfOrganization = internalMutation
    .input({ organizationId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { organizationId, userId }, ctx }) => {
        const user = await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", userId) } });

        if (!user) {
            return null;
        }

        const addressDigest = await excludedAddressDigest(user.email);

        if ((await ctx.db.organizationExclusions.findFirst({ consistency: "primary", where: { addressDigest, organizationId } })) === null) {
            await ctx.db.insert("organizationExclusions", { addressDigest, createdAt: ctx.now, organizationId, userId });
        }

        await cancelInvitations(ctx, organizationId, user.email);

        return null;
    });
