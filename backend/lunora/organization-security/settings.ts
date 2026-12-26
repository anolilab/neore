/** The one write of an organization's security rules. */
import { LunoraError, v } from "lunorash/server";

import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { scheduleOrganizationHostTokenCheck } from "../acp/gateway-token-eligibility";
import { getMemberByOrganizationAndUser, getOrganization } from "../auth/lib/better-auth-queries";
import { isUniqueViolation } from "../lib/error-helpers";
import { MAX_LENGTH } from "../lib/validators";
import type { AuditEvent } from "./audit-record";
import { insertAuditEvent } from "./audit-record";
import { domainOfEmail } from "./domain-name";
import { requireOwnSession } from "./own-session";
import type { OrganizationRules } from "./rules";
import { judgeSignIn } from "./rules";

const conflict = () => new LunoraError("CONFLICT", "The organization's security settings changed since you opened them. Reload to see the change.");

/** `BAD_REQUEST` with this in `data.code`: the caller's own sign-in would not pass the rule they are about to set. */
export const WOULD_LOCK_OUT = "WOULD_LOCK_OUT";

/** `BAD_REQUEST` with this in `data.code`: `sso` was asked for with no working identity provider. */
export const SSO_NOT_SET_UP = "SSO_NOT_SET_UP";

/** On keeps the start it has: turning the log on again after a pause starts a new one. */
const nextAuditLogSince = (wanted: boolean | undefined, current: number | undefined, now: number): number | undefined => {
    if (wanted === undefined) {
        return current;
    }

    return wanted ? (current ?? now) : undefined;
};

interface Recorded {
    auditLogSince?: number;
    domainJoin?: boolean;
    signInRule?: string;
}

/** What a save changed, in the log that was on before it or is on after it: turning the log off is its own last entry. Never throws. */
const recordChanges = async (
    ctx: MutationCtx,
    organizationId: string,
    actorId: string,
    { after, before }: { after: Recorded; before: Recorded },
): Promise<void> => {
    if (after.auditLogSince === undefined && before.auditLogSince === undefined) {
        return;
    }

    const events: AuditEvent[] = [];

    if ((after.auditLogSince === undefined) !== (before.auditLogSince === undefined)) {
        events.push({ actorId, kind: after.auditLogSince === undefined ? "audit_log.turned_off" : "audit_log.turned_on" });
    }

    if (after.domainJoin !== before.domainJoin) {
        events.push({ actorId, kind: after.domainJoin === true ? "security.domain_join_on" : "security.domain_join_off" });
    }

    if (after.signInRule !== before.signInRule) {
        events.push({ actorId, from: before.signInRule ?? "none", kind: "security.sign_in_rule_changed", to: after.signInRule ?? "none" });
    }

    for (const event of events) {
        try {
            await insertAuditEvent(ctx, organizationId, event);
        } catch (error) {
            ctx.log.error("audit.event_write_failed", { error, kind: event.kind, organizationId });
        }
    }
};

export const saveRules = internalMutation
    .input({
        expectedRevision: v.number(),
        organizationId: v.string().max(MAX_LENGTH.id),
        rules: v.object({
            auditLog: v.optional(v.boolean()),
            domainJoin: v.optional(v.boolean()),
            signInRule: v.optional(v.union(v.literal("strong"), v.literal("sso"), v.null())),
        }),
        sessionId: v.union(v.string().max(MAX_LENGTH.id), v.null()),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ revision: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const { expectedRevision, organizationId, rules, sessionId, userId } = args;
        const [member, organization, row, provider] = await Promise.all([
            getMemberByOrganizationAndUser(ctx, organizationId, userId, "primary"),
            getOrganization(ctx, organizationId),
            ctx.db.organizationSecurity.findFirst({ consistency: "primary", where: { organizationId } }),
            ctx.db.ssoProvider.findFirst({ consistency: "primary", where: { domainVerified: true, organizationId } }),
        ]);

        if (member?.role !== "owner" || !organization) {
            throw new LunoraError("FORBIDDEN", "Only organization owners can change the organization's security settings");
        }

        const signIn = await requireOwnSession(ctx, sessionId, userId);

        if ((row?.revision ?? 0) !== expectedRevision) {
            throw conflict();
        }

        if (rules.signInRule === "sso" && !provider) {
            throw new LunoraError("BAD_REQUEST", "Connect your identity provider first", { data: { code: SSO_NOT_SET_UP } });
        }

        const signInRule = rules.signInRule === undefined ? row?.signInRule : (rules.signInRule ?? undefined);
        const next: OrganizationRules = {
            isOwner: true,
            organizationId,
            organizationName: organization.name,
            ...(signInRule && { signInRule }),
            ...(provider && { sso: { domains: provider.domain.split(","), providerId: provider.providerId } }),
        };
        const user = await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", userId) } });

        // A guest's account ends when they sign up, and what a log says of them would not follow (`lib/account-merge.ts`).
        if (user?.isAnonymous === true) {
            throw new LunoraError("FORBIDDEN", "Create an account to change the organization's security settings");
        }

        if (
            judgeSignIn([next], signIn, {
                emailDomain: domainOfEmail(user?.email ?? ""),
                isInstallationAdmin: user?.role === "admin",
                twoFactorEnabled: user?.twoFactorEnabled === true,
            }).length > 0
        ) {
            throw new LunoraError("BAD_REQUEST", "Your own sign-in does not meet this rule yet, so it would lock you out. Confirm two-factor first.", {
                data: { code: WOULD_LOCK_OUT },
            });
        }

        if (rules.domainJoin === true && (await ctx.db.organizationDomains.findFirst({ where: { organizationId, verifiedDomain: { gt: "" } } })) === null) {
            throw new LunoraError("BAD_REQUEST", "Verify a domain of your organization first");
        }

        // Only `true` is stored: joining that is off leaves nothing behind.
        const domainJoin = (rules.domainJoin ?? row?.domainJoin) === true ? true : undefined;
        const auditLogSince = nextAuditLogSince(rules.auditLog, row?.auditLogSince, ctx.now);
        const revision = expectedRevision + 1;

        if (row) {
            const { applied } = await ctx.db.patchIf("organizationSecurity", row._id, {
                // `null` removes the column: clearing a rule leaves nothing stored.
                patch: {
                    auditLogSince: auditLogSince ?? (null as never),
                    domainJoin: domainJoin ?? (null as never),
                    revision,
                    signInRule: signInRule ?? (null as never),
                    updatedAt: ctx.now,
                },
                where: { revision: row.revision },
            });

            if (!applied) {
                throw conflict();
            }
        } else {
            try {
                await ctx.db.insert("organizationSecurity", {
                    organizationId,
                    revision,
                    updatedAt: ctx.now,
                    ...(auditLogSince !== undefined && { auditLogSince }),
                    ...(domainJoin && { domainJoin }),
                    ...(signInRule && { signInRule }),
                });
            } catch (error) {
                // Another owner's first save won the unique key.
                throw isUniqueViolation(error) ? conflict() : error;
            }
        }

        await recordChanges(ctx, organizationId, userId, {
            after: { auditLogSince, domainJoin, signInRule },
            before: { auditLogSince: row?.auditLogSince, domainJoin: row?.domainJoin, signInRule: row?.signInRule },
        });

        // A computer's gateway token outlives the sign-in that got it: those of members the rule shuts out end now.
        await scheduleOrganizationHostTokenCheck(ctx, organizationId);

        ctx.log.event("organization.set_security", { organizationId, revision });

        return { revision };
    });
