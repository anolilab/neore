/** The one write of an organization's security rules. */
import { LunoraError, v } from "lunorash/server";

import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { scheduleOrganizationHostTokenCheck } from "../acp/gateway-token-eligibility";
import { getMemberByOrganizationAndUser, getOrganization } from "../auth/lib/better-auth-queries";
import { signInStanding } from "../auth/lib/sign-in-standing";
import { isUniqueViolation } from "../lib/error-helpers";
import { MAX_LENGTH } from "../lib/validators";
import type { OrganizationRules, SessionSignIn } from "./rules";
import { judgeSignIn } from "./rules";

const conflict = () => new LunoraError("CONFLICT", "The organization's security settings changed since you opened them. Reload to see the change.");

/** `BAD_REQUEST` with this in `data.code`: the caller's own sign-in would not pass the rule they are about to set. */
export const WOULD_LOCK_OUT = "WOULD_LOCK_OUT";

/** The owner's own web session, from the primary. An app's grant or a session another person opened is not one. */
const requireOwnSession = async (ctx: MutationCtx, sessionId: string | null, userId: string): Promise<SessionSignIn> => {
    const session = sessionId === null ? null : await ctx.db.session.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("session", sessionId) } });

    if (!session || signInStanding(session, { now: ctx.now, userId, viaGrant: false }) !== "own" || session.clientGrant === "mobile") {
        throw new LunoraError("FORBIDDEN", "Open Neore in your browser to change the organization's security settings");
    }

    return {
        impersonated: false,
        kind: "session",
        ...((session.secondFactorKind === "passkey" || session.secondFactorKind === "totp") && { secondFactorKind: session.secondFactorKind }),
        ...(session.signInMethod && { signInMethod: session.signInMethod }),
    };
};

export const saveRules = internalMutation
    .input({
        expectedRevision: v.number(),
        organizationId: v.string().max(MAX_LENGTH.id),
        rules: v.object({ signInRule: v.optional(v.union(v.literal("strong"), v.null())) }),
        sessionId: v.union(v.string().max(MAX_LENGTH.id), v.null()),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ revision: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const { expectedRevision, organizationId, rules, sessionId, userId } = args;
        const [member, organization, row] = await Promise.all([
            getMemberByOrganizationAndUser(ctx, organizationId, userId, "primary"),
            getOrganization(ctx, organizationId),
            ctx.db.organizationSecurity.findFirst({ consistency: "primary", where: { organizationId } }),
        ]);

        if (member?.role !== "owner" || !organization) {
            throw new LunoraError("FORBIDDEN", "Only organization owners can change the organization's security settings");
        }

        const signIn = await requireOwnSession(ctx, sessionId, userId);

        if ((row?.revision ?? 0) !== expectedRevision) {
            throw conflict();
        }

        const signInRule = rules.signInRule === undefined ? row?.signInRule : (rules.signInRule ?? undefined);
        const next: OrganizationRules = { organizationId, organizationName: organization.name, ...(signInRule && { signInRule }) };
        const user = await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", userId) } });

        if (judgeSignIn([next], signIn, { twoFactorEnabled: user?.twoFactorEnabled === true }).length > 0) {
            throw new LunoraError("BAD_REQUEST", "Your own sign-in does not meet this rule yet, so it would lock you out. Confirm two-factor first.", {
                data: { code: WOULD_LOCK_OUT },
            });
        }

        const revision = expectedRevision + 1;

        if (row) {
            const { applied } = await ctx.db.patchIf("organizationSecurity", row._id, {
                // `null` removes the column: clearing a rule leaves nothing stored.
                patch: { revision, signInRule: signInRule ?? (null as never), updatedAt: ctx.now },
                where: { revision: row.revision },
            });

            if (!applied) {
                throw conflict();
            }
        } else {
            try {
                await ctx.db.insert("organizationSecurity", { organizationId, revision, ...(signInRule && { signInRule }), updatedAt: ctx.now });
            } catch (error) {
                // Another owner's first save won the unique key.
                throw isUniqueViolation(error) ? conflict() : error;
            }
        }

        // A computer's gateway token outlives the sign-in that got it: those of members the rule shuts out end now.
        await scheduleOrganizationHostTokenCheck(ctx, organizationId);

        ctx.log.event("organization.set_security", { organizationId, revision });

        return { revision };
    });
