/** The daily limits a person sees are the ones their chats are charged against, and reading them takes nothing. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLimit } from "../lib/rate-limiter-mutations";
import schema from "../schema";
import { getDailyLimits } from "./limits";

const { session } = vi.hoisted(() => {
    return { session: { isAdmin: false, plan: null as "premium" | null } };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId ? { activeOrganization: null, ...session, userId: context.auth.userId } : null;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

const USER = "user-a";

let harness: ReturnType<typeof lunoraTest>;

const limits = async (): Promise<{ exempt: boolean; limits: { kind: string; limit: number; remaining: number; resetsAt?: number }[] }> =>
    await harness.withIdentity({ userId: USER } as never).query(getDailyLimits as never, {} as never);

const charge = async (key: string, count: number): Promise<void> => {
    await harness.run(async (ctx) => await applyLimit(ctx as never, { count, identifier: USER, key }));
};

describe("getDailyLimits", () => {
    beforeEach(() => {
        harness = lunoraTest(schema as never);
        session.isAdmin = false;
        session.plan = null;
    });

    afterEach(() => {
        harness.close();
    });

    it("counts what a send was charged, and taking a look charges nothing", async () => {
        await charge("chat/dailyText:free", 3);
        await limits();

        const { limits: seen } = await limits();
        const messages = seen.find(({ kind }) => kind === "messages");

        expect(messages).toMatchObject({ limit: 20, remaining: 17 });
        expect(messages?.resetsAt).toBeGreaterThan(Date.now());
        expect(seen.find(({ kind }) => kind === "images")).not.toHaveProperty("resetsAt");
    });

    it("reads the paid plan's limits, not what the free plan's were charged", async () => {
        await charge("chat/dailyText:free", 20);
        session.plan = "premium";

        const { limits: seen } = await limits();

        expect(seen.find(({ kind }) => kind === "messages")).toEqual({ kind: "messages", limit: 1000, remaining: 1000 });
    });

    it("has none for a platform admin, as a send charges them nothing", async () => {
        session.isAdmin = true;

        expect(await limits()).toEqual({ exempt: true, limits: [] });
    });
});
