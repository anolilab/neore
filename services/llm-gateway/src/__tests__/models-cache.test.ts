/**
 * `/v1/models` is sent `public` (shared caches may keep it), which is only
 * safe while its body cannot depend on who asks. These drive the real app, so
 * any middleware that starts personalising the catalog — auth tier, org,
 * BYOK, locale — breaks them.
 */
import { describe, expect, it } from "vitest";

import { app } from "../index.js";
import { createMockCtx as createMockContext, createMockEnv, makeVirtualKeyRow, MockKVNamespace } from "./helpers/mock-env.js";

const APP_ORIGIN = "https://app.example";

const fetchModels = async (headers: Record<string, string>) => {
    const env = {
        ...createMockEnv({ apiKeyCacheRows: [await makeVirtualKeyRow("vk_enterprise", { org_id: "org-1", tier: "enterprise", uses_own_keys: 1 })] }),
        ALLOWED_ORIGINS: APP_ORIGIN,
        // Prices every model as the mock, so the catalog is built offline (no models.dev fetch).
        MOCK_LLM: "1",
    };
    const context = createMockContext();
    const response = await app.fetch(new Request("https://gateway.example/v1/models", { headers }), env, context as unknown as ExecutionContext);

    await context.flush();

    return response;
};

describe("/v1/models capabilities", () => {
    it("names the models that hear a recording, and leaves the flag off every other", async () => {
        const response = await fetchModels({});
        const { data } = await response.json<{ data: { id: string; supportsAudioInput?: boolean }[] }>();

        expect(data.find((model) => model.id === "google/gemini-3-flash-preview")?.supportsAudioInput).toBe(true);
        expect(data.filter((model) => model.id.startsWith("anthropic/")).every((model) => !("supportsAudioInput" in model))).toBe(true);
    });
});

describe("/v1/models prices", () => {
    const MODEL = "meta-llama/llama-3.1-8b-instruct";

    const pricingOf = async (price: unknown): Promise<unknown> => {
        const pricingKv = new MockKVNamespace();

        // Every other model is looked up in this empty price document, so nothing reaches the network.
        await pricingKv.put("models_dev_full", "{}");
        await pricingKv.put(`pricing:v4:openrouter:${MODEL}`, JSON.stringify(price));

        const context = createMockContext();
        const request = new Request("https://gateway.example/v1/models?mode=text");
        const response = await app.fetch(request, createMockEnv({ pricingKv }), context as unknown as ExecutionContext);
        const { data } = await response.json<{ data: { id: string; pricing?: unknown }[] }>();

        await context.flush();

        return data.find((model) => model.id === MODEL)?.pricing;
    };

    it("lists both cache prices, one of 0 included, since that is what the gateway charges", async () => {
        expect(await pricingOf({ cachedInputPerMillion: 0, cacheWritePerMillion: 1.5, inputPerMillion: 1.25, outputPerMillion: 10 })).toEqual({
            cache_write_per_million: 1.5,
            cached_input_per_million: 0,
            input_per_million: 1.25,
            output_per_million: 10,
        });
    });

    it("leaves out a cache price it does not know", async () => {
        expect(await pricingOf({ inputPerMillion: 1.25, outputPerMillion: 10 })).toEqual({ input_per_million: 1.25, output_per_million: 10 });
    });
});

describe("/v1/models shared caching", () => {
    it("answers every caller with the same body", async () => {
        const anonymous = await fetchModels({});
        const callers: Record<string, string>[] = [
            { Authorization: "Bearer vk_enterprise" },
            { "Accept-Language": "de-DE", Cookie: "neore.session_token=abc" },
            { Origin: APP_ORIGIN, "X-Provider-Key": "sk-byok" },
        ];
        const bodies = await Promise.all(
            callers.map(async (headers) => {
                const response = await fetchModels(headers);

                return response.text();
            }),
        );

        const reference = await anonymous.text();

        expect(anonymous.status).toBe(200);

        for (const body of bodies) {
            expect(body).toBe(reference);
        }
    });

    it("is publicly cacheable and always varies on Origin, whose CORS headers do differ", async () => {
        const withOrigin = await fetchModels({ Origin: APP_ORIGIN });
        const withoutOrigin = await fetchModels({});

        expect(withOrigin.headers.get("Cache-Control")).toBe("public, max-age=300, stale-while-revalidate=3600");
        expect(withOrigin.headers.get("Access-Control-Allow-Origin")).toBe(APP_ORIGIN);
        expect(withOrigin.headers.get("Vary")).toBe("Origin");
        // The copy a no-Origin request would put in a shared cache must not be
        // served to the app, which needs Access-Control-Allow-Origin.
        expect(withoutOrigin.headers.get("Access-Control-Allow-Origin")).toBeNull();
        expect(withoutOrigin.headers.get("Vary")).toBe("Origin");
    });
});
