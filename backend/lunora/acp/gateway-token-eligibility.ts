/**
 * Revoking a host session's gateway token when its owner stops being allowed to run agents for the organization it is billed to: the member
 * left or was removed, the organization was deleted, its permission cap is no longer `auto`, or
 * its sign-in rule (or a suspension) shuts the account out. The mint checks all of these once
 * (`acp/gateway-token.ts`), and the gateway admits a token on its own row alone, so without this an ex-member keeps calling on the
 * organization's account for the token's 8 hours, up to its budget.
 *
 * Tokens live on their owner's shard and the organization's members are on many, so the work is two jobs: {@link fanOutOrganizationHostTokens}
 * (on the root shard) pages the organization's `memberCredits` rows, which a token holder always has (the mint refuses a member without one) and
 * which a removal or an organization's deletion leaves, and queues {@link revokeIneligibleHostTokens} for each member on their own shard, which
 * judges the member again and revokes the live tokens of one who no longer passes. A membership change names its member, so it queues that
 * member's job alone. Every job judges from the data as it is when it runs, so a late or repeated one is harmless.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { getOrganization } from "../auth/lib/better-auth-queries";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { currentUserShard, ROOT_SHARD_KEY } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";
import { isAccountClosed, judgeAccount } from "../organization-security/access-rows";
import { revokeTokensOfMember, revokeTokensOfUser } from "./lib/gateway-token";
import { hostOrganizationRefusalCode } from "./lib/organization-cap";

const eligibilityLogger = logger.scope("acp-gateway-token");

/** Members one fan-out page queues a check for. */
const FAN_OUT_PAGE = 50;

/**
 * On the member's own shard: revokes their live gateway tokens in the organization when they may no longer run agents there. A member with no
 * live token costs one read.
 */
export const revokeIneligibleHostTokens = internalMutation
    .input({ organizationId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ revoked: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const { page: live } = await ctx.db.acpGatewayTokens.findMany({
            limit: 1,
            where: { organizationId: args.organizationId, state: { in: ["active", "pending"] }, userId: args.userId },
        });

        if (live.length === 0) {
            return { revoked: 0 };
        }

        const account = await judgeAccount(ctx, args.userId);
        // A deleted organization has no members left to find, which is what the refusal reads, and no record either.
        const eligible =
            (await getOrganization(ctx, args.organizationId)) !== null &&
            (await hostOrganizationRefusalCode(ctx, args.organizationId, args.userId)) === null &&
            account.status === "ok";

        return { revoked: eligible ? 0 : await revokeTokensOfMember(ctx, args.userId, args.organizationId, Date.now()) };
    });

/**
 * On the person's own shard: every live gateway token of a suspended or closed account, revoked. Queued by a suspension (`auth/admin.ts#banUser`)
 * as a job of its own, so that nothing else the suspension ends can fail and roll it back, and run by the shard's tick, which the suspension
 * arms and which tries again until it has worked. Costs one read where the person has no live token.
 */
export const revokeTokensOfClosedAccount = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const userId = currentUserShard();

        if (userId === undefined) {
            return null;
        }

        const live = await ctx.db.acpGatewayTokens.findFirst({ where: { expiresAt: { gt: ctx.now }, state: { in: ["active", "pending"] }, userId } });

        if (live && (await isAccountClosed(ctx, userId))) {
            await revokeTokensOfUser(ctx, userId, ctx.now);
        }

        return null;
    });

/** On the root shard: queues the check of every member of the organization who has a credit record, a page at a time. */
export const fanOutOrganizationHostTokens = internalMutation
    .input({ cursor: v.optional(v.string()), organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { continueCursor, isDone, page } = await ctx.db.memberCredits.findMany({
            cursor: args.cursor,
            limit: FAN_OUT_PAGE,
            where: { organizationId: args.organizationId },
        });

        for (const row of page) {
            await enqueueJob(
                internal.acp.gateway_token_eligibility.revokeIneligibleHostTokens,
                { organizationId: args.organizationId, userId: row.userId },
                { shardKey: row.userId },
            );
        }

        if (!isDone && continueCursor) {
            await enqueueJob(
                internal.acp.gateway_token_eligibility.fanOutOrganizationHostTokens,
                { cursor: continueCursor, organizationId: args.organizationId },
                { shardKey: ROOT_SHARD_KEY },
            );
        }

        return null;
    });

/** The member a better-auth membership route returned (`{ member }` or the member itself), or undefined. */
export const memberOfChange = (returned: unknown): string | undefined => {
    if (returned === null || typeof returned !== "object") {
        return undefined;
    }

    const member = "member" in returned ? returned.member : returned;
    const userId = typeof member === "object" && member !== null && "userId" in member ? member.userId : undefined;

    return typeof userId === "string" && userId !== "" ? userId : undefined;
};

/**
 * Queues the check of one member (better-auth's route hook, outside any transaction). Never throws: the membership change has already
 * happened; a queue that is down leaves the token to its expiry.
 */
export const queueMemberHostTokenCheck = async (organizationId: string, userId: string): Promise<void> => {
    try {
        await enqueueJob(internal.acp.gateway_token_eligibility.revokeIneligibleHostTokens, { organizationId, userId }, { shardKey: userId });
    } catch (error) {
        eligibilityLogger.error("Queueing the check of a member's gateway tokens failed", { error, organizationId });
    }
};

/** Queues the check of every member of an organization (a deleted organization, or a membership change that names no member). Never throws. */
export const queueOrganizationHostTokenCheck = async (organizationId: string): Promise<void> => {
    try {
        await enqueueJob(internal.acp.gateway_token_eligibility.fanOutOrganizationHostTokens, { organizationId }, { shardKey: ROOT_SHARD_KEY });
    } catch (error) {
        eligibilityLogger.error("Queueing the check of an organization's gateway tokens failed", { error, organizationId });
    }
};

/** The same, scheduled with the transaction that wrote the organization's policy, so a rolled-back write schedules nothing and a committed one cannot lose it. */
export const scheduleOrganizationHostTokenCheck = async (ctx: Pick<MutationCtx, "scheduler">, organizationId: string): Promise<void> => {
    await runAfterOnShard(ctx.scheduler, 0, internal.acp.gateway_token_eligibility.fanOutOrganizationHostTokens, { organizationId }, ROOT_SHARD_KEY);
};
