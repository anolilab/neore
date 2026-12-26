/**
 * The security rules of an organization: the owner reads and sets them, and a member an organization refuses reads why.
 *
 * Setting a rule is an action because its feature flag is an outbound question (`features.ts`); the write is an internal mutation
 * that proves the owner again from the primary (`settings.ts`).
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { assertOwnOrganizationId } from "../auth/lib/organization-helpers";
import { createAuditLogEntry } from "../admin/audit-log";
import { adminMutation, authAction, authQuery, rateLimit, refuseImpersonated } from "../lib/crpc";
import { MEMBERSHIP_LIMIT } from "../lib/constants";
import { systemDb } from "../lib/rls/scope";
import { MAX_LENGTH } from "../lib/validators";
import { isSecurityFeatureOn } from "./features";
import type { AccessRefusal } from "./rules";
import { INSTALLATION_SSO_METHOD } from "./rules";

const vSignInRule = v.union(v.literal("strong"), v.null());

/** The claim the Worker adds to a refused caller's identity (`src/server.ts`): only that caller's own refusals. */
const refusalsOf = (identity: Record<string, unknown> | null): AccessRefusal[] =>
    Array.isArray(identity?.accessRefusals) ? (identity.accessRefusals as AccessRefusal[]) : [];

/**
 * Why the caller's sign-in may not use the account, and what they have to comply with. One of the few procedures a refused sign-in
 * can call (`REFUSED_CALLER_FUNCTIONS`, `refused-caller.ts`); an accepted one gets no refusals.
 */
export const getMySignInStanding = authQuery
    .input({})
    .output(
        v.object({
            email: v.string(),
            hasPassword: v.boolean(),
            refusals: v.array(
                v.object({ organizationId: v.string(), organizationName: v.string(), reason: v.union(v.literal("two_factor"), v.literal("two_factor_setup")) }),
            ),
            twoFactorEnabled: v.boolean(),
        }),
    )
    .query(async ({ ctx }) => {
        const { userId } = ctx.user;
        const [account, user] = await Promise.all([
            ctx.db.account.findFirst({ where: { providerId: "credential", userId } }),
            ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", userId) } }),
        ]);

        return {
            email: ctx.user.email,
            hasPassword: Boolean(account?.password),
            refusals: refusalsOf(await ctx.auth.getIdentity()).map(({ organizationId, organizationName, reason }) => {
                return { organizationId, organizationName, reason };
            }),
            twoFactorEnabled: user?.twoFactorEnabled === true,
        };
    });

/** The active organization's rules. Every member may read what is asked of them; only an owner may change it. */
export const getOrganizationSecurity = authQuery
    .input({})
    .output(
        v.object({
            canEdit: v.boolean(),
            organizationId: v.union(v.string(), v.null()),
            revision: v.number(),
            signInRule: vSignInRule,
        }),
    )
    .query(async ({ ctx }) => {
        const organization = ctx.user.activeOrganization;

        if (!organization) {
            return { canEdit: false, organizationId: null, revision: 0, signInRule: null };
        }

        const row = await ctx.db.organizationSecurity.findFirst({ consistency: "primary", where: { organizationId: organization.id } });

        return {
            canEdit: organization.role === "owner",
            organizationId: organization.id,
            revision: row?.revision ?? 0,
            signInRule: row?.signInRule ?? null,
        };
    });

/** Which features the owner of the active organization may set up. Every one is off for anyone else, and off when it cannot be told. */
export const getSecurityFeatures = authAction
    .use(rateLimit("organization/security"))
    .input({})
    .output(v.object({ signInRule: v.boolean() }))
    .action(async ({ ctx }) => {
        const organization = ctx.user.activeOrganization;

        if (organization?.role !== "owner") {
            return { signInRule: false };
        }

        return { signInRule: await isSecurityFeatureOn("signInRule", { organizationId: organization.id, userId: ctx.user.userId }) };
    });

/** The members who could not pass the sign-in rule today: no authenticator app, passkey or single sign-on on their account. */
export const listMembersWithoutSecondFactor = authQuery
    .input({})
    .output(v.object({ members: v.array(v.object({ email: v.string(), name: v.string(), userId: v.string() })), total: v.number() }))
    .query(async ({ ctx }) => {
        const organization = ctx.user.activeOrganization;
        const caller = organization?.role === "owner" ? await getMemberByOrganizationAndUser(ctx, organization.id, ctx.user.userId, "primary") : null;

        if (!organization || caller?.role !== "owner") {
            throw new LunoraError("FORBIDDEN", "Only organization owners can see how members sign in");
        }

        const { page: members } = await ctx.db.member.findMany({ limit: MEMBERSHIP_LIMIT, where: { organizationId: organization.id } });
        const userIds = members.map((member) => member.userId);

        if (userIds.length === 0) {
            return { members: [], total: 0 };
        }

        const db = systemDb(ctx);
        const [users, passkeys, accounts] = await Promise.all([
            ctx.db.user.findMany({ limit: MEMBERSHIP_LIMIT, where: { _id: { in: userIds.map((id) => ctx.db.asId("user", id)) } } }),
            // Past the policies, which show a person only their own: the role was proved above, and only a yes or no leaves here.
            db.passkey.findMany({ where: { userId: { in: userIds } } }),
            db.account.findMany({ where: { providerId: INSTALLATION_SSO_METHOD, userId: { in: userIds } } }),
        ]);
        const ready = new Set([...passkeys.page.map((row) => row.userId), ...accounts.page.map((row) => row.userId)]);

        return {
            members: users.page
                .filter((user) => user.twoFactorEnabled !== true && !ready.has(user._id as string))
                .map((user) => {
                    return { email: user.email, name: user.name, userId: user._id as string };
                }),
            total: members.length,
        };
    });

/**
 * Set or clear the sign-in rule of the active organization. Owner only, from the owner's own web sign-in, which must itself pass the
 * new rule: an owner cannot shut themselves out.
 */
export const setSignInRule = authAction
    .use(refuseImpersonated("An organization's security rules cannot be changed while impersonating"))
    .use(rateLimit("organization/security"))
    .input({ expectedRevision: v.number(), organizationId: v.string().max(MAX_LENGTH.id), signInRule: vSignInRule })
    .output(v.object({ revision: v.number() }))
    .action(async ({ args, ctx }): Promise<{ revision: number }> => {
        assertOwnOrganizationId(ctx.user, args.organizationId);

        const { userId } = ctx.user;

        if (args.signInRule !== null && !(await isSecurityFeatureOn("signInRule", { organizationId: args.organizationId, userId }))) {
            throw new LunoraError("FORBIDDEN", "This feature is not available for your organization");
        }

        const identity = await ctx.auth.getIdentity();

        return await ctx.runMutation(internal.organization_security.settings.saveRules, {
            expectedRevision: args.expectedRevision,
            organizationId: args.organizationId,
            rules: { signInRule: args.signInRule },
            sessionId: typeof identity?.sessionId === "string" ? identity.sessionId : null,
            userId,
        });
    });

/**
 * The way back in for an organization whose only owner lost every second factor: an administrator of the installation clears its
 * rules. Written to the installation's audit log.
 */
export const resetOrganizationSecurity = adminMutation
    .use(rateLimit("organization/security"))
    .input({ organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ reset: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const row = await ctx.db.organizationSecurity.findFirst({ consistency: "primary", where: { organizationId: args.organizationId } });

        if (!row) {
            return { reset: false };
        }

        await ctx.db.delete("organizationSecurity", row._id);
        await createAuditLogEntry(ctx as never, {
            action: "organization.update",
            adminEmail: ctx.user.email,
            adminId: ctx.user.userId,
            details: { change: "security_reset", organizationId: args.organizationId },
        });

        return { reset: true };
    });
