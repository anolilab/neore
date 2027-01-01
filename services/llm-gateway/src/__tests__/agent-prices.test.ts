/** `GET /v1/agent-prices`: the makers' own prices, through the real app, from a price document in KV. */
import { describe, expect, it, vi } from "vitest";

import { createMockEnv } from "./helpers/mock-env.js";
import { MockKVNamespace } from "./helpers/mock-kv.js";
import { useTrackedAppFetch } from "./helpers/tracked-app-fetch.js";

const DOCUMENT = {
    anthropic: {
        models: {
            "claude-long": {
                cost: {
                    cache_read: 0.1,
                    cache_write: 1.25,
                    input: 1,
                    output: 5,
                    tiers: [{ cache_read: 0.2, cache_write: 2.5, input: 2, output: 7.5, tier: { size: 200_000, type: "context" } }],
                },
            },
        },
    },
    openai: {
        models: {
            "gpt-fast": {
                cost: { cache_read: 0.1, input: 2, output: 10 },
                experimental: { modes: { fast: { cost: { cache_read: 0.2, input: 4, output: 20 } }, pro: {} } },
            },
            "gpt-unpriced": {},
            "gpt-zero": { cost: { input: 0, output: 0 } },
        },
    },
    reseller: { models: { "gpt-fast": { cost: { input: 1, output: 1 } } } },
};

const fetchApp = useTrackedAppFetch();

const prices = async (kv: MockKVNamespace): Promise<Response> =>
    await fetchApp(new Request("https://gateway.example/v1/agent-prices?provider=reseller"), { ...createMockEnv(), PRICING_KV: kv });

describe("GET /v1/agent-prices", () => {
    it("lists every priced model of the makers, with its cache, long-prompt and speed prices, to anyone", async () => {
        const kv = new MockKVNamespace();

        await kv.put("models_dev_full", JSON.stringify(DOCUMENT));

        const response = await prices(kv);

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toContain("public");
        await expect(response.json()).resolves.toEqual({
            data: [
                {
                    cache_write_1h_per_million: 2,
                    cache_write_per_million: 1.25,
                    cached_input_per_million: 0.1,
                    context_tiers: [
                        {
                            above_prompt_tokens: 200_000,
                            cache_write_1h_per_million: 4,
                            cache_write_per_million: 2.5,
                            cached_input_per_million: 0.2,
                            input_per_million: 2,
                            output_per_million: 7.5,
                        },
                    ],
                    id: "claude-long",
                    input_per_million: 1,
                    output_per_million: 5,
                    provider: "anthropic",
                },
                {
                    cached_input_per_million: 0.1,
                    id: "gpt-fast",
                    input_per_million: 2,
                    output_per_million: 10,
                    provider: "openai",
                    speeds: { fast: { cached_input_per_million: 0.2, input_per_million: 4, output_per_million: 20 } },
                },
            ],
            object: "list",
        });
    });

    it("keeps the list, so the whole price document is read once", async () => {
        const kv = new MockKVNamespace();

        await kv.put("models_dev_full", JSON.stringify(DOCUMENT));
        await prices(kv);

        const read = vi.spyOn(kv, "get");
        const again = await prices(kv);

        expect(again.status).toBe(200);
        expect(read.mock.calls.map(([key]) => key)).not.toContain("models_dev_full");
    });

    it("says so when no price can be read, and keeps nothing", async () => {
        const kv = new MockKVNamespace();
        const response = await prices(kv);

        expect(response.status).toBe(503);
        await expect(kv.get("agent_prices_v1")).resolves.toBeNull();
    });
});
