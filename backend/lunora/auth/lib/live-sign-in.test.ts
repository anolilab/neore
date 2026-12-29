/** What outlives a sign-in is handed only to one that is there now, also in the seconds the Worker still remembers it. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerDevice } from "../../devices/functions";
import { insertOwnBrowser } from "../../devices/own-browser";
import { createConnection, regeneratePairingCode } from "../../messenger/functions";
import { rotateRunWebhookSecret, saveRunWebhook } from "../../run-webhooks/functions";
import schema from "../../schema";
import { enableWatchWebhook } from "../../source-control/freshness";
import { createPluginTrigger, createTrigger, rotateWebhookSecret } from "../../triggers/functions";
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

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

interface Caller {
    call: (procedure: unknown, args: object) => Promise<unknown>;
    /** An internal function, as an action of the caller's calls it. */
    callInternal: (procedure: unknown, args: object) => Promise<unknown>;
    userId: string;
}

/** How the caller's token names the sign-in, its row (`null`: signed out, or replaced after a changed password), and the account. */
interface SignIn {
    claim?: "grantSessionId" | "sessionId";
    row?: Record<string, unknown> | null;
    user?: Record<string, unknown>;
}

const callerWith = async ({ claim = "sessionId", row = {}, user = {} }: SignIn): Promise<Caller> => {
    const { sessionId, userId } = await harness.run(async (ctx: any) => {
        const id = await ctx.db.insert("user", { createdAt: 1, email: "u@example.com", emailVerified: true, name: "U", updatedAt: 1, ...user });
        const session = await ctx.db.insert("session", { createdAt: 1, expiresAt: Date.now() + HOUR, token: "t", updatedAt: 1, userId: id, ...row });

        if (row === null) {
            await ctx.db.delete("session", session);
        }

        return { sessionId: session, userId: id };
    });
    const as = harness.withIdentity({ [claim]: sessionId, userId } as never);

    return {
        call: async (procedure, args) => await as.mutation(procedure as never, args as never),
        callInternal: async (procedure, args) => await as.run(async (ctx: any) => await ctx.runMutation(procedure, args)),
        userId,
    };
};

const insert = async (table: string, row: object): Promise<string> => await harness.run(async (ctx: any) => await ctx.db.insert(table, row));

const WEBHOOK = { model: "m", name: "Hook", type: "webhook" };
const RUN_WEBHOOK = { enabled: true, url: "https://hooks.example.com/neore" };

const WATCHED = (userId: string) => {
    return {
        checkedAt: 0,
        createdAt: 1,
        dirtyAt: 0,
        etag: null,
        hostOrigin: "https://github.com",
        lastStatus: "ok",
        leasedAt: 0,
        login: null,
        nextPollAt: 1,
        repository: "octo/hello",
        requested: [],
        seeded: false,
        userId,
        webhookSeenAt: 0,
    };
};

/** Everything a mutation hands out that goes on working after the sign-in. */
const HAND_OUTS: [string, (caller: Caller) => Promise<unknown>, string][] = [
    [
        "the person's own browser",
        async ({ callInternal, userId }) => await callInternal(insertOwnBrowser, { name: "Chrome", platform: "linux", userId }),
        "secret",
    ],
    ["a messenger connection", async ({ call }) => await call(createConnection, { platform: "telegram" }), "pairingCode"],
    [
        "a new messenger pairing code",
        async ({ call, userId }) => {
            const connectionId = await insert("messengerConnections", { connectedAt: 1, platform: "telegram", status: "active", userId });

            return await call(regeneratePairingCode, { connectionId });
        },
        "pairingCode",
    ],
    ["a webhook trigger", async ({ call }) => await call(createTrigger, WEBHOOK), "webhookSecret"],
    [
        "a plugin's webhook trigger",
        async ({ callInternal, userId }) =>
            await callInternal(createPluginTrigger, { ...WEBHOOK, plan: "premium", pluginInstallId: "install-1", pluginMarker: "install-1:hook", userId }),
        "webhookSecret",
    ],
    [
        "a new webhook secret",
        async ({ call, userId }) => {
            const triggerId = await insert("triggers", { ...WEBHOOK, createdAt: 1, enabled: true, updatedAt: 1, userId });

            return await call(rotateWebhookSecret, { triggerId });
        },
        "webhookSecret",
    ],
    ["the run webhook", async ({ call }) => await call(saveRunWebhook, RUN_WEBHOOK), "secret"],
    [
        "a new run webhook secret",
        async ({ call, userId }) => {
            await insert("runWebhooks", { ...RUN_WEBHOOK, createdAt: 1, secretCiphertext: "c", updatedAt: 1, userId });

            return await call(rotateRunWebhookSecret, {});
        },
        "secret",
    ],
    [
        "a repository's webhook",
        async ({ call, userId }) => {
            await insert("watchedRepositories", WATCHED(userId));

            return await call(enableWatchWebhook, { repository: "octo/hello" });
        },
        "secret",
    ],
];

// Its name reaches the device's tool descriptions and its secret answers as the person's own computer: the owner's own sign-in pairs one,
// never a browser extension's grant (`devices/functions.ts#registerDevice`).
describe("a paired computer", () => {
    const pair = async (caller: Caller) => await caller.call(registerDevice, { name: "Laptop", platform: "linux" });

    it.each<[string, SignIn]>([
        ["a live sign-in", {}],
        ["the desktop app", { claim: "grantSessionId", row: { clientGrant: "desktop" } }],
        ["the phone app", { claim: "grantSessionId", row: { clientGrant: "mobile" } }],
        ["an account whose suspension is over", { user: { banExpires: 1, banned: true } }],
    ])("is handed to %s", async (_case, signIn) => {
        await expect(pair(await callerWith(signIn))).resolves.toMatchObject({ secret: expect.any(String) });
    });

    it.each<[string, SignIn, string]>([
        ["the browser extension", { claim: "grantSessionId", row: { clientGrant: "extension" } }, "FORBIDDEN"],
        ["a sign-in that was signed out or replaced", { row: null }, "UNAUTHORIZED"],
        ["a sign-in that has expired", { row: { expiresAt: 1 } }, "UNAUTHORIZED"],
        ["an app that was signed out", { claim: "grantSessionId", row: null }, "UNAUTHORIZED"],
        ["an admin acting as the person", { row: { impersonatedBy: "admin-1" } }, "FORBIDDEN"],
        ["a suspended account whose sign-ins are not ended yet", { user: { banned: true } }, "FORBIDDEN"],
    ])("is not handed to %s, and leaves no route behind", async (_case, signIn, code) => {
        await expect(pair(await callerWith(signIn))).rejects.toMatchObject({ code });

        // A route is a global write: no refusal takes it back.
        expect(await harness.run(async (ctx: any) => await ctx.db.shardRoutes.findMany({}))).toMatchObject({ page: [] });
    });
});

describe.each(HAND_OUTS)("%s", (_what, handOut, secret) => {
    it.each<[string, SignIn]>([
        ["a live sign-in", {}],
        ["the desktop app", { claim: "grantSessionId", row: { clientGrant: "desktop" } }],
        ["the phone app", { claim: "grantSessionId", row: { clientGrant: "mobile" } }],
        ["the browser extension", { claim: "grantSessionId", row: { clientGrant: "extension" } }],
        ["an account whose suspension is over", { user: { banExpires: 1, banned: true } }],
    ])("is handed to %s", async (_case, signIn) => {
        await expect(handOut(await callerWith(signIn))).resolves.toMatchObject({ [secret]: expect.any(String) });
    });

    it.each<[string, SignIn, string]>([
        ["a sign-in that was signed out or replaced", { row: null }, "UNAUTHORIZED"],
        ["a sign-in that has expired", { row: { expiresAt: 1 } }, "UNAUTHORIZED"],
        ["an app that was signed out", { claim: "grantSessionId", row: null }, "UNAUTHORIZED"],
        ["an admin acting as the person", { row: { impersonatedBy: "admin-1" } }, "FORBIDDEN"],
        ["a suspended account whose sign-ins are not ended yet", { user: { banned: true } }, "FORBIDDEN"],
    ])("is not handed to %s, and leaves no route behind", async (_case, signIn, code) => {
        await expect(handOut(await callerWith(signIn))).rejects.toMatchObject({ code });

        // A route is a global write: no refusal takes it back.
        expect(await harness.run(async (ctx: any) => await ctx.db.shardRoutes.findMany({}))).toMatchObject({ page: [] });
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
