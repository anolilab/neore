/**
 * What full authentication reads: the caller's `user` row and `session` row once
 * each per authenticated call (`test/db-cost.ts` counts the statements).
 */
import { lunoraTest } from "@lunora/testing";
import { v } from "lunorash/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import { getAuthUserIdentity } from "../auth/session";
import schema from "../schema";
import { authMutation, authQuery, liteAuthQuery } from "./crpc";

const callerOf = (user: {
    activeOrganization: unknown;
    email: string;
    image?: string | null;
    impersonatedBy?: string | null;
    isAdmin: boolean;
    name: string;
    plan?: string | null;
    role?: string | null;
    userId: string;
}) => {
    return {
        activeOrganization: user.activeOrganization,
        email: user.email,
        image: user.image ?? null,
        impersonatedBy: user.impersonatedBy ?? null,
        isAdmin: user.isAdmin,
        name: user.name,
        plan: user.plan ?? null,
        role: user.role ?? null,
        userId: user.userId,
    };
};

/** Procedures on the real builders, so the auth middleware runs exactly as it does in production. */
const readCaller = authQuery
    .input({})
    .output(v.any())
    .query(async ({ ctx }) => callerOf(ctx.user));

const writeCaller = authMutation
    .input({})
    .output(v.any())
    .mutation(async ({ ctx }) => callerOf(ctx.user));

const liteCaller = liteAuthQuery
    .input({})
    .output(v.any())
    .query(async ({ ctx }) => callerOf(ctx.user));

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const seedUser = async (fields: Record<string, unknown> = {}, session: Record<string, unknown> | false = {}) =>
    await harness.run(async (ctx: any) => {
        const userId = (await ctx.db.insert("user", {
            createdAt: 0,
            email: "ada@example.com",
            emailVerified: true,
            name: "Ada",
            updatedAt: 0,
            ...fields,
        })) as string;

        if (session === false) {
            return { sessionId: undefined, userId };
        }

        const sessionId = (await ctx.db.insert("session", {
            createdAt: 0,
            expiresAt: Date.now() + 60_000,
            token: `token-${userId}`,
            updatedAt: 0,
            userId,
            ...session,
        })) as string;

        return { sessionId, userId };
    });

describe("full auth reads the caller once", () => {
    it("authQuery and authMutation each read one user row and one session row", async () => {
        const { sessionId, userId } = await seedUser();

        await warmGlobalDb(harness);

        const query = await measureDb(async () => await harness.withIdentity({ sessionId, userId }).query(readCaller as never, {} as never));

        expect(query.result).toStrictEqual({
            activeOrganization: null,
            email: "ada@example.com",
            image: null,
            impersonatedBy: null,
            isAdmin: false,
            name: "Ada",
            plan: null,
            role: null,
            userId,
        });
        expect(query.cost.byTable).toStrictEqual({ session: 1, user: 1 });
        expect(query.cost.global).toBe(2);

        const mutation = await measureDb(async () => await harness.withIdentity({ sessionId, userId }).mutation(writeCaller as never, {} as never));

        expect(mutation.result).toStrictEqual(query.result);
        expect(mutation.cost.byTable).toStrictEqual({ session: 1, user: 1 });
        expect(mutation.cost.global).toBe(2);
    });

    it("a missing user reads no session and returns null", async () => {
        const sessionId = (await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("session", {
                    createdAt: 0,
                    expiresAt: Date.now() + 60_000,
                    token: "token-missing",
                    updatedAt: 0,
                    userId: "missing-user",
                }),
        )) as string;

        await warmGlobalDb(harness);

        const { cost } = await measureDb(async () => {
            await expect(harness.withIdentity({ sessionId, userId: "missing-user" }).query(readCaller as never, {} as never)).rejects.toMatchObject({
                code: "UNAUTHORIZED",
            });
        });

        expect(cost.byTable).toStrictEqual({ user: 1 });
        expect(cost.global).toBe(1);
    });

    it("a banned user is refused after one user and one session read", async () => {
        const { sessionId, userId } = await seedUser({ banned: true, banReason: "spam" });

        await warmGlobalDb(harness);

        const { cost } = await measureDb(async () => {
            await expect(harness.withIdentity({ sessionId, userId }).query(readCaller as never, {} as never)).rejects.toMatchObject({
                code: "FORBIDDEN",
                message: "spam",
            });
        });

        expect(cost.byTable).toStrictEqual({ session: 1, user: 1 });
        expect(cost.global).toBe(2);
    });

    it("reuses the user row for an active organization's membership, role and plan", async () => {
        const { organizationId, sessionId, userId } = await harness.run(async (ctx: any) => {
            const ownerId = (await ctx.db.insert("user", {
                createdAt: 0,
                email: "ada@example.com",
                emailVerified: true,
                name: "Ada",
                role: "admin",
                updatedAt: 0,
            })) as string;
            const orgId = (await ctx.db.insert("organization", { baseTier: "pro", createdAt: 0, name: "Acme", slug: "acme" })) as string;

            await ctx.db.insert("member", { createdAt: 0, organizationId: orgId, role: "owner", userId: ownerId });

            const orgSessionId = (await ctx.db.insert("session", {
                activeOrganizationId: orgId,
                createdAt: 0,
                expiresAt: Date.now() + 60_000,
                token: "token-org",
                updatedAt: 0,
                userId: ownerId,
            })) as string;

            return { organizationId: orgId, sessionId: orgSessionId, userId: ownerId };
        });

        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => await harness.withIdentity({ sessionId, userId }).query(readCaller as never, {} as never));

        expect(result).toMatchObject({
            activeOrganization: { id: organizationId, name: "Acme", role: "owner", slug: "acme" },
            isAdmin: true,
            plan: "premium",
            role: "admin",
            userId,
        });
        expect(cost.byTable).toStrictEqual({ member: 1, organization: 1, session: 1, user: 1 });
        expect(cost.global).toBe(4);
    });

    it("keeps lite auth on one user row and no session read", async () => {
        const { sessionId, userId } = await seedUser();

        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => await harness.withIdentity({ sessionId, userId }).query(liteCaller as never, {} as never));

        expect(result).toStrictEqual({
            activeOrganization: null,
            email: "ada@example.com",
            image: null,
            impersonatedBy: null,
            isAdmin: false,
            name: "Ada",
            plan: null,
            role: null,
            userId,
        });
        expect(cost.byTable).toStrictEqual({ user: 1 });
        expect(cost.global).toBe(1);
    });

    it("resolves an identity without a session id without reading a session", async () => {
        const { userId } = await seedUser({}, false);

        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => await harness.withIdentity({ userId }).query(readCaller as never, {} as never));

        expect(result).toMatchObject({ email: "ada@example.com", userId });
        expect(cost.byTable).toStrictEqual({ user: 1 });
        expect(cost.global).toBe(1);
    });
});

describe("getAuthUserIdentity", () => {
    it("keeps the same identity shape from one user row read", async () => {
        const { sessionId, userId } = await seedUser();

        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(
            async () => await harness.withIdentity({ sessionId, userId }).run(async (ctx: any) => await getAuthUserIdentity(ctx)),
        );

        expect(result).toStrictEqual({
            email: "ada@example.com",
            name: "Ada",
            pictureUrl: undefined,
            sessionId,
            subject: userId,
            userId,
        });
        expect(cost.byTable).toStrictEqual({ user: 1 });
        expect(cost.global).toBe(1);
    });
});
