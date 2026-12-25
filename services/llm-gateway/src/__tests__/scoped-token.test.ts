/// <reference types="node" />

/**
 * Scoped, budgeted tokens through the real app, on a real SQLite database (`d1FromSqlite`) with the mock
 * model: deny-by-default scope (`/v1/responses` included, which dispatches the chat request in-process),
 * and reserve-then-settle metering.
 */
import { describe, expect, it, vi } from "vitest";

import { MOCK_PRICING } from "../providers/mock-model.js";
import { BUDGETED_MAX_OUTPUT_TOKENS } from "../usage/key-budget.js";
import { chatRequest, heldAmount, holds, insertKey, keyRow, scopedEnv, statusOf } from "./helpers/scoped-token.js";
import { useTrackedAppFetch } from "./helpers/tracked-app-fetch.js";

// What each call held while it reached the provider; `read` is pointed at the current test's database by `freshEnv`.
const reserved = vi.hoisted(() => {
    return { amounts: [] as number[], read: (): number | undefined => undefined };
});
const providerCalls = vi.hoisted(() => {
    return { count: 0 };
});

vi.mock("../providers/factory.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../providers/factory.js")>();

    return {
        ...actual,
        createProviderModelForEnv: vi.fn(async (...args: Parameters<typeof actual.createProviderModelForEnv>) => {
            providerCalls.count += 1;

            const held = reserved.read();

            if (held !== undefined) {
                reserved.amounts.push(held);
            }

            return actual.createProviderModelForEnv(...args);
        }),
    };
});

const fetchApp = useTrackedAppFetch();

const freshEnv = (): ReturnType<typeof scopedEnv> => {
    const fresh = scopedEnv();

    reserved.read = () => heldAmount(fresh.db);

    return fresh;
};

const OTHER_TOKEN = "gk_host_other";
const PATH_TOKEN = "gk_host_path";
const BUDGET_ROUTE_TOKEN = "gk_plain_budget_route";
const BODY = { messages: [{ content: "ping", role: "user" }], model: "mock/echo" };
const HOST = { budget: 1_000_000, scope: "host-agent", sessionId: "session-1" } as const;

/** What the route reserves for the standard test call: the output cap at the mock price, plus a few input tokens. */
const reservedAmountOfOneCall = async (): Promise<number> => {
    const { db, env } = freshEnv();

    await insertKey(db, "gk_host_probe", HOST);
    reserved.amounts.length = 0;
    await fetchApp(chatRequest("gk_host_probe", BODY), env);

    return reserved.amounts[0] ?? 0;
};

const settledSpent = (db: ReturnType<typeof scopedEnv>["db"], keyHash: string): number => keyRow(db, keyHash).spent;

describe("a host-agent token", () => {
    it("is admitted on POST /v1/chat/completions, and its call is reserved and settled to the actual cost", async () => {
        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_host_chat", HOST);

        reserved.amounts.length = 0;

        const response = await fetchApp(chatRequest("gk_host_chat", BODY), env);
        const body = (await response.json()) as { usage: { completion_tokens: number; prompt_tokens: number } };

        expect(response.status).toBe(200);
        // Actual cost at the mock price: 1 microdollar an input token, 2 an output token. Not the reserve.
        expect(settledSpent(db, keyHash)).toBe(
            body.usage.prompt_tokens * MOCK_PRICING.inputPerMillion + body.usage.completion_tokens * MOCK_PRICING.outputPerMillion,
        );
        expect(settledSpent(db, keyHash)).toBeLessThan(reserved.amounts[0] ?? 0);
        expect(holds(db)).toEqual([]);
    });

    it("reserves at the gateway's output cap whatever max_tokens the caller sends", async () => {
        const { db, env } = freshEnv();

        await insertKey(db, "gk_host_cap", HOST);
        reserved.amounts.length = 0;

        await fetchApp(chatRequest("gk_host_cap", { ...BODY, max_tokens: 100_000_000 }), env);
        await fetchApp(chatRequest("gk_host_cap", BODY), env);

        const cap = BUDGETED_MAX_OUTPUT_TOKENS * MOCK_PRICING.outputPerMillion;

        expect(reserved.amounts).toHaveLength(2);

        for (const amount of reserved.amounts) {
            // The output cap at the output price, plus a handful of input tokens.
            expect(amount).toBeGreaterThanOrEqual(cap);
            expect(amount).toBeLessThan(cap + 200);
        }
    });

    it.each([
        ["/v1/embeddings", "POST"],
        ["/v1/videos", "POST"],
        ["/v1/music", "POST"],
        ["/v1/realtime", "GET"],
        ["/v1/rate-limits", "GET"],
        ["/v1/responses", "POST"],
    ])("is refused with a 403 on %s", async (path, method) => {
        const { db, env } = freshEnv();

        await insertKey(db, OTHER_TOKEN, HOST);
        providerCalls.count = 0;

        const request = new Request(`http://localhost${path}`, {
            ...(method === "POST" && {
                body: JSON.stringify(path === "/v1/responses" ? { input: "ping", model: "mock/echo" } : { input: "x", model: "x", prompt: "x" }),
            }),
            headers: { Authorization: `Bearer ${OTHER_TOKEN}`, "Content-Type": "application/json" },
            method,
        });
        const response = await fetchApp(request, env);

        expect(response.status).toBe(403);
        expect(holds(db)).toEqual([]);
        expect(providerCalls.count).toBe(0);
    });

    it("is refused on /v1/responses with no hold and no provider call, though the dispatched chat request would pass", async () => {
        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_host_resp", HOST);

        providerCalls.count = 0;

        const response = await fetchApp(chatRequest("gk_host_resp", { input: "ping", model: "mock/echo" }, { path: "/v1/responses" }), env);

        expect(response.status).toBe(403);
        expect(providerCalls.count).toBe(0);
        expect(holds(db)).toEqual([]);
        expect(settledSpent(db, keyHash)).toBe(0);
    });

    it("is refused when its scope is empty, unknown, or differs in case", async () => {
        const { db, env } = freshEnv();

        for (const [index, scope] of ["", "Host-Agent", "host-agent ", "*", "admin"].entries()) {
            await insertKey(db, `gk_host_scope_${index}`, { ...HOST, scope });

            const response = await fetchApp(chatRequest(`gk_host_scope_${index}`, BODY), env);

            expect(response.status, JSON.stringify(scope)).toBe(403);
        }

        expect(holds(db)).toEqual([]);
    });

    it("is refused when the content type is not application/json", async () => {
        const { db, env } = freshEnv();

        await insertKey(db, "gk_host_ct", HOST);

        for (const contentType of ["text/plain", "application/x-www-form-urlencoded", "application/jsonp", "multipart/form-data"]) {
            const response = await fetchApp(chatRequest("gk_host_ct", BODY, { headers: { "Content-Type": contentType } }), env);

            expect(response.status, contentType).toBe(403);
        }

        const withCharset = await fetchApp(chatRequest("gk_host_ct", BODY, { headers: { "Content-Type": "application/json; charset=utf-8" } }), env);

        expect(withCharset.status).toBe(200);
    });

    it("is refused on a path that differs by a trailing slash or by case, and on another method", async () => {
        const { db, env } = freshEnv();

        await insertKey(db, PATH_TOKEN, HOST);
        providerCalls.count = 0;

        for (const path of ["/v1/chat/completions/", "/v1/Chat/completions", "/V1/chat/completions", "/v1/chat/completions//"]) {
            const response = await fetchApp(chatRequest(PATH_TOKEN, BODY, { path }), env);

            // Hono's routing is exact (no trailing slash, case-sensitive), so these never reach the handler: a 404, not the token's 403.
            expect(response.status, path).toBe(404);
        }

        const get = await fetchApp(new Request("http://localhost/v1/chat/completions", { headers: { Authorization: `Bearer ${PATH_TOKEN}` } }), env);

        expect(get.status).toBe(403);
        expect(holds(db)).toEqual([]);
        expect(providerCalls.count).toBe(0);
    });

    it("is refused when its row has no budget: a scope with nothing to meter against opens nothing", async () => {
        const { db, env } = freshEnv();

        await insertKey(db, "gk_host_nobudget", { ...HOST, budget: null });

        expect(await statusOf(() => fetchApp(chatRequest("gk_host_nobudget", BODY), env))).toBe(403);

        await insertKey(db, "gk_host_zero", { ...HOST, budget: 0 });

        expect(await statusOf(() => fetchApp(chatRequest("gk_host_zero", BODY), env))).toBe(403);
    });
});

describe("an unscoped key", () => {
    it("behaves as before: no scope check, no metering, no hold", async () => {
        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_plain", {});

        reserved.amounts.length = 0;

        const response = await fetchApp(chatRequest("gk_plain", BODY), env);

        expect(response.status).toBe(200);
        expect(reserved.amounts).toEqual([]);
        expect(settledSpent(db, keyHash)).toBe(0);
        expect(holds(db)).toEqual([]);
    });

    it("with a budget is reserved and settled on /v1/responses too: the check holds on the dispatched request", async () => {
        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_plain_budget", { budget: 1_000_000 });

        reserved.amounts.length = 0;

        const response = await fetchApp(chatRequest("gk_plain_budget", { input: "ping", model: "mock/echo" }, { path: "/v1/responses" }), env);
        const body = (await response.json()) as { usage: { input_tokens: number; output_tokens: number } };

        expect(response.status).toBe(200);
        expect(reserved.amounts).toHaveLength(1);
        expect(settledSpent(db, keyHash)).toBe(
            body.usage.input_tokens * MOCK_PRICING.inputPerMillion + body.usage.output_tokens * MOCK_PRICING.outputPerMillion,
        );
        expect(holds(db)).toEqual([]);
    });

    it("with a budget too small for the call is refused with a 402 on /v1/responses before a provider is called", async () => {
        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_plain_small", { budget: 100 });

        providerCalls.count = 0;

        const response = await fetchApp(chatRequest("gk_plain_small", { input: "ping", model: "mock/echo" }, { path: "/v1/responses" }), env);

        expect(response.status).toBe(402);
        expect(providerCalls.count).toBe(0);
        expect(settledSpent(db, keyHash)).toBe(0);
        expect(holds(db)).toEqual([]);
    });
});

describe("a budgeted key on a route that does not meter", () => {
    it.each([
        ["/v1/embeddings", "POST"],
        ["/v1/videos", "POST"],
        ["/v1/music", "POST"],
        ["/v1/realtime", "GET"],
        ["/v1/rate-limits", "GET"],
    ])("is refused with a 403 on %s, so it cannot spend there unmetered", async (path, method) => {
        const { db, env } = freshEnv();

        await insertKey(db, BUDGET_ROUTE_TOKEN, { budget: 1_000_000 });
        providerCalls.count = 0;

        const request = new Request(`http://localhost${path}`, {
            ...(method === "POST" && { body: JSON.stringify({ input: "x", model: "x", prompt: "x" }) }),
            headers: { Authorization: `Bearer ${BUDGET_ROUTE_TOKEN}`, "Content-Type": "application/json" },
            method,
        });

        expect(await statusOf(() => fetchApp(request, env))).toBe(403);
        expect(providerCalls.count).toBe(0);
    });

    it.each([0, -5, 1.5])("a budget of %s is refused everywhere: it would otherwise read as no budget and run unmetered", async (budget) => {
        const { db, env } = freshEnv();

        await insertKey(db, "gk_plain_bad_budget", { budget });
        providerCalls.count = 0;

        expect(await statusOf(() => fetchApp(chatRequest("gk_plain_bad_budget", BODY), env))).toBe(403);
        expect(providerCalls.count).toBe(0);
        expect(holds(db)).toEqual([]);
    });
});

describe("metering a token's calls", () => {
    it("refuses with a 402 once the budget cannot cover the next call, and calls no provider", async () => {
        const { db, env } = freshEnv();
        const one = await reservedAmountOfOneCall();
        const keyHash = await insertKey(db, "gk_host_402", { ...HOST, budget: one - 1 });

        providerCalls.count = 0;

        const response = await fetchApp(chatRequest("gk_host_402", BODY), env);

        expect(response.status).toBe(402);
        expect(providerCalls.count).toBe(0);
        expect(settledSpent(db, keyHash)).toBe(0);
        expect(holds(db)).toEqual([]);

        // The same call fits a budget of exactly its reserve.
        await insertKey(db, "gk_host_fits", { ...HOST, budget: one });

        expect(await statusOf(() => fetchApp(chatRequest("gk_host_fits", BODY), env))).toBe(200);
    });

    it("with the budget nearly spent, parallel calls never take it past the budget by more than a call's settle difference", async () => {
        const { db, env } = freshEnv();
        const one = await reservedAmountOfOneCall();
        const budget = one * 3 + 50;
        const keyHash = await insertKey(db, "gk_host_parallel", { ...HOST, budget });

        // The mock answers after 100 ms, so every hold is open while the others reserve.
        const slow = { messages: [{ content: "ping [[delay:100]]", role: "user" }], model: "mock/echo" };
        const responses = await Promise.all(Array.from({ length: 10 }, async () => fetchApp(chatRequest("gk_host_parallel", slow), env)));
        const statuses = responses.map((response) => response.status);

        // Three holds fit the budget at once, a fourth does not.
        expect(statuses.filter((status) => status === 200).length).toBeGreaterThanOrEqual(3);
        expect(statuses.filter((status) => status === 402).length).toBeGreaterThan(0);
        expect(statuses.every((status) => status === 200 || status === 402)).toBe(true);
        expect(settledSpent(db, keyHash)).toBeLessThanOrEqual(budget);
        expect(holds(db)).toEqual([]);
    });

    it("refuses a revoked token on the next call, and an expired one, with no cache between", async () => {
        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_host_revoked", HOST);

        expect(await statusOf(() => fetchApp(chatRequest("gk_host_revoked", BODY), env))).toBe(200);

        db.prepare("UPDATE api_key_cache SET is_active = 0 WHERE key_hash = ?").run(keyHash);
        expect(await statusOf(() => fetchApp(chatRequest("gk_host_revoked", BODY), env))).toBe(401);

        // Expired a minute ago, in the format the issuer stores; an ISO string would outsort every same-day value.
        await insertKey(db, "gk_host_expired", { ...HOST, expiresAtMs: Date.now() - 60_000 });
        expect(await statusOf(() => fetchApp(chatRequest("gk_host_expired", BODY), env))).toBe(401);
        expect(holds(db)).toEqual([]);
    });

    it("settles a streamed reply to its usage", async () => {
        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_host_stream", HOST);

        const streamed = await fetchApp(chatRequest("gk_host_stream", { ...BODY, stream: true, stream_options: { include_usage: true } }), env);
        const text = await streamed.text();
        const usageFrame = text.split("\n\n").find((frame) => frame.includes('"usage"') && !frame.includes('"usage":null')) ?? "";
        const usage = JSON.parse(usageFrame.slice(usageFrame.indexOf("data: ") + "data: ".length)).usage as {
            completion_tokens: number;
            prompt_tokens: number;
        };

        expect(settledSpent(db, keyHash)).toBe(usage.prompt_tokens * MOCK_PRICING.inputPerMillion + usage.completion_tokens * MOCK_PRICING.outputPerMillion);
        expect(holds(db)).toEqual([]);
    });
});

describe("a model with no price", () => {
    it("is refused for a budgeted token before a provider is called", async () => {
        const { db, env } = freshEnv();
        const keyHash = await insertKey(db, "gk_host_noprice", HOST);

        providerCalls.count = 0;

        // Not the mock: priced from models.dev through PRICING_KV, which is empty here and whose fetch the helper stubs out.
        const response = await fetchApp(chatRequest("gk_host_noprice", { messages: [{ content: "ping", role: "user" }], model: "gpt-4o-mini" }), {
            ...(env as object),
            MOCK_LLM: undefined,
        } as never);

        expect(response.status).toBe(503);
        expect(((await response.json()) as { error: { code: string } }).error.code).toBe("pricing_unavailable");
        expect(providerCalls.count).toBe(0);
        expect(settledSpent(db, keyHash)).toBe(0);
        expect(holds(db)).toEqual([]);
    });

    it("is not cached by the idempotency middleware: the retry with the same key is answered afresh", async () => {
        const { db, env } = freshEnv();

        await insertKey(db, "gk_host_noprice_retry", HOST);

        const unpriced = { ...(env as object), MOCK_LLM: undefined } as never;
        const withKey = { "Idempotency-Key": "retry-after-price-miss" };
        const first = await fetchApp(
            chatRequest("gk_host_noprice_retry", { messages: [{ content: "ping", role: "user" }], model: "gpt-4o-mini" }, { headers: withKey }),
            unpriced,
        );

        expect(first.status).toBe(503);
        expect(await statusOf(() => fetchApp(chatRequest("gk_host_noprice_retry", BODY, { headers: withKey }), env))).toBe(200);
    });
});

describe("a budget refusal", () => {
    it("is not cached by the idempotency middleware: a 402 with holds still open is not replayed once the budget is free", async () => {
        const { db, env } = freshEnv();
        const one = await reservedAmountOfOneCall();
        const keyHash = await insertKey(db, "gk_host_402_retry", { ...HOST, budget: one - 1 });
        const withKey = { "Idempotency-Key": "retry-after-402" };

        expect(await statusOf(() => fetchApp(chatRequest("gk_host_402_retry", BODY, { headers: withKey }), env))).toBe(402);

        db.prepare("UPDATE api_key_cache SET budget = ? WHERE key_hash = ?").run(one * 2, keyHash);

        const retry = await fetchApp(chatRequest("gk_host_402_retry", BODY, { headers: withKey }), env);

        expect(retry.status).toBe(200);
        expect(retry.headers.get("X-Idempotency-Replayed")).toBeNull();
    });
});
