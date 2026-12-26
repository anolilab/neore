import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { judgeAccount } from "./access-rows";

const USER = "user-1";

describe(judgeAccount, () => {
    let t: ReturnType<typeof lunoraTest>;

    const judge = async () => await t.run(async (ctx: any) => await judgeAccount(ctx, USER));
    const patchUser = async (fields: object) => await t.run(async (ctx: any) => await ctx.db.patch("user", USER, fields));

    beforeEach(async () => {
        t = lunoraTest(schema);
        await t.run(async (ctx: any) => {
            await ctx.db.insert(
                "user",
                { _id: USER, createdAt: 1, email: "a@example.com", emailVerified: true, name: "Ada", updatedAt: 1 },
                { allowExplicitId: true },
            );
            await ctx.db.insert("organizationSecurity", { organizationId: "org-1", revision: 1, signInRule: "strong", updatedAt: 1 });
        });
    });

    it("lets an account in no organization with a rule through, and stops a suspended or missing one", async () => {
        await expect(judge()).resolves.toStrictEqual({ status: "ok" });

        await patchUser({ banned: true });
        await expect(judge()).resolves.toStrictEqual({ status: "banned" });

        await t.run(async (ctx: any) => await ctx.db.delete("user", USER));
        await expect(judge()).resolves.toStrictEqual({ status: "gone" });
    });

    it("holds a member to the rule until the account could pass it", async () => {
        await t.run(async (ctx: any) => await ctx.db.insert("member", { createdAt: 1, organizationId: "org-1", role: "member", userId: USER }));
        await expect(judge()).resolves.toMatchObject({ status: "refused" });

        await patchUser({ twoFactorEnabled: true });
        await expect(judge()).resolves.toStrictEqual({ status: "ok" });
    });

    it.each([
        ["oidc", "ok"],
        ["google", "refused"],
    ])("counts a link to %s as %s", async (providerId, status) => {
        await t.run(async (ctx: any) => {
            await ctx.db.insert("member", { createdAt: 1, organizationId: "org-1", role: "member", userId: USER });
            await ctx.db.insert("account", { accountId: "x", createdAt: 1, providerId, updatedAt: 1, userId: USER });
        });

        await expect(judge()).resolves.toMatchObject({ status });
    });
});
