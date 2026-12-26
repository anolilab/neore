import { lunoraTest } from "@lunora/testing";
import { describe, expect, it } from "vitest";

import { getRateLimitKey, RATE_LIMIT_CONFIGS } from "../lib/rate-limiter";
import { getOwnerRateLimitTier } from "../messenger/functions";
import schema from "../schema";
import { ANONYMOUS_TASKS_MESSAGE, loadTaskAccount, roundQuotaKeys, taskAccessProblem } from "./account";

describe("the tier of work that runs with no session", () => {
    /** The tiers a task round and an inbound messenger message get, for a user with this row and a membership of an organization with this one. */
    const tiersOf = async (user: object, organization?: object) =>
        await lunoraTest(schema, {}).run(async (ctx: any) => {
            const now = 1;
            const userId = await ctx.db.insert("user", { createdAt: now, email: "ada@example.com", emailVerified: true, name: "Ada", updatedAt: now, ...user });

            if (organization) {
                const organizationId = await ctx.db.insert("organization", { createdAt: now, name: "Acme", ...organization });

                await ctx.db.insert("member", { createdAt: now, organizationId, role: "member", userId });
            }

            const account = await loadTaskAccount(ctx, userId);

            return { messenger: await ctx.runQuery(getOwnerRateLimitTier, { userId }), task: account?.tier };
        });

    it.each([
        ["the user's own Pro", { baseTier: "pro" }, undefined],
        ["an organization on a paid tier", {}, { baseTier: "enterprise" }],
    ])("is premium for %s", async (_case, user, organization) => {
        expect(await tiersOf(user, organization)).toStrictEqual({ messenger: "premium", task: "premium" });
    });

    it("is free for a user and an organization that pay nothing", async () => {
        expect(await tiersOf({ baseTier: "free" }, { baseTier: "free" })).toStrictEqual({ messenger: "free", task: "free" });
    });
});

describe(taskAccessProblem, () => {
    it("refuses an anonymous or missing account and allows a real one", () => {
        expect(taskAccessProblem({ isAdmin: false, isAnonymous: true, isClosed: false, tier: "free" })).toBe(ANONYMOUS_TASKS_MESSAGE);
        expect(taskAccessProblem(null)).toEqual(expect.any(String));
        expect(taskAccessProblem({ isAdmin: false, isAnonymous: false, isClosed: false, tier: "free" })).toBeUndefined();
    });
});

describe(roundQuotaKeys, () => {
    it("charges the chat message limit and the tasks limit, for both tiers, and exempts admins", () => {
        for (const tier of ["free", "premium"] as const) {
            const keys = roundQuotaKeys({ isAdmin: false, isAnonymous: false, isClosed: false, tier });

            expect(keys).toStrictEqual([`chat/dailyText:${tier}`, `tasks/dailyRuns:${tier}`]);

            // An unknown key would make `createRatelimit` throw on every claim.
            for (const key of keys) {
                expect(Object.hasOwn(RATE_LIMIT_CONFIGS, key), key).toBe(true);
            }
        }

        expect(roundQuotaKeys({ isAdmin: true, isAnonymous: false, isClosed: false, tier: "free" })).toStrictEqual([]);
    });

    it("charges a chat round (an agent-switch summary) against the chat limit alone", () => {
        for (const tier of ["free", "premium"] as const) {
            expect(roundQuotaKeys({ isAdmin: false, isAnonymous: false, isClosed: false, tier }, "chat")).toStrictEqual([`chat/dailyText:${tier}`]);
        }

        expect(roundQuotaKeys({ isAdmin: true, isAnonymous: false, isClosed: false, tier: "free" }, "chat")).toStrictEqual([]);
    });

    it("keeps the tasks ceiling at or under the chat allowance it shares", () => {
        for (const tier of ["free", "premium"] as const) {
            expect(RATE_LIMIT_CONFIGS[getRateLimitKey("tasks/dailyRuns", tier)].rate).toBeLessThanOrEqual(RATE_LIMIT_CONFIGS[`chat/dailyText:${tier}`].rate);
        }
    });
});
