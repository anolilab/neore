/**
 * What is left of the caller's daily limits: the same keys, tier and shard the chat routes charge (`chat/lib/daily-limit.ts`), read
 * without taking anything.
 */
import { v } from "lunorash/server";

import { getUser } from "../auth/lib/better-auth-queries";
import type { DailyLimitKind } from "../chat/lib/daily-limit";
import { dailyLimitKeyOf, dailyLimitTierOf } from "../chat/lib/daily-limit";
import { authQuery } from "../lib/crpc";
import { createRatelimit, RATE_LIMIT_CONFIGS } from "../lib/rate-limiter";

/** `Suggestion` is left out: the app spends it on its own follow-up suggestions, never on something a person asks for. */
const KINDS = [
    ["Text", "messages"],
    ["Image", "images"],
    ["Video", "videos"],
    ["Audio", "audio"],
] as const satisfies ReadonlyArray<readonly [DailyLimitKind, string]>;

/**
 * One entry per kind the caller's plan may generate. `resetsAt` comes with a limit something was taken from: an untouched window has
 * not started. A platform admin has no daily limits: `exempt`, and no entries.
 */
export const getDailyLimits = authQuery
    .output(
        v.object({
            exempt: v.boolean(),
            limits: v.array(
                v.object({
                    kind: v.union(v.literal("messages"), v.literal("images"), v.literal("videos"), v.literal("audio")),
                    limit: v.number(),
                    remaining: v.number(),
                    resetsAt: v.optional(v.number()),
                }),
            ),
        }),
    )
    .query(async ({ ctx }) => {
        const { isAdmin, plan, userId } = ctx.user;

        if (isAdmin) {
            return { exempt: true, limits: [] };
        }

        const account = await getUser(ctx, userId);
        const tier = dailyLimitTierOf({ isAnonymous: account?.isAnonymous === true, plan });
        const limits = await Promise.all(
            KINDS.map(async ([kind, name]) => {
                const key = dailyLimitKeyOf(kind, tier);

                if (key === undefined) {
                    return undefined;
                }

                const { rate } = RATE_LIMIT_CONFIGS[key];
                const { remaining, reset } = await createRatelimit(key, ctx.db as never, "closed", () => ctx.now).getRemaining(userId);
                const left = Math.floor(remaining);

                return { kind: name, limit: rate, remaining: left, ...(left < rate && { resetsAt: reset }) };
            }),
        );

        return { exempt: false, limits: limits.filter((limit) => limit !== undefined) };
    });
