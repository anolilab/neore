/**
 * One unit of a user's DAILY generation quota, charged from background work.
 *
 * The HTTP routes charge through `lib/daily-limit.ts#chargeDailyLimit` with
 * the session user in hand. Work that runs later — the extra replies of a
 * group turn, a messenger voice note's transcription — has only a user id, so
 * this resolves the tier from the user row (and, for a turn run in an
 * organization, that organization's paid plan while they are still a member)
 * and charges the same keys.
 */
import { v } from "lunorash/server";

import { internalMutation, type MutationCtx } from "../_generated/server";
import { getMembersByUserId, getOrganization, getUser } from "../auth/lib/better-auth-queries";
import { resolveUserPlan } from "../auth/lib/plan";
import { claimOnce, hasClaim, releaseClaim } from "../lib/claim-once";
import { createRatelimit } from "../lib/rate-limiter";
import { applyLimit, refundLimitUnits } from "../lib/rate-limiter-mutations";
import { MAX_LENGTH } from "../lib/validators";
import { dailyLimitKeyOf, dailyLimitTierOf } from "./lib/daily-limit";

/** The claim scope of a unit taken for one request (`requestId`). */
export const DAILY_CHARGE_SCOPE = "daily-charge";

/** The claim scope of a refund that must happen once (`refundDailyCharge`'s `refundKey`). */
export const DAILY_REFUND_SCOPE = "daily-refund";

/** A retry of the same request must find its unit still claimed: it outlasts any retry of one run node. */
const DAILY_CHARGE_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How a user's `kind` of work is metered: exempt (an admin, as on the HTTP routes), limited by a daily `key`, or refused outright
 * (no such user, or the tier may not generate `kind`). Shared by the charge and by the read-only check of what is left.
 */
type DailyLimit = { exempt: true } | { exempt: false; key: string } | null;

const dailyLimitFor = async (
    ctx: MutationCtx,
    { kind, organizationId, userId }: { kind: "Audio" | "Image" | "Suggestion" | "Text" | "Video"; organizationId?: string; userId: string },
): Promise<DailyLimit> => {
    const user = await getUser(ctx, userId);

    if (!user) {
        return null;
    }

    if (user.role === "admin") {
        return { exempt: true };
    }

    let organization = null;

    if (organizationId) {
        const memberships = await getMembersByUserId(ctx, userId);
        const isMember = memberships.some((member) => member.organizationId === organizationId);

        organization = isMember ? await getOrganization(ctx, organizationId) : null;
    }

    const plan = resolveUserPlan(user, [organization]);

    const key = dailyLimitKeyOf(kind, dailyLimitTierOf({ isAnonymous: user.isAnonymous === true, plan, role: user.role ?? null }));

    return key ? { exempt: false, key } : null;
};

/**
 * Whether one unit of `kind` is left for the user, read without taking it. The model is not called for a reply the quota cannot pay
 * for; the charge after the call still settles it, so a race can still refuse, but a spent quota no longer buys a model call.
 * With a `requestId` whose unit is already taken, the answer is `true`: a retry of a charged reply (after its cache write failed)
 * is not refused for want of a unit it has already paid for.
 */
export const dailyUnitAvailable = internalMutation
    .input({
        kind: v.union(v.literal("Audio"), v.literal("Image"), v.literal("Suggestion"), v.literal("Text"), v.literal("Video")),
        organizationId: v.optional(v.string()),
        requestId: v.optional(v.string().max(MAX_LENGTH.long)),
        userId: v.string(),
    })
    .output(v.boolean())
    .mutation(async ({ args: { kind, organizationId, requestId, userId }, ctx }) => {
        const limit = await dailyLimitFor(ctx, { kind, organizationId, userId });

        if (!limit) {
            return false;
        }

        if (limit.exempt) {
            return true;
        }

        if (requestId !== undefined && (await hasClaim(ctx, DAILY_CHARGE_SCOPE, requestId))) {
            return true;
        }

        const { remaining } = await createRatelimit(limit.key, ctx.db as never).getRemaining(userId);

        return remaining >= 1;
    });

/**
 * Charge `count` units (default one) of `kind` to `userId`'s daily quota, all or nothing. `false` when they
 * do not all fit, the tier may not generate `kind` at all, or the user is gone — the caller stops there.
 * Platform admins are exempt, as on the HTTP routes.
 *
 * With a `requestId` the units are taken once per request: a retry of the same request returns `true`
 * without a second charge. The claim and the units are one transaction, and a refused charge releases its
 * claim, so a retry after a refusal is charged normally.
 */
export const chargeDailyUnit = internalMutation
    .input({
        count: v.optional(v.number()),
        kind: v.union(v.literal("Audio"), v.literal("Image"), v.literal("Suggestion"), v.literal("Text"), v.literal("Video")),
        organizationId: v.optional(v.string()),
        requestId: v.optional(v.string().max(MAX_LENGTH.long)),
        userId: v.string(),
    })
    .output(v.boolean())
    .mutation(async ({ args: { count = 1, kind, organizationId, requestId, userId }, ctx }) => {
        const limit = await dailyLimitFor(ctx, { kind, organizationId, userId });

        if (!limit) {
            return false;
        }

        if (limit.exempt) {
            return true;
        }

        const { key } = limit;

        // A request whose unit is already claimed was charged by an earlier attempt: it is not charged again.
        if (requestId !== undefined && !(await claimOnce(ctx, DAILY_CHARGE_SCOPE, requestId, DAILY_CHARGE_CLAIM_TTL_MS, userId))) {
            return true;
        }

        const limiter = createRatelimit(key, ctx.db as never);
        const units = Math.max(1, Math.trunc(count));
        // Checked before the limiter, which throws rather than refuses a count above its capacity.
        const { remaining } = await limiter.getRemaining(userId);
        const { ok } = units <= remaining ? await limiter.limit(userId, { count: units }) : { ok: false };

        if (!ok && requestId !== undefined) {
            await releaseClaim(ctx, DAILY_CHARGE_SCOPE, requestId);
        }

        return ok;
    });

/**
 * {@link chargeDailyLimit}'s charge for one keyed send (`chargeKey`, `chat/start-claim.ts#startChargeKey`): the units are
 * taken once per key. The claim and the units are one transaction; a send already charged under the key answers `ok`
 * with no second charge, and a refused charge releases its claim, so a retry after a refusal is charged normally. The
 * claim outlives the send's own claim being given back after a failed save, so its retry is not charged again.
 */
export const chargeDailyLimitOnce = internalMutation
    .input({ chargeKey: v.string().max(MAX_LENGTH.long), count: v.optional(v.number()), identifier: v.string(), key: v.string() })
    .output(v.object({ ok: v.boolean(), retryAfter: v.optional(v.number()), windowStart: v.optional(v.number()) }))
    .mutation(async ({ args: { chargeKey, count, identifier, key }, ctx }) => {
        if (!(await claimOnce(ctx, DAILY_CHARGE_SCOPE, chargeKey, DAILY_CHARGE_CLAIM_TTL_MS, identifier))) {
            return { ok: true };
        }

        const { ok, retryAfter, windowStart } = await applyLimit(ctx, { count, identifier, key });

        if (!ok) {
            await releaseClaim(ctx, DAILY_CHARGE_SCOPE, chargeKey);
        }

        return {
            ok,
            ...(retryAfter !== undefined && { retryAfter }),
            ...(windowStart !== undefined && { windowStart }),
        };
    });

/**
 * Undoes a charge for a send that was then refused, after the units were taken: the window gets its units back
 * (`refundLimitUnits`), if the charge's window (`windowStart`) is still current. A keyed charge's claim is released with it, so
 * the send's retry is charged normally rather than found already charged. Without a `windowStart` (a keyed retry that found its
 * claim already held, so this attempt took no units) nothing is given back and the claim stays: the first attempt's unit then
 * pays for the send that succeeds, instead of that send being charged a second time.
 */
export const refundDailyCharge = internalMutation
    .input({
        chargeKey: v.optional(v.string().max(MAX_LENGTH.long)),
        count: v.number(),
        identifier: v.string(),
        key: v.string(),
        /**
         * Makes the refund once-only: the units go back the first time this key is seen, in the same transaction as the claim, and a repeat (a
         * retry of a refund whose answer was lost) gives nothing back. A media run's job id (`chat/media-refund.ts`).
         */
        refundKey: v.optional(v.string().max(MAX_LENGTH.long)),
        windowStart: v.optional(v.number()),
    })
    .output(v.null())
    .mutation(async ({ args: { chargeKey, count, identifier, key, refundKey, windowStart }, ctx }) => {
        if (windowStart === undefined) {
            return null;
        }

        if (refundKey !== undefined && !(await claimOnce(ctx, DAILY_REFUND_SCOPE, refundKey, DAILY_CHARGE_CLAIM_TTL_MS, identifier))) {
            return null;
        }

        if (chargeKey !== undefined) {
            await releaseClaim(ctx, DAILY_CHARGE_SCOPE, chargeKey);
        }

        await refundLimitUnits(ctx, { count, identifier, key, windowStart });

        return null;
    });
