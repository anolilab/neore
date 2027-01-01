/**
 * `getCurrentUserInternal` on an HTTP action's context (no `db`): the chat, prompt and voice routes. The user row is
 * read once, in one internal query, and the sign-in's own session (never a grant's) decides the plan.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../../test/db-cost";
import { internal } from "../../_generated/internal";
import schema from "../../schema";
import { getUserIdentityForHttp } from "../identity";
import { getCurrentUserInternal } from "./helper";

const HOUR_MS = 60 * 60 * 1000;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

/** An HTTP action's context: `auth` and `runQuery`, no `db`. `runQuery` runs the real query over the harness. */
const httpContext = (userId: string | null, identity: Record<string, unknown> | null) => {
    const runQuery = vi.fn(async (reference: unknown, args: Record<string, unknown>) => {
        expect(reference).toBe(internal.auth.identity.getUserIdentityForHttp);

        return await harness.run(async (ctx: any) => await ctx.runQuery(getUserIdentityForHttp, args));
    });

    return { auth: { getIdentity: async () => identity, userId }, runQuery };
};

const seed = async () =>
    await harness.run(async (ctx: any) => {
        const user = await ctx.db.insert("user", { createdAt: 0, email: "a@example.com", emailVerified: true, name: "Ada", updatedAt: 0 });
        const organization = await ctx.db.insert("organization", { baseTier: "pro", createdAt: 0, name: "Paid", slug: "paid" });

        await ctx.db.insert("member", { createdAt: 0, organizationId: organization, role: "owner", userId: user });

        const session = await ctx.db.insert("session", {
            activeOrganizationId: organization,
            createdAt: 0,
            expiresAt: Date.now() + HOUR_MS,
            token: "t",
            updatedAt: 0,
            userId: user,
        });

        const personalSession = await ctx.db.insert("session", { createdAt: 0, expiresAt: Date.now() + HOUR_MS, token: "p", updatedAt: 0, userId: user });

        return { personalSession, session, user };
    });

describe("getCurrentUserInternal on an HTTP context", () => {
    it("runs one query for the profile and the flags, with the sign-in's session id", async () => {
        const { session, user } = await seed();
        const context = httpContext(user, { sessionId: session });

        const result = await getCurrentUserInternal(context as never);

        expect(context.runQuery).toHaveBeenCalledExactlyOnceWith(internal.auth.identity.getUserIdentityForHttp, { sessionId: session, userId: user });
        expect(result).toStrictEqual({
            _id: user,
            activeOrganization: null,
            email: "a@example.com",
            image: null,
            isAnonymous: false,
            name: "Ada",
            plan: "premium",
            role: null,
        });
    });

    it("reads each table at most once per request", async () => {
        const { personalSession, session, user } = await seed();

        await warmGlobalDb(harness);

        const cases = [
            ["an API key", {}, { user: 1 }],
            ["an app grant", { grantSessionId: session }, { user: 1 }],
            ["a personal web session", { sessionId: personalSession }, { session: 1, user: 1 }],
            ["a web session with a paid active organization", { sessionId: session }, { member: 1, organization: 1, session: 1, user: 1 }],
        ] as const;

        for (const [name, identity, byTable] of cases) {
            const { cost } = await measureDb(async () => await getCurrentUserInternal(httpContext(user, identity) as never));

            expect({ byTable: cost.byTable, name }).toStrictEqual({ byTable, name });
        }
    });

    it("sends no session id for an app grant, so the grant's organization gives it no plan", async () => {
        const { session, user } = await seed();
        const context = httpContext(user, { grantSessionId: session });

        const result = await getCurrentUserInternal(context as never);

        expect(context.runQuery).toHaveBeenCalledExactlyOnceWith(internal.auth.identity.getUserIdentityForHttp, { userId: user });
        expect(result).toMatchObject({ activeOrganization: null, plan: null });
    });

    it("sends no session id for an API key", async () => {
        const { user } = await seed();
        const context = httpContext(user, {});

        await getCurrentUserInternal(context as never);

        expect(context.runQuery).toHaveBeenCalledExactlyOnceWith(internal.auth.identity.getUserIdentityForHttp, { userId: user });
    });

    it("answers undefined for a user whose row is gone", async () => {
        const { session } = await seed();
        const context = httpContext("user-that-does-not-exist", { sessionId: session });

        expect(await getCurrentUserInternal(context as never)).toBeUndefined();
        expect(context.runQuery).toHaveBeenCalledOnce();
    });

    it("answers undefined, and reads nothing, with no signed-in user", async () => {
        const context = httpContext(null, null);

        expect(await getCurrentUserInternal(context as never)).toBeUndefined();
        expect(context.runQuery).not.toHaveBeenCalled();
    });

    it("lets a failing read reject instead of answering as a missing user", async () => {
        const context = {
            auth: {
                getIdentity: async () => {
                    return { sessionId: "s" };
                },
                userId: "u",
            },
            runQuery: vi.fn().mockRejectedValue(new Error("read failed")),
        };

        await expect(getCurrentUserInternal(context as never)).rejects.toThrow("read failed");
    });
});
