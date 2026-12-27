/**
 * The security rules of an organization: the owner reads and sets them, and a member an organization refuses reads why.
 *
 * Setting a rule is an action because its feature flag is an outbound question (`features.ts`); the write is an internal mutation
 * that proves the owner again from the primary (`settings.ts`).
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { QueryCtx } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { assertOwnOrganizationId } from "../auth/lib/organization-helpers";
import { hasTeamPlan } from "../billing/team-plan";
import { createAuditLogEntry } from "../admin/audit-log";
import type { AuthActionCtx } from "../lib/crpc";
import { adminMutation, authAction, authQuery, rateLimit, refuseImpersonated } from "../lib/crpc";
import { MEMBERSHIP_LIMIT } from "../lib/constants";
import { systemDb } from "../lib/rls/scope";
import { MAX_LENGTH } from "../lib/validators";
import { AUDIT_SUPPORT_ACTOR } from "./audit-kinds";
import { recordAuditEvent } from "./audit-record";
import type { SecurityFeature } from "./features";
import { isSecurityFeatureOn } from "./features";
import { MAX_IP_RANGES } from "./ip-ranges";
import type { AccessRefusal, SignInRule } from "./rules";
import { INSTALLATION_SSO_METHOD } from "./rules";

const vSignInRule = v.union(v.literal("strong"), v.literal("sso"), v.null());

/** The claim the Worker adds to a refused caller's identity (`src/server.ts`): only that caller's own refusals. */
const refusalsOf = (identity: Record<string, unknown> | null): AccessRefusal[] =>
    Array.isArray(identity?.accessRefusals) ? (identity.accessRefusals as AccessRefusal[]) : [];

/** The address the Worker saw the caller's own web sign-in come from (`src/server.ts`), or `null`. */
const addressIn = (identity: Record<string, unknown> | null): string | null => (typeof identity?.clientAddress === "string" ? identity.clientAddress : null);

/**
 * Why the caller's sign-in may not use the account, and what they have to comply with. One of the few procedures a refused sign-in
 * can call (`REFUSED_CALLER_FUNCTIONS`, `refused-caller.ts`); an accepted one gets no refusals.
 */
export const getMySignInStanding = authQuery
    .input({})
    .output(
        v.object({
            /** Where this request came from: what an administrator has to add for the person to get in. */
            address: v.union(v.string(), v.null()),
            email: v.string(),
            hasPassword: v.boolean(),
            refusals: v.array(
                v.object({
                    /** For `sso` and `ip_address`: an owner may use a second factor instead. */
                    acceptsSecondFactor: v.optional(v.literal(true)),
                    organizationId: v.string(),
                    organizationName: v.string(),
                    /** The identity provider to sign in with, for `sso`. */
                    providerId: v.optional(v.string()),
                    reason: v.union(
                        v.literal("closed"),
                        v.literal("ip_address"),
                        v.literal("session_expired"),
                        v.literal("sso"),
                        v.literal("two_factor"),
                        v.literal("two_factor_setup"),
                    ),
                }),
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

        const identity = await ctx.auth.getIdentity();

        return {
            address: addressIn(identity),
            email: ctx.user.email,
            hasPassword: Boolean(account?.password),
            refusals: refusalsOf(identity).map(({ acceptsSecondFactor, organizationId, organizationName, providerId, reason }) => {
                return {
                    organizationId,
                    organizationName,
                    reason,
                    ...(acceptsSecondFactor && { acceptsSecondFactor }),
                    ...(providerId !== undefined && { providerId }),
                };
            }),
            twoFactorEnabled: user?.twoFactorEnabled === true,
        };
    });

/**
 * Whether an organization that is not on Team had it once, and when it ended (`organization.teamEndedAt`, written with the tier). An organization whose Team ended before that
 * was stored has only its subscription id, which is never removed: it had Team, and a screen says it ended without saying when.
 */
const readTeamEnding = async (ctx: QueryCtx, organizationId: string): Promise<{ hadTeam: boolean; teamEndedAt: null | number }> => {
    const organization = await ctx.db.organization.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("organization", organizationId) } });
    const teamEndedAt = organization?.teamEndedAt ?? null;

    return { hadTeam: teamEndedAt !== null || organization?.creemSubscriptionId !== undefined, teamEndedAt };
};

/** The active organization's rules. Every member may read what is asked of them; only an owner may change it. */
export const getOrganizationSecurity = authQuery
    .input({})
    .output(
        v.object({
            /** When the audit log was turned on; `null` while it is off, and for anyone but an owner. */
            auditLogSince: v.union(v.number(), v.null()),
            canEdit: v.boolean(),
            /** People with an address of a proved domain may join by themselves; `false` for anyone but an owner. */
            domainJoin: v.boolean(),
            /** Whether the organization had Team once and does not now (the freeze). Owners only; `false` for anyone else and while Team is not asked for here. */
            hadTeam: v.optional(v.boolean()),
            /** The address ranges members may work from; empty when any will do, and for anyone but an owner. */
            ipRanges: v.array(v.string()),
            /** Whether members may work from certain addresses only. */
            isAddressLimited: v.boolean(),
            /**
             * Whether the organization may set up or tighten these rules (`billing/team-plan.ts`): `true` while Team is not asked for here. Without it a rule that is set
             * goes on holding, and an owner may take it back or loosen it. Every member reads it, as they read the rules; a refusal tells a member nothing of it.
             */
            isTeamPlan: v.boolean(),
            organizationId: v.union(v.string(), v.null()),
            revision: v.number(),
            sessionMaxHours: v.union(v.number(), v.null()),
            signInRule: vSignInRule,
            /** When Team ended; `null` when it is not known. Owners only. */
            teamEndedAt: v.optional(v.union(v.number(), v.null())),
        }),
    )
    .query(async ({ ctx }) => {
        const organization = ctx.user.activeOrganization;

        if (!organization) {
            return {
                auditLogSince: null,
                canEdit: false,
                domainJoin: false,
                ipRanges: [],
                isAddressLimited: false,
                isTeamPlan: true,
                organizationId: null,
                revision: 0,
                sessionMaxHours: null,
                signInRule: null,
            };
        }

        const [row, isTeamPlan] = await Promise.all([
            ctx.db.organizationSecurity.findFirst({ consistency: "primary", where: { organizationId: organization.id } }),
            hasTeamPlan(ctx, organization.id),
        ]);

        const canEdit = organization.role === "owner";
        // Said to an owner of an organization that is not on Team, and to nobody else: with Team, or the limit off, the answer is what it was.
        const ended = canEdit && !isTeamPlan ? await readTeamEnding(ctx, organization.id) : undefined;

        return {
            auditLogSince: canEdit ? (row?.auditLogSince ?? null) : null,
            canEdit,
            domainJoin: canEdit && row?.domainJoin === true,
            ...(ended !== undefined && { hadTeam: ended.hadTeam, teamEndedAt: ended.teamEndedAt }),
            ipRanges: canEdit ? (row?.ipRanges ?? []) : [],
            isAddressLimited: row?.ipRanges !== undefined,
            isTeamPlan,
            organizationId: organization.id,
            revision: row?.revision ?? 0,
            sessionMaxHours: row?.sessionMaxHours ?? null,
            signInRule: row?.signInRule ?? null,
        };
    });

/** Which features the owner of the active organization may set up. Every one is off for anyone else, and off when it cannot be told. */
export const getSecurityFeatures = authAction
    .use(rateLimit("organization/security"))
    .input({})
    .output(
        v.object({
            accessLimits: v.boolean(),
            auditLog: v.boolean(),
            domainJoin: v.boolean(),
            scim: v.boolean(),
            signInRule: v.boolean(),
            sso: v.boolean(),
        }),
    )
    .action(async ({ ctx }) => {
        const organization = ctx.user.activeOrganization;

        if (organization?.role !== "owner") {
            return { accessLimits: false, auditLog: false, domainJoin: false, scim: false, signInRule: false, sso: false };
        }

        const caller = { organizationId: organization.id, userId: ctx.user.userId };
        const [accessLimits, auditLog, domainJoin, scim, signInRule, sso] = await Promise.all([
            isSecurityFeatureOn("accessLimits", caller),
            isSecurityFeatureOn("auditLog", caller),
            isSecurityFeatureOn("domainJoin", caller),
            isSecurityFeatureOn("scim", caller),
            isSecurityFeatureOn("signInRule", caller),
            isSecurityFeatureOn("sso", caller),
        ]);

        return { accessLimits, auditLog, domainJoin, scim, signInRule, sso };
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
        const provider = await ctx.db.ssoProvider.findFirst({ where: { domainVerified: true, organizationId: organization.id } });
        const [users, passkeys, accounts] = await Promise.all([
            ctx.db.user.findMany({ limit: MEMBERSHIP_LIMIT, where: { _id: { in: userIds.map((id) => ctx.db.asId("user", id)) } } }),
            // Past the policies, which show a person only their own: the role was proved above, and only a yes or no leaves here.
            db.passkey.findMany({ where: { userId: { in: userIds } } }),
            db.account.findMany({
                where: { providerId: { in: [INSTALLATION_SSO_METHOD, ...(provider ? [provider.providerId] : [])] }, userId: { in: userIds } },
            }),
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

/** What setting each rule needs. */
const RULE_FEATURE: Readonly<Record<SignInRule, SecurityFeature>> = { sso: "sso", strong: "signInRule" };

interface RuleChange {
    auditLog?: boolean;
    domainJoin?: boolean;
    ipRanges?: string[];
    sessionMaxHours?: number | null;
    signInRule?: SignInRule | null;
}

/**
 * Saves a change for the owner who asks. `feature` is what turning something ON needs; taking something back never needs a flag, so an
 * owner is not left with a rule they can no longer end.
 */
const saveRuleChange = async (
    ctx: AuthActionCtx,
    args: { expectedRevision: number; organizationId: string },
    rules: RuleChange,
    feature: SecurityFeature | null,
): Promise<{ revision: number }> => {
    assertOwnOrganizationId(ctx.user, args.organizationId);

    const { userId } = ctx.user;

    if (feature !== null && !(await isSecurityFeatureOn(feature, { organizationId: args.organizationId, userId }))) {
        throw new LunoraError("FORBIDDEN", "This feature is not available for your organization");
    }

    const identity = await ctx.auth.getIdentity();

    return await ctx.runMutation(internal.organization_security.settings.saveRules, {
        address: addressIn(identity),
        expectedRevision: args.expectedRevision,
        organizationId: args.organizationId,
        rules,
        sessionId: typeof identity?.sessionId === "string" ? identity.sessionId : null,
        userId,
    });
};

/**
 * Set or clear the sign-in rule of the active organization. Owner only, from the owner's own web sign-in, which must itself pass the
 * new rule: an owner cannot shut themselves out.
 */
export const setSignInRule = authAction
    .use(refuseImpersonated("An organization's security rules cannot be changed while impersonating"))
    .use(rateLimit("organization/security"))
    .input({ expectedRevision: v.number(), organizationId: v.string().max(MAX_LENGTH.id), signInRule: vSignInRule })
    .output(v.object({ revision: v.number() }))
    .action(
        async ({ args, ctx }): Promise<{ revision: number }> =>
            await saveRuleChange(ctx, args, { signInRule: args.signInRule }, args.signInRule === null ? null : RULE_FEATURE[args.signInRule]),
    );

/**
 * How long a sign-in of the active organization's members lasts, or `null` for as long as the session lives. Owner only. Sign-ins that are
 * older end with it.
 */
export const setSessionLength = authAction
    .use(refuseImpersonated("An organization's security rules cannot be changed while impersonating"))
    .use(rateLimit("organization/security"))
    .input({ expectedRevision: v.number(), organizationId: v.string().max(MAX_LENGTH.id), sessionMaxHours: v.union(v.number(), v.null()) })
    .output(v.object({ revision: v.number() }))
    .action(
        async ({ args, ctx }): Promise<{ revision: number }> =>
            await saveRuleChange(ctx, args, { sessionMaxHours: args.sessionMaxHours }, args.sessionMaxHours === null ? null : "accessLimits"),
    );

/**
 * The address ranges the active organization's members may work from; an empty list lets them in from anywhere. Owner only, and only a list the
 * owner's own request comes from: they cannot shut themselves out.
 */
export const setIpRanges = authAction
    .use(refuseImpersonated("An organization's security rules cannot be changed while impersonating"))
    .use(rateLimit("organization/security"))
    .input({
        expectedRevision: v.number(),
        ipRanges: v.array(v.string().max(100)).max(MAX_IP_RANGES),
        organizationId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ revision: v.number() }))
    .action(
        async ({ args, ctx }): Promise<{ revision: number }> =>
            await saveRuleChange(ctx, args, { ipRanges: args.ipRanges }, args.ipRanges.length === 0 ? null : "accessLimits"),
    );

/** Start or stop keeping the active organization's audit log. Owner only. What was written stays readable until its 12 months are over. */
export const setAuditLog = authAction
    .use(refuseImpersonated("An organization's security rules cannot be changed while impersonating"))
    .use(rateLimit("organization/security"))
    .input({ expectedRevision: v.number(), isOn: v.boolean(), organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ revision: v.number() }))
    .action(async ({ args, ctx }): Promise<{ revision: number }> => await saveRuleChange(ctx, args, { auditLog: args.isOn }, args.isOn ? "auditLog" : null));

/** Let people with an address of a proved domain join by themselves, or stop it. Owner only. Those who joined stay. */
export const setDomainJoin = authAction
    .use(refuseImpersonated("An organization's security rules cannot be changed while impersonating"))
    .use(rateLimit("organization/security"))
    .input({ expectedRevision: v.number(), isOn: v.boolean(), organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ revision: v.number() }))
    .action(
        async ({ args, ctx }): Promise<{ revision: number }> => await saveRuleChange(ctx, args, { domainJoin: args.isOn }, args.isOn ? "domainJoin" : null),
    );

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

        // The rules go; the audit log stays on and says that they went.
        await ctx.db.patch("organizationSecurity", row._id, {
            ipRanges: null as never,
            revision: row.revision + 1,
            sessionMaxHours: null as never,
            signInRule: null as never,
            updatedAt: ctx.now,
        });
        await recordAuditEvent(ctx, args.organizationId, { actorId: AUDIT_SUPPORT_ACTOR, kind: "security.reset_by_support" });
        await createAuditLogEntry(ctx as never, {
            action: "organization.update",
            adminEmail: ctx.user.email,
            adminId: ctx.user.userId,
            details: { change: "security_reset", organizationId: args.organizationId },
        });

        return { reset: true };
    });
