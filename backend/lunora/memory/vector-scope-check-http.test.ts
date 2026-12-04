import { describe, expect, it, vi } from "vitest";

import type { MemoryVectorScopeCheckResult } from "./vector-scope-check";
import { createMemoryVectorScopeCheckHandler } from "./vector-scope-check-http";

const TOKEN = "admin-token-for-tests";
const RESULT: MemoryVectorScopeCheckResult = {
    backfilledFound: true,
    counted: true,
    done: true,
    erasing: false,
    filteredHits: 3,
    keyless: 0,
    memoryVectors: 2,
    otherScopeExcluded: true,
    probeFound: true,
    probeRemoved: true,
};

const handlerWith = (
    options: { environment?: string; known?: boolean; run?: () => Promise<MemoryVectorScopeCheckResult>; token?: string; underLimit?: boolean } = {},
) => {
    const run = vi.fn(options.run ?? (async () => RESULT));
    // The account a request names: "user-1" by id or by address, unless the test makes it unknown.
    const resolveUser = vi.fn(async () => (options.known === false ? null : "user-1"));
    const rateLimit = vi.fn(async () => (options.underLimit === false ? { ok: false, retryAfter: 90_000 } : { ok: true }));
    const handler = createMemoryVectorScopeCheckHandler({
        adminToken: () => options.token ?? TOKEN,
        environment: () => options.environment ?? "preview",
        rateLimit,
        resolveUser,
        run,
    });

    return { handler, rateLimit, resolveUser, run };
};

const post = (authorization?: string, body?: unknown): Request =>
    new Request("https://backend.example.invalid/admin/memory-vector-scope-check", {
        ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
        headers: authorization === undefined ? {} : { authorization },
        method: "POST",
    });

describe("POST /admin/memory-vector-scope-check", () => {
    it("answers 401 without the admin token, and runs nothing", async () => {
        const { handler, run } = handlerWith();

        const responses = await Promise.all([
            handler(post(undefined, { userId: "u1" })),
            handler(post("Bearer wrong", { userId: "u1" })),
            handler(post(TOKEN, { userId: "u1" })),
        ]);

        expect(responses.map((response) => response.status)).toStrictEqual([401, 401, 401]);
        expect(run).not.toHaveBeenCalled();
    });

    it("fails closed with 503 when LUNORA_ADMIN_TOKEN is unset", async () => {
        const { handler, run } = handlerWith({ token: "" });
        const response = await handler(post("Bearer ", { userId: "u1" }));

        expect(response.status).toBe(503);
        expect(run).not.toHaveBeenCalled();
    });

    it("charges the rate limit before the token check", async () => {
        const { handler, rateLimit, run } = handlerWith({ underLimit: false });
        const response = await handler(post(`Bearer ${TOKEN}`, { userId: "u1" }));

        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBe("90");
        expect(rateLimit).toHaveBeenCalledOnce();
        expect(run).not.toHaveBeenCalled();
    });

    it.each(["production", "", "staging", "Production"])("answers 404 where ENVIRONMENT is %j, before the limit and the token", async (environment) => {
        const { handler, rateLimit, run } = handlerWith({ environment });
        const response = await handler(post(`Bearer ${TOKEN}`, { userId: "u1" }));

        expect(response.status).toBe(404);
        expect(await response.text()).toBe("Not Found");
        expect(rateLimit).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
    });

    it.each(["preview", "development"])("runs the check where ENVIRONMENT is %s, and answers its counts", async (environment) => {
        const { handler, run } = handlerWith({ environment });
        const response = await handler(post(`Bearer ${TOKEN}`, { userId: "user-1" }));

        expect(response.status).toBe(200);
        expect(await response.json()).toStrictEqual({ ...RESULT, passed: true });
        expect(run).toHaveBeenCalledExactlyOnceWith("user-1");
    });

    it.each([
        undefined,
        "",
        "not json",
        "[]",
        "null",
        { userId: "" },
        { userId: 7 },
        { id: "u1" },
        { extra: true, userId: "u1" },
        { userId: "x".repeat(1000) },
        { email: "no-at-sign" },
        { email: "a@b.c", userId: "u1" },
    ])("answers 400 for the body %j, and runs nothing", async (body) => {
        const { handler, run } = handlerWith();
        const response = await handler(post(`Bearer ${TOKEN}`, body));

        expect(response.status).toBe(400);
        expect(run).not.toHaveBeenCalled();
    });

    it("resolves an account by its address, and checks that account's shard", async () => {
        const { handler, resolveUser, run } = handlerWith();
        const response = await handler(post(`Bearer ${TOKEN}`, { email: "e2e-test@neore.test" }));

        expect(response.status).toBe(200);
        expect(resolveUser).toHaveBeenCalledWith({ email: "e2e-test@neore.test" });
        expect(run).toHaveBeenCalledWith("user-1");
        await expect(response.json()).resolves.toStrictEqual({ ...RESULT, passed: true });
    });

    it("answers 404 for an address or id no account has, and runs nothing, so a pass is never for nobody", async () => {
        const { handler, run } = handlerWith({ known: false });
        const responses = await Promise.all([
            handler(post(`Bearer ${TOKEN}`, { userId: "nobody" })),
            handler(post(`Bearer ${TOKEN}`, { email: "nobody@example.invalid" })),
        ]);

        expect(responses.map((response) => response.status)).toStrictEqual([404, 404]);
        await expect(responses[0]!.json()).resolves.toMatchObject({ code: "USER_NOT_FOUND" });
        expect(run).not.toHaveBeenCalled();
    });

    it.each([
        ["an unfinished walk", { done: false }],
        ["an incomplete count", { counted: false }],
        ["a keyless vector", { keyless: 1 }],
        ["no memory vector", { memoryVectors: 0 }],
        ["a probe not found", { probeFound: false }],
        ["a filter the index ignores", { otherScopeExcluded: false }],
        ["no walked vector found", { backfilledFound: false }],
        ["no walked vector at all", { backfilledFound: null }],
        ["a probe left behind", { probeRemoved: false }],
    ])("answers 422 with passed false for %s, so curl -f fails", async (_label, change) => {
        const { handler } = handlerWith({
            run: async () => {
                return { ...RESULT, ...change };
            },
        });
        const response = await handler(post(`Bearer ${TOKEN}`, { userId: "u1" }));

        expect(response.status).toBe(422);
        await expect(response.json()).resolves.toMatchObject({ passed: false });
    });

    it("answers 409 when the account is being erased", async () => {
        const { handler } = handlerWith({
            run: async () => {
                return { ...RESULT, erasing: true };
            },
        });
        const response = await handler(post(`Bearer ${TOKEN}`, { userId: "u1" }));

        expect(response.status).toBe(409);
    });

    it("answers 500 with no detail when the check throws", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const { handler } = handlerWith({
            run: async () => {
                throw new Error("secret detail");
            },
        });
        const response = await handler(post(`Bearer ${TOKEN}`, { userId: "u1" }));

        expect(response.status).toBe(500);
        expect(await response.text()).not.toContain("secret detail");
        error.mockRestore();
    });
});
