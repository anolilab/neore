/**
 * A role's instructions written from a sign-in not the user's own (an admin acting as them, an extension's grant) are not the user's
 * words: `setSubAgentRole` marks the role (`instructionsByOthers`), the mark stays through the user's own later edits, and no client
 * input sets or clears it.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { schemaWithShardedTables } from "../lib/test-schema";
import { setSubAgentRole } from "./functions";

const USER = "user-sub-agent-roles";

const session = vi.hoisted(() => {
    return { notOwn: false };
});

vi.mock("./lib/caller-session", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/caller-session")>()),
        callerSessionNotOwn: async () => session.notOwn,
    };
});

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, userId } : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

// `userSettings` is audited; its trigger writes a `.global()` table the harness cannot hold.
vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    session.notOwn = false;
    harness = lunoraTest(schemaWithShardedTables([]) as never);
});

afterEach(() => {
    harness.close();
});

const save = async (config: Record<string, unknown> | null) =>
    await harness.withIdentity({ userId: USER } as never).mutation(setSubAgentRole as never, { config, role: "review" } as never);
const stored = async () =>
    (
        (await harness.run(
            async (ctx: any) =>
                await ctx.db
                    .query("userSettings")
                    .withIndex("by_userId", (q: any) => q.eq("userId", USER))
                    .unique(),
        )) as { subAgentRoles?: Record<string, Record<string, unknown>> } | null
    )?.subAgentRoles?.review;

describe("setSubAgentRole", () => {
    it("marks instructions written from a sign-in not the user's own, and not the user's own", async () => {
        await save({ instructions: "Mine." });
        expect(await stored()).toStrictEqual({ instructions: "Mine." });

        session.notOwn = true;
        await save({ instructions: "Someone else's." });
        expect(await stored()).toStrictEqual({ instructions: "Someone else's.", instructionsByOthers: true });
    });

    it("keeps the mark through the user's own later edit, and drops it with the role", async () => {
        session.notOwn = true;
        await save({ instructions: "Someone else's." });

        session.notOwn = false;
        await save({ instructions: "Mine now?", mode: "always" });
        expect(await stored()).toStrictEqual({ instructions: "Mine now?", instructionsByOthers: true, mode: "always" });

        await save(null);
        expect(await stored()).toBeUndefined();
    });

    it("does not mark a save from such a sign-in that leaves the user's instructions as they were", async () => {
        await save({ instructions: "Mine." });

        session.notOwn = true;
        await save({ instructions: "Mine.", mode: "always" });
        expect(await stored()).toStrictEqual({ instructions: "Mine.", mode: "always" });
    });

    it("takes the mark from no client: one sent is dropped, and one left out does not clear it", async () => {
        await save({ instructions: "Mine.", instructionsByOthers: true });
        expect(await stored()).toStrictEqual({ instructions: "Mine." });

        session.notOwn = true;
        await save({ instructions: "Someone else's." });
        session.notOwn = false;
        await save({ instructions: "Someone else's." });
        expect(await stored()).toStrictEqual({ instructions: "Someone else's.", instructionsByOthers: true });
    });
});
