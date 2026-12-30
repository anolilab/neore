/// <reference types="node" />

/**
 * A call through OpenRouter costs what OpenRouter charged, on every route that prices a model call. The real provider reads
 * an OpenRouter reply from a stubbed `fetch`, so these fail if the SDK stops handing on OpenRouter's usage object.
 */
import { describe, expect, it, vi } from "vitest";

import { bindingEnv } from "./helpers/internal.js";
import { createMockEnv, makeVirtualKeyRow, MockKVNamespace } from "./helpers/mock-env.js";
import { chatRequest, holds, insertKey, keyRow, scopedEnv, statusOf } from "./helpers/scoped-token.js";
import { useTrackedAppFetch } from "./helpers/tracked-app-fetch.js";

const MODEL = "meta-llama/llama-3.1-8b-instruct";
const TOKEN = "gk_openrouter_cost";
const MESSAGES = [{ content: "ping", role: "user" }];
/** The list price: 1,000 prompt and 500 output tokens are 1,250 + 5,000 = 6,250 microdollars. */
const LIST_COST = 6250;

const usageOf = (charged: Record<string, unknown>) => {
    return {
        completion_tokens: 500,
        completion_tokens_details: { reasoning_tokens: 0 },
        prompt_tokens: 1000,
        prompt_tokens_details: { audio_tokens: 0, cached_tokens: 0 },
        total_tokens: 1500,
        ...charged,
    };
};

const base = { created: 1_798_000_000, id: "gen-1", model: MODEL, provider: "DeepInfra" };

/** The bytes OpenRouter streams: comment lines while it waits, the deltas, the stop, then the usage in a chunk of its own. */
const streamBody = (usage: unknown): string => {
    const chunk = (fields: object) => `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...fields })}\n\n`;
    const delta = (content: string, reason: string | null = null) => {
        return { choices: [{ delta: { content, role: "assistant" }, finish_reason: reason, index: 0, native_finish_reason: reason }] };
    };

    return [
        ": OPENROUTER PROCESSING\n\n",
        chunk(delta("Hel")),
        chunk(delta("lo")),
        chunk(delta("", "stop")),
        chunk({ choices: [{ delta: { content: "", role: "assistant" }, finish_reason: null, index: 0 }], usage }),
        "data: [DONE]\n\n",
    ].join("");
};

const jsonBody = (usage: unknown): string =>
    JSON.stringify({
        ...base,
        choices: [{ finish_reason: "stop", index: 0, message: { content: "Hello", role: "assistant" } }],
        object: "chat.completion",
        usage,
    });

/** Answers OpenRouter's calls with `usage` and collects the usage reports the gateway sends to the backend. */
const stubOpenRouter = (usage: unknown): { costMicrodollars: number }[] => {
    const reports: { costMicrodollars: number }[] = [];

    vi.stubGlobal(
        "fetch",
        vi.fn(async (input: Request | string | URL, init?: RequestInit) => {
            const url = input instanceof Request ? input.url : String(input);

            if (url === "https://openrouter.ai/api/v1/chat/completions") {
                const isStream = (JSON.parse(init?.body as string) as { stream?: boolean }).stream === true;

                return new Response(isStream ? streamBody(usage) : jsonBody(usage), {
                    headers: { "Content-Type": isStream ? "text/event-stream" : "application/json" },
                });
            }

            if (url.endsWith("/gateway/usage-report")) {
                reports.push(JSON.parse(init?.body as string) as { costMicrodollars: number });
            }

            return new Response(null, { status: 204 });
        }),
    );

    return reports;
};

const pricedKv = async (): Promise<MockKVNamespace> => {
    const kv = new MockKVNamespace();

    await kv.put(`pricing:v4:openrouter:${MODEL}`, JSON.stringify({ inputPerMillion: 1.25, outputPerMillion: 10 }));

    return kv;
};

/** A price store that is down. */
const BROKEN_KV = {
    get: async () => {
        throw new Error("KV is down");
    },
};

const openRouterCalls = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input).startsWith("https://openrouter.ai/"));

const post = (path: string, body: object): Request =>
    new Request(`http://localhost${path}`, {
        body: JSON.stringify(body),
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        method: "POST",
    });

const internal = { modelApiId: MODEL, modelId: MODEL, provider: "openrouter", requestId: "req-1", userId: "user-1" };
const proxy = (action: "generate" | "stream") =>
    post("/internal/model/proxy", { ...internal, action, callOptions: { prompt: [{ content: [{ text: "ping", type: "text" }], role: "user" }] } });

/** `field` of the last SSE event of `text` that has it. */
const lastStreamed = (text: string, field: "cost" | "usage"): unknown => {
    const events = text
        .split("\n\n")
        .filter((frame) => frame.startsWith("data: {"))
        .map((frame) => JSON.parse(frame.slice(6)) as { cost?: unknown; usage?: unknown });

    return events.findLast((event) => event[field] !== undefined)?.[field];
};

/** Every route that prices a call: how to call it, and the cost its reply shows (`undefined` where it shows none). */
const ROUTES: { cost?: (response: Response, text: string) => unknown; name: string; request: () => Request }[] = [
    {
        cost: (response) => {
            return {
                microdollars: Number(response.headers.get("x-gateway-cost-microdollars")),
                pricingAvailable: response.headers.get("x-gateway-pricing-available") === "true",
            };
        },
        name: "model proxy, generate",
        request: () => proxy("generate"),
    },
    { cost: (_response, text) => lastStreamed(text, "cost"), name: "model proxy, stream", request: () => proxy("stream") },
    {
        cost: (_response, text) => lastStreamed(text, "cost"),
        name: "internal stream",
        request: () => post("/internal/stream", { ...internal, messages: MESSAGES }),
    },
    {
        cost: (_response, text) => (JSON.parse(text) as { cost: unknown }).cost,
        name: "internal generate",
        request: () => post("/internal/generate", { ...internal, messages: MESSAGES }),
    },
    { name: "chat completions", request: () => post("/v1/chat/completions", { messages: MESSAGES, model: MODEL }) },
    { name: "chat completions, stream", request: () => post("/v1/chat/completions", { messages: MESSAGES, model: MODEL, stream: true }) },
];

const CHARGES: [name: string, charged: Record<string, unknown>, expected: number][] = [
    ["a host dearer than the list", { cost: 0.0125, cost_details: { upstream_inference_cost: 0.0125 }, is_byok: false }, 12_500],
    ["a host cheaper than the list", { cost: 0.003125, cost_details: { upstream_inference_cost: 0.003125 }, is_byok: false }, 3125],
    ["a provider key stored at OpenRouter", { cost: 0.0003, cost_details: { upstream_inference_cost: 0.006 }, is_byok: true }, 6300],
    ["no cost in the reply", {}, LIST_COST],
];

const fetchApp = useTrackedAppFetch();

describe.each(ROUTES)("$name through OpenRouter", ({ cost, request }) => {
    it.each(CHARGES)("costs what was charged: %s", async (_name, charged, expected) => {
        const reports = stubOpenRouter(usageOf(charged));
        const env = createMockEnv({ apiKeyCacheRows: [await makeVirtualKeyRow(TOKEN)], pricingKv: await pricedKv() });
        const response = await fetchApp(request(), bindingEnv(env));
        const text = await response.text();

        expect(response.status).toBe(200);
        await vi.waitFor(() => {
            expect(reports.map((report) => report.costMicrodollars)).toEqual([expected]);
        });

        if (cost) {
            expect(cost(response, text)).toEqual({ microdollars: expected, pricingAvailable: true });
        }
    });
});

describe.each(ROUTES)("$name when the price store is down", ({ cost, request }) => {
    it.each([
        ["with the cost OpenRouter reported", { cost: 0.0125, is_byok: false }, { microdollars: 12_500, pricingAvailable: true }],
        ["with no known cost when it reported none", {}, { microdollars: 0, pricingAvailable: false }],
    ])("still sends the reply and records it, %s", async (_name, charged, expected) => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const reports = stubOpenRouter(usageOf(charged));
        const env = { ...createMockEnv({ apiKeyCacheRows: [await makeVirtualKeyRow(TOKEN)] }), PRICING_KV: BROKEN_KV };
        const response = await fetchApp(request(), bindingEnv(env));
        const text = await response.text();

        expect(response.status).toBe(200);
        expect(text).not.toContain('"error"');
        await vi.waitFor(() => {
            expect(reports).toEqual([expect.objectContaining({ completionTokens: 500, costMicrodollars: expected.microdollars, promptTokens: 1000 })]);
        });
        expect(openRouterCalls()).toHaveLength(1);

        if (cost) {
            expect(cost(response, text)).toEqual(expected);
        }

        log.mockRestore();
    });
});

describe("a budgeted key through OpenRouter", () => {
    /** The gateway on a real database, with the real provider and the list price above. */
    const budgetedEnv = async (budget: number) => {
        const { db, env } = scopedEnv();
        const keyHash = await insertKey(db, TOKEN, { budget, scope: "host-agent", sessionId: "session-1" });

        return { db, env: { ...(env as object), MOCK_LLM: undefined, PRICING_KV: await pricedKv() }, keyHash };
    };

    it.each([true, false].flatMap((isStream) => CHARGES.map(([name, charged, expected]) => [name, isStream, charged, expected] as const)))(
        "is charged once, what was charged: %s (stream: %s)",
        async (_name, isStream, charged, expected) => {
            const reports = stubOpenRouter(usageOf(charged));
            const { db, env, keyHash } = await budgetedEnv(1_000_000);
            const response = await fetchApp(chatRequest(TOKEN, { messages: MESSAGES, model: MODEL, stream: isStream }), env);

            await response.text();
            await vi.waitFor(() => {
                expect(reports.map((report) => report.costMicrodollars)).toEqual([expected]);
            });
            expect(keyRow(db, keyHash).spent).toBe(expected);
            expect(holds(db)).toEqual([]);
        },
    );

    it("passes its budget by no more than what the host charged above the reserve, and is refused after that", async () => {
        // The reserve is 16,384 output tokens at the list's 10 dollars per million, plus a few input tokens.
        const budget = 164_000;

        stubOpenRouter(usageOf({ cost: 0.2, is_byok: false }));

        const { db, env, keyHash } = await budgetedEnv(budget);
        const body = { messages: MESSAGES, model: MODEL };

        expect(await statusOf(() => fetchApp(chatRequest(TOKEN, body), env))).toBe(200);
        expect(keyRow(db, keyHash).spent).toBe(200_000);
        expect(await statusOf(() => fetchApp(chatRequest(TOKEN, body), env))).toBe(402);
        expect(keyRow(db, keyHash).spent).toBe(200_000);
    });

    it.each([
        ["with no list price", new MockKVNamespace()],
        ["whose list price cannot be read", BROKEN_KV],
    ])("cannot call a model %s: there is nothing to reserve", async (_name, pricingKv) => {
        stubOpenRouter(usageOf({ cost: 0.0125, is_byok: false }));

        const { env } = await budgetedEnv(1_000_000);
        const response = await fetchApp(chatRequest(TOKEN, { messages: MESSAGES, model: MODEL }), { ...env, PRICING_KV: pricingKv });

        expect(response.status).toBe(503);
        expect(openRouterCalls()).toEqual([]);
    });
});

describe("the usage a chat reply names", () => {
    const CACHED_USAGE = {
        completion_tokens_details: { reasoning_tokens: 100 },
        prompt_tokens_details: { audio_tokens: 0, cache_write_tokens: 200, cached_tokens: 600 },
    };
    /** 200 x 1.25 + 600 x 0.125 + 200 x 1.5 + 500 x 10 = 5,625 microdollars. */
    const CACHE_PRICES = { cachedInputPerMillion: 0.125, cacheWritePerMillion: 1.5, inputPerMillion: 1.25, outputPerMillion: 10 };
    const COUNTS = {
        completion_tokens: 500,
        completion_tokens_details: { reasoning_tokens: 100 },
        prompt_tokens: 1000,
        prompt_tokens_details: { cache_write_tokens: 200, cached_tokens: 600 },
        total_tokens: 1500,
    };

    const envWith = async (pricing: unknown) => {
        const pricingKv = new MockKVNamespace();

        // An empty price document keeps a model with no price of its own from being looked up on the network.
        await pricingKv.put("models_dev_full", "{}");

        if (pricing !== undefined) {
            await pricingKv.put(`pricing:v4:openrouter:${MODEL}`, JSON.stringify(pricing));
        }

        return createMockEnv({ apiKeyCacheRows: [await makeVirtualKeyRow(TOKEN)], pricingKv });
    };

    const chat = (isStream: boolean) =>
        post("/v1/chat/completions", { messages: MESSAGES, model: MODEL, stream: isStream, ...(isStream && { stream_options: { include_usage: true } }) });

    const usageFrom = async (isStream: boolean, env: unknown): Promise<unknown> => {
        const response = await fetchApp(chat(isStream), env);
        const text = await response.text();

        return isStream ? lastStreamed(text, "usage") : (JSON.parse(text) as { usage: unknown }).usage;
    };

    describe.each([
        ["whole", false],
        ["streamed", true],
    ])("%s", (_name, isStream) => {
        it("says which tokens came from the cache and what OpenRouter charged", async () => {
            stubOpenRouter(usageOf({ ...CACHED_USAGE, cost: 0.0125, is_byok: false }));

            expect(await usageFrom(isStream, await envWith(CACHE_PRICES))).toEqual({ ...COUNTS, cost: 0.0125 });
        });

        it("names the list price, cache prices included, when the provider named no cost", async () => {
            stubOpenRouter(usageOf(CACHED_USAGE));

            expect(await usageFrom(isStream, await envWith(CACHE_PRICES))).toEqual({ ...COUNTS, cost: 0.005625 });
        });

        it("names no cost for a model that has no price", async () => {
            stubOpenRouter(usageOf(CACHED_USAGE));

            expect(await usageFrom(isStream, await envWith(undefined))).toEqual(COUNTS);
        });

        it("still sends the usage, and calls the model once, when the price cannot be read", async () => {
            stubOpenRouter(usageOf(CACHED_USAGE));
            const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

            expect(await usageFrom(isStream, { ...(await envWith(undefined)), PRICING_KV: BROKEN_KV })).toEqual(COUNTS);
            expect(openRouterCalls()).toHaveLength(1);
            error.mockRestore();
        });

        it("reaches a Responses client too", async () => {
            stubOpenRouter(usageOf({ ...CACHED_USAGE, cost: 0.0125, is_byok: false }));

            const response = await fetchApp(post("/v1/responses", { input: "ping", model: MODEL, stream: isStream }), await envWith(CACHE_PRICES));
            const text = await response.text();
            const completed = text.split("\n\n").find((frame) => frame.startsWith("event: response.completed")) ?? "";
            const reply = (isStream ? JSON.parse(completed.slice(completed.indexOf("data: ") + 6)).response : JSON.parse(text)) as { usage: unknown };

            expect(reply.usage).toEqual({
                cost: 0.0125,
                input_tokens: 1000,
                input_tokens_details: { cache_write_tokens: 200, cached_tokens: 600 },
                output_tokens: 500,
                output_tokens_details: { reasoning_tokens: 100 },
                total_tokens: 1500,
            });
        });
    });

    it("names what a budgeted key was charged", async () => {
        stubOpenRouter(usageOf({ ...CACHED_USAGE, cost: 0.0125, is_byok: false }));

        const { db, env } = scopedEnv();
        const keyHash = await insertKey(db, TOKEN, { budget: 1_000_000, scope: "host-agent", sessionId: "session-1" });

        expect(await usageFrom(true, { ...(env as object), MOCK_LLM: undefined, PRICING_KV: await pricedKv() })).toEqual({ ...COUNTS, cost: 0.0125 });
        expect(keyRow(db, keyHash).spent).toBe(12_500);
    });

    it("names a cost of 0 on a replay, which makes no call and is not charged", async () => {
        const reports = stubOpenRouter(usageOf({ ...CACHED_USAGE, cost: 0.0125, is_byok: false }));
        const env = await envWith(CACHE_PRICES);
        const send = async (path: string, body: object) => {
            const request = post(path, body);

            request.headers.set("Idempotency-Key", "retry-1");

            const response = await fetchApp(request, env);

            return { isReplayed: response.headers.has("X-Idempotency-Replayed"), reply: (await response.json()) as { usage: object } };
        };

        const first = await send("/v1/chat/completions", { messages: MESSAGES, model: MODEL });
        const replay = await send("/v1/chat/completions", { messages: MESSAGES, model: MODEL });

        expect(first.reply.usage).toEqual({ ...COUNTS, cost: 0.0125 });
        expect(replay.isReplayed).toBe(true);
        expect(replay.reply).toEqual({ ...first.reply, usage: { ...COUNTS, cost: 0 } });

        await send("/v1/responses", { input: "ping", model: MODEL });

        const responsesReplay = await send("/v1/responses", { input: "ping", model: MODEL });

        expect(responsesReplay.reply.usage).toMatchObject({ cost: 0, input_tokens_details: { cached_tokens: 600 } });
        await vi.waitFor(() => {
            expect(reports).toHaveLength(2);
        });
    });
});
