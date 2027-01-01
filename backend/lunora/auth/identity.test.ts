/**
 * The profile and the flags an HTTP route reads for its caller, from one read of the `user` row. `measureDb` pins what
 * each case costs; the flags must equal what `getUserAuthFlagsQuery` answers for the same rows.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import schema from "../schema";
import { getUserAuthFlagsQuery } from "./functions";
import { getUserIdentityForHttp } from "./identity";

const HOUR_MS = 60 * 60 * 1000;

let harness: ReturnType<typeof lunoraTest>;

interface World {
    expired: string;
    others: string;
    paidOrganization: string;
    paidSession: string;
    personalSession: string;
    removedSession: string;
    user: string;
    userPro: string;
}

const seed = async (): Promise<World> =>
    await harness.run(async (ctx: any) => {
        const user = await ctx.db.insert("user", {
            createdAt: 0,
            email: "a@example.com",
            emailVerified: true,
            image: "https://img.test/a.png",
            name: "Ada",
            updatedAt: 0,
        });
        const userPro = await ctx.db.insert("user", {
            baseTier: "pro",
            createdAt: 0,
            email: "p@example.com",
            emailVerified: true,
            name: "Pro",
            role: "admin",
            updatedAt: 0,
        });
        const stranger = await ctx.db.insert("user", { createdAt: 0, email: "s@example.com", emailVerified: true, name: "Sam", updatedAt: 0 });
        const paidOrganization = await ctx.db.insert("organization", { baseTier: "pro", createdAt: 0, name: "Paid", slug: "paid" });
        // Paid, but the user is no member of it: the plan must not follow the session's `activeOrganizationId` alone.
        const unjoinedOrganization = await ctx.db.insert("organization", { baseTier: "pro", createdAt: 0, name: "Left", slug: "left" });

        await ctx.db.insert("member", { createdAt: 0, organizationId: paidOrganization, role: "member", userId: user });

        const session = async (fields: Record<string, unknown>) =>
            await ctx.db.insert("session", {
                createdAt: 0,
                expiresAt: Date.now() + HOUR_MS,
                token: `t-${String(Math.random())}`,
                updatedAt: 0,
                userId: user,
                ...fields,
            });

        return {
            expired: await session({ activeOrganizationId: paidOrganization, expiresAt: Date.now() - HOUR_MS }),
            others: await session({ activeOrganizationId: paidOrganization, userId: stranger }),
            paidOrganization,
            paidSession: await session({ activeOrganizationId: paidOrganization }),
            personalSession: await session({}),
            removedSession: await session({ activeOrganizationId: unjoinedOrganization }),
            user,
            userPro,
        };
    });

const identity = async (args: { sessionId?: string; userId: string }) =>
    await harness.run(async (ctx: any) => await ctx.runQuery(getUserIdentityForHttp, args));

const flagsQuery = async (args: { sessionId?: string; userId: string }) =>
    await harness.run(async (ctx: any) => await ctx.runQuery(getUserAuthFlagsQuery, args));

const costOf = async (args: { sessionId?: string; userId: string }) => {
    const { cost, result } = await measureDb(async () => await identity(args));

    return { byTable: cost.byTable, global: cost.global, result, rowsRead: cost.rowsRead, statements: cost.statements };
};

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("getUserIdentityForHttp", () => {
    it("gives a personal account its profile and free flags from one read of the user row", async () => {
        const world = await seed();

        await warmGlobalDb(harness);

        const { byTable, global, result, rowsRead, statements } = await costOf({ userId: world.user });

        expect(result).toStrictEqual({ email: "a@example.com", image: "https://img.test/a.png", isAnonymous: false, name: "Ada", plan: null, role: null });
        expect({ byTable, global, rowsRead, statements }).toStrictEqual({ byTable: { user: 1 }, global: 1, rowsRead: 1, statements: 1 });
    });

    it("reads user and session together for a personal web session", async () => {
        const world = await seed();

        await warmGlobalDb(harness);

        const { byTable, result, statements } = await costOf({ sessionId: world.personalSession, userId: world.user });

        expect(result).toMatchObject({ plan: null });
        expect(byTable).toStrictEqual({ session: 1, user: 1 });
        expect(statements).toBe(2);
    });

    it("gives a member the plan of the paid organization their session has active", async () => {
        const world = await seed();

        await warmGlobalDb(harness);

        const { byTable, result, statements } = await costOf({ sessionId: world.paidSession, userId: world.user });

        expect(result).toMatchObject({ isAnonymous: false, plan: "premium", role: null });
        expect(byTable).toStrictEqual({ member: 1, organization: 1, session: 1, user: 1 });
        expect(statements).toBe(4);
    });

    it("gives no organization plan without a session id", async () => {
        const world = await seed();

        expect(await identity({ userId: world.user })).toMatchObject({ plan: null });
    });

    it("answers null for a missing user and names no organization for it", async () => {
        const world = await seed();

        await warmGlobalDb(harness);

        const { byTable, result } = await costOf({ sessionId: world.paidSession, userId: "user-that-does-not-exist" });

        expect(result).toBeNull();
        expect(byTable).toStrictEqual({ session: 1, user: 1 });
    });

    it("gives the user's own Pro plan and role whatever the session is", async () => {
        const world = await seed();

        expect(await identity({ userId: world.userPro })).toMatchObject({ plan: "premium", role: "admin" });
    });

    it.each([
        ["an expired session", "expired"],
        ["another person's session id", "others"],
        ["a session id that does not exist", "missing"],
    ] as const)("gives %s no organization plan", async (_name, which) => {
        const world = await seed();
        const sessionId = which === "missing" ? "session-that-does-not-exist" : world[which];

        await warmGlobalDb(harness);

        const { byTable, result } = await costOf({ sessionId, userId: world.user });

        expect(result).toMatchObject({ plan: null });
        // No membership is read for a session that does not pass.
        expect(byTable.member).toBeUndefined();
        expect(byTable.organization).toBeUndefined();
    });

    it("gives no organization plan once the membership is gone, and reads the organization only after it passed", async () => {
        const world = await seed();

        await warmGlobalDb(harness);

        // The session still names an organization the user is not a member of.
        const { byTable, result } = await costOf({ sessionId: world.removedSession, userId: world.user });

        expect(result).toMatchObject({ plan: null });
        expect(byTable).toStrictEqual({ member: 1, session: 1, user: 1 });
    });

    it("answers the same flags as getUserAuthFlagsQuery for every case", async () => {
        const world = await seed();
        const cases: { sessionId?: string; userId: string }[] = [
            { userId: world.user },
            { userId: world.userPro },
            { sessionId: world.personalSession, userId: world.user },
            { sessionId: world.paidSession, userId: world.user },
            { sessionId: world.removedSession, userId: world.user },
            { sessionId: world.expired, userId: world.user },
            { sessionId: world.others, userId: world.user },
            { sessionId: world.paidSession, userId: world.userPro },
            { sessionId: "session-that-does-not-exist", userId: world.user },
        ];

        for (const args of cases) {
            const { isAnonymous, plan, role } = (await identity(args)) as Record<string, unknown>;

            expect({ isAnonymous, plan, role }).toStrictEqual(await flagsQuery(args));
        }
    });
});
