/** A webhook trigger made with a real API key, through the real route and the real mutation: a key names no session, and must not need one. */
import { apiKey } from "@better-auth/api-key";
import { lunoraTest } from "@lunora/testing";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { Hono } from "hono";
import type { LunoraHttpEnv } from "lunorash/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { API_KEY_OPTIONS } from "../auth";
import schema from "../schema";
import { createTrigger, rotateWebhookSecret } from "../triggers/functions";
import type { ApiKeyAuthApi } from "./identity";
import { resolveApiKeyIdentity } from "./identity";
import { createPublicApiRouter } from "./router";

vi.mock("../chat/http", () => {
    return { runChatStart: vi.fn() };
});

vi.mock("../lib/http-shard", () => {
    return {
        inShard: async (ctx: unknown, _shardKey: string, handler: (ctx: unknown) => Promise<unknown>) => await handler(ctx),
        shardContext: (ctx: unknown) => ctx,
    };
});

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

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const auth = betterAuth({
    baseURL: "http://localhost:3000",
    database: memoryAdapter({ account: [], apikey: [], session: [], user: [], verification: [] }),
    plugins: [apiKey(API_KEY_OPTIONS)],
    secret: "a-test-secret-that-is-long-enough-for-better-auth",
    telemetry: { enabled: false },
});
const keys = auth.api as unknown as ApiKeyAuthApi;

/** A person with a key of their own, as the door resolves it from the request. */
const keyHolder = async (user: Record<string, unknown> = {}) => {
    const userId = (await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 1, email: "u@example.com", emailVerified: true, name: "U", updatedAt: 1, ...user }),
    )) as string;
    const { key } = await keys.createApiKey({ body: { name: "CI", permissions: { triggers: ["write"] }, userId } });
    const identity = await resolveApiKeyIdentity(
        new Request("https://api.example/api/v1/triggers", { headers: { Authorization: `Bearer ${key}` } }),
        async (presented) => await keys.verifyApiKey({ body: { key: presented } }),
    );

    expect(identity).toMatchObject({ authMethod: "api_key", userId });

    return harness.withIdentity(identity as never);
};

const post = async (as: Awaited<ReturnType<typeof keyHolder>>, body: object): Promise<Response> => {
    const app = new Hono<LunoraHttpEnv>();

    app.use("*", async (c, next) => {
        const lunora = await as.run(async (ctx: any) => {
            return { auth: ctx.auth };
        });

        (c as unknown as { set: (key: string, value: unknown) => void }).set("lunora", {
            ...lunora,
            runMutation: async (reference: { __lunoraRef: string }, args: never) =>
                reference.__lunoraRef === "triggers_functions:createTrigger" ? await as.mutation(createTrigger as never, args) : { ok: true },
            runQuery: async () => null,
        });
        await next();
    });
    app.route("/api/v1", createPublicApiRouter());

    return await app.request("https://api.example/api/v1/triggers", {
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
        method: "POST",
    });
};

const HOOK = { model: "m", name: "Hook", type: "webhook" };

describe("a webhook trigger made with an API key", () => {
    it("answers with the secret, once the trigger is there", async () => {
        const response = await post(await keyHolder(), HOOK);

        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({ id: expect.any(String), webhookSecret: expect.any(String) });
        expect(await harness.run(async (ctx: any) => await ctx.db.query("triggers").collect())).toHaveLength(1);
    });

    it("is refused for a suspended account", async () => {
        const response = await post(await keyHolder({ banned: true }), HOOK);

        expect(response.status).toBe(403);
        expect(await harness.run(async (ctx: any) => await ctx.db.query("triggers").collect())).toHaveLength(0);
    });

    it("does not open what the public API does not offer", async () => {
        const as = await keyHolder();
        const response = await post(as, HOOK);
        const { id } = (await response.json()) as { id: string };

        await expect(as.mutation(rotateWebhookSecret as never, { triggerId: id } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
});
