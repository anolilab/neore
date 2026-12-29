/** What outlives a sign-in is handed only to one that is there now, also in the seconds the Worker still remembers it. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerDevice } from "../../devices/functions";
import { createConnection, regeneratePairingCode } from "../../messenger/functions";
import schema from "../../schema";
import { createTrigger, rotateWebhookSecret } from "../../triggers/functions";
import { requireLiveSignIn } from "./live-sign-in";

vi.mock("../../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) => {
        return { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId };
    };

    return {
        ...(await importOriginal<typeof import("../../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const HOUR = 3_600_000;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

type Call = (procedure: unknown, args: object) => Promise<unknown>;

/** Calls as a person whose token names a session with `row`, or one whose row is gone: signed out, or replaced after a changed password. */
const callerWith = async (row: Record<string, unknown> | null): Promise<{ call: Call; userId: string }> => {
    const { sessionId, userId } = await harness.run(async (ctx: any) => {
        const user = await ctx.db.insert("user", { createdAt: 1, email: "u@example.com", emailVerified: true, name: "U", updatedAt: 1 });
        const id = await ctx.db.insert("session", { createdAt: 1, expiresAt: Date.now() + HOUR, token: "t", updatedAt: 1, userId: user, ...row });

        if (row === null) {
            await ctx.db.delete("session", id);
        }

        return { sessionId: id, userId: user };
    });

    return { call: async (procedure, args) => await harness.withIdentity({ sessionId, userId } as never).mutation(procedure as never, args as never), userId };
};

const insert = async (table: string, row: object): Promise<string> => await harness.run(async (ctx: any) => await ctx.db.insert(table, row));

/** Everything a mutation hands out that goes on working after the sign-in. */
const HAND_OUTS: [string, (call: Call, userId: string) => Promise<unknown>, string][] = [
    ["a paired computer", async (call) => await call(registerDevice, { name: "Laptop", platform: "linux" }), "secret"],
    ["a messenger connection", async (call) => await call(createConnection, { platform: "telegram" }), "pairingCode"],
    [
        "a new messenger pairing code",
        async (call, userId) => {
            const connectionId = await insert("messengerConnections", { connectedAt: 1, platform: "telegram", status: "active", userId });

            return await call(regeneratePairingCode, { connectionId });
        },
        "pairingCode",
    ],
    ["a webhook trigger", async (call) => await call(createTrigger, { model: "m", name: "Hook", type: "webhook" }), "webhookSecret"],
    [
        "a new webhook secret",
        async (call, userId) => {
            const triggerId = await insert("triggers", { createdAt: 1, enabled: true, model: "m", name: "Hook", type: "webhook", updatedAt: 1, userId });

            return await call(rotateWebhookSecret, { triggerId });
        },
        "webhookSecret",
    ],
];

describe.each(HAND_OUTS)("%s", (_what, handOut, secret) => {
    it("is handed to a live sign-in", async () => {
        const { call, userId } = await callerWith({});

        await expect(handOut(call, userId)).resolves.toMatchObject({ [secret]: expect.any(String) });
    });

    it.each([
        ["was signed out or replaced", null, "UNAUTHORIZED"],
        ["has expired", { expiresAt: 1 }, "UNAUTHORIZED"],
        ["is an admin's", { impersonatedBy: "admin-1" }, "FORBIDDEN"],
    ])("is not handed to a sign-in that %s", async (_case, row, code) => {
        const { call, userId } = await callerWith(row);

        await expect(handOut(call, userId)).rejects.toMatchObject({ code });
    });
});

describe(requireLiveSignIn, () => {
    it("asks to try again when the session cannot be read, and does not call the sign-in ended", async () => {
        const ctx = {
            auth: {
                getIdentity: async () => {
                    return { sessionId: "session-1" };
                },
            },
            db: {
                session: {
                    findFirst: async () => {
                        throw new Error("D1 is away");
                    },
                },
            },
            now: 1,
            user: { userId: "user-1" },
        };

        await expect(requireLiveSignIn(ctx as never)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    });
});
