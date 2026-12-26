/** Pairing a computer needs a sign-in that is there now, also in the seconds the Worker still remembers it. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { registerDevice } from "./functions";

// The setup file lets every suite pair without a session; this one is about the check.
vi.unmock("../auth/lib/live-sign-in");

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) => {
        return { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId };
    };

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const HOUR = 3_600_000;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

/** Pairs as a caller whose token names a session with `row`, or one whose row is gone. */
const pairWith = async (row: Record<string, unknown> | null): Promise<unknown> => {
    const { sessionId, userId } = await harness.run(async (ctx: any) => {
        const user = await ctx.db.insert("user", { createdAt: 1, email: "u@example.com", emailVerified: true, name: "U", updatedAt: 1 });
        const id = await ctx.db.insert("session", { createdAt: 1, expiresAt: Date.now() + HOUR, token: "t", updatedAt: 1, userId: user, ...row });

        if (row === null) {
            await ctx.db.delete("session", id);
        }

        return { sessionId: id, userId: user };
    });

    return await harness.withIdentity({ sessionId, userId } as never).mutation(registerDevice as never, { name: "Laptop", platform: "linux" } as never);
};

describe("registerDevice", () => {
    it("pairs from a live sign-in", async () => {
        await expect(pairWith({})).resolves.toMatchObject({ secret: expect.any(String) });
    });

    it.each([
        ["was signed out", null, "UNAUTHORIZED"],
        ["has expired", { expiresAt: 1 }, "UNAUTHORIZED"],
        ["is an admin's", { impersonatedBy: "admin-1" }, "FORBIDDEN"],
    ])("pairs nothing from a sign-in that %s", async (_case, row, code) => {
        await expect(pairWith(row)).rejects.toMatchObject({ code });
    });
});
