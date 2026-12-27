/** Provisioning as an organization's owner sees it: whether a directory is connected, its token, and how many people it has sent. */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { assertOwnOrganizationId } from "../auth/lib/organization-helpers";
import { hasTeamPlan, requireTeamPlan } from "../billing/team-plan";
import { PUBLIC_ORIGIN } from "../env";
import { bytesToBase64, sha256Hex } from "../lib/crypto";
import type { AuthActionCtx } from "../lib/crpc";
import { authAction, authQuery, rateLimit, refuseImpersonated } from "../lib/crpc";
import { enqueueJob } from "../lib/job-queue";
import { systemDb } from "../lib/rls/scope";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { MAX_LENGTH } from "../lib/validators";
import { recordAuditEvent } from "../organization-security/audit-record";
import { isSecurityFeatureOn } from "../organization-security/features";
import { requireOwnSession } from "../organization-security/own-session";
import { SCIM_PREFIX, SCIM_TOKEN_PREFIX } from "./http";

const IMPERSONATED = "User provisioning cannot be changed while impersonating";
const NOT_OWNER = "Only organization owners can manage user provisioning";

export const getScim = authQuery
    .input({})
    .output(
        v.object({
            baseUrl: v.string(),
            connection: v.union(
                v.object({ closed: v.number(), createdAt: v.number(), lastUsedAt: v.union(v.number(), v.null()), people: v.number() }),
                v.null(),
            ),
            /** Disconnected, but not all it sent is forgotten: accounts it closed may still be closed. Disconnecting again goes on with it. */
            isEnding: v.boolean(),
            /** Whether the organization may connect a directory (`billing/team-plan.ts`). A connected one goes on working, and its token can be renewed, either way. */
            isTeamPlan: v.boolean(),
        }),
    )
    .query(async ({ ctx }) => {
        const organization = ctx.user.activeOrganization;
        const member = organization ? await getMemberByOrganizationAndUser(ctx, organization.id, ctx.user.userId, "primary") : null;

        if (!organization || member?.role !== "owner") {
            throw new LunoraError("FORBIDDEN", NOT_OWNER);
        }

        const baseUrl = `${PUBLIC_ORIGIN}${SCIM_PREFIX}`;
        const [token, isTeamPlan] = await Promise.all([
            ctx.db.scimTokens.findFirst({ consistency: "primary", where: { organizationId: organization.id } }),
            hasTeamPlan(ctx, organization.id),
        ]);

        // Past the policies, which cannot count: the role was proved above, and only numbers leave here.
        const { scimUsers } = systemDb(ctx);
        const own = { organizationId: organization.id };

        if (!token) {
            return { baseUrl, connection: null, isEnding: (await scimUsers.count(own)) > 0, isTeamPlan };
        }

        const [closed, people] = await Promise.all([
            scimUsers.count({ ...own, active: false, userId: { isNull: false } }),
            scimUsers.count({ ...own, deletedAt: { isNull: true } }),
        ]);

        return { baseUrl, connection: { closed, createdAt: token.createdAt, lastUsedAt: token.lastUsedAt ?? null, people }, isEnding: false, isTeamPlan };
    });

const vOwner = v.object({
    organizationId: v.string().max(MAX_LENGTH.id),
    sessionId: v.union(v.string().max(MAX_LENGTH.id), v.null()),
    userId: v.string().max(MAX_LENGTH.id),
});

const ownerOf = async (ctx: AuthActionCtx, organizationId: string) => {
    assertOwnOrganizationId(ctx.user, organizationId);

    const identity = await ctx.auth.getIdentity();

    return { organizationId, sessionId: typeof identity?.sessionId === "string" ? identity.sessionId : null, userId: ctx.user.userId };
};

/** The token's hash in place of the one before, which stops working at once. From the owner's own, recent sign-in: the token closes accounts. */
export const saveToken = internalMutation
    .input({ owner: vOwner, tokenHash: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { owner, tokenHash }, ctx }) => {
        const { organizationId, sessionId, userId } = owner;
        const member = await getMemberByOrganizationAndUser(ctx, organizationId, userId, "primary");

        if (member?.role !== "owner") {
            throw new LunoraError("FORBIDDEN", NOT_OWNER);
        }

        await requireOwnSession(ctx, sessionId, userId, { isRecent: true });

        const current = await ctx.db.scimTokens.findFirst({ consistency: "primary", where: { organizationId } });

        // After the role and the flag the action asked. A first token is new and needs Team; renewing one that is there replaces it, so an
        // organization whose Team ended can still rotate a token that leaked, and a directory that is connected is never cut off.
        if (!current) {
            await requireTeamPlan(ctx, organizationId);
        }

        if ((await ctx.db.organizationDomains.findFirst({ consistency: "primary", where: { organizationId, verifiedDomain: { gt: "" } } })) === null) {
            throw new LunoraError("BAD_REQUEST", "Verify a domain of your organization first");
        }

        await (current
            ? ctx.db.patch("scimTokens", current._id, { createdAt: ctx.now, lastUsedAt: null as never, tokenHash })
            : ctx.db.insert("scimTokens", { connectedAt: ctx.now, createdAt: ctx.now, organizationId, tokenHash }));
        await recordAuditEvent(ctx, organizationId, { actorId: userId, kind: current ? "scim.token_renewed" : "scim.connected" });

        return null;
    });

/** Connects a directory, or renews its token. The token is answered once and stored nowhere. */
export const createScimToken = authAction
    .use(refuseImpersonated(IMPERSONATED))
    .use(rateLimit("organization/security"))
    .input({ organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ token: v.string() }))
    .action(async ({ args, ctx }): Promise<{ token: string }> => {
        const owner = await ownerOf(ctx, args.organizationId);

        if (!(await isSecurityFeatureOn("scim", owner))) {
            throw new LunoraError("FORBIDDEN", "This feature is not available for your organization");
        }

        const random = bytesToBase64(crypto.getRandomValues(new Uint8Array(32)))
            .replaceAll("+", "-")
            .replaceAll("/", "_")
            .replaceAll("=", "");
        const token = `${SCIM_TOKEN_PREFIX}${random}`;

        await ctx.runMutation(internal.scim.functions.saveToken, { owner, tokenHash: await sha256Hex(token) });

        return { token };
    });

/** Users one run forgets. */
const FORGET_PAGE = 20;

/**
 * Forgets the users a directory sent that is not connected any more, a page a run: every user of an organization with no directory, else those
 * from before the connection it has now. Safe to run at any time.
 */
export const forgetDirectory = internalMutation
    .input({ organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { organizationId }, ctx }) => {
        const token = await ctx.db.scimTokens.findFirst({ consistency: "primary", where: { organizationId } });
        const { page } = await ctx.db.scimUsers.findMany({
            consistency: "primary",
            limit: FORGET_PAGE,
            where: { organizationId, ...(token && { updatedAt: { lt: token.connectedAt } }) },
        });

        for (const user of page) {
            await ctx.db.delete("scimUsers", user._id);
        }

        if (page.length === FORGET_PAGE) {
            await enqueueJob(internal.scim.functions.forgetDirectory, { organizationId }, { shardKey: ROOT_SHARD_KEY });
        }

        return null;
    });

export const removeToken = internalMutation
    .input({ owner: vOwner })
    .output(v.null())
    .mutation(async ({ args: { owner }, ctx }) => {
        const { organizationId, sessionId, userId } = owner;
        const member = await getMemberByOrganizationAndUser(ctx, organizationId, userId, "primary");

        if (member?.role !== "owner") {
            throw new LunoraError("FORBIDDEN", NOT_OWNER);
        }

        // It opens every account the directory closed, so it takes as much as closing them.
        await requireOwnSession(ctx, sessionId, userId, { isRecent: true });

        const current = await ctx.db.scimTokens.findFirst({ consistency: "primary", where: { organizationId } });

        if (current) {
            await ctx.db.delete("scimTokens", current._id);
            await recordAuditEvent(ctx, organizationId, { actorId: userId, kind: "scim.disconnected" });
        }

        await enqueueJob(internal.scim.functions.forgetDirectory, { organizationId }, { shardKey: ROOT_SHARD_KEY });

        return null;
    });

/** Disconnects the directory. Needs no flag. Members stay; accounts it had closed can be used again, but are not in the organization. */
export const disconnectScim = authAction
    .use(refuseImpersonated(IMPERSONATED))
    .use(rateLimit("organization/security"))
    .input({ organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .action(
        async ({ args, ctx }): Promise<null> => await ctx.runMutation(internal.scim.functions.removeToken, { owner: await ownerOf(ctx, args.organizationId) }),
    );
