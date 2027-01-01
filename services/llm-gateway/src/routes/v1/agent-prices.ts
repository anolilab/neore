/**
 * GET /v1/agent-prices — what the models of coding agents cost, from models.dev.
 *
 * A coding agent on a person's computer runs on its own account and on models the catalogue (`/v1/models`) does not offer.
 * The desktop app reads this list to say about what such use costs. Nothing is charged by it.
 *
 * Public and the same for every caller: no auth, key, organization or locale is read, and no query parameter.
 */
import { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import type { HonoEnv } from "../../env.js";
import type { ModelsDevelopmentData } from "../../providers/pricing.js";
import { PricingService, toPricing } from "../../providers/pricing.js";

/** The makers whose own price list is given: a coding agent asks them itself, so no reseller's price is right for it. */
const MAKERS = ["anthropic", "openai", "google", "xai"] as const;

/** Anthropic keeps a prompt for five minutes, or for an hour at twice the input price. models.dev lists only the first. */
const HOUR_WRITE_FACTOR = 2;

const CACHE_KEY = "agent_prices_v1";
const CACHE_TTL_SECONDS = 6 * 3600;

const ratesSchema = z.object({
    /** Kept for an hour, where the maker offers it. */
    cache_write_1h_per_million: z.number().optional(),
    /** Absent: a token written to the cache costs the input price. */
    cache_write_per_million: z.number().optional(),
    /** Absent: a token read from the cache costs the input price. */
    cached_input_per_million: z.number().optional(),
    input_per_million: z.number(),
    output_per_million: z.number(),
});

const responseSchema = z.object({
    data: z.array(
        ratesSchema.extend({
            /** A prompt longer than `above_prompt_tokens` pays these for the whole call. Smallest first. */
            context_tiers: z.array(ratesSchema.extend({ above_prompt_tokens: z.number() })).optional(),
            id: z.string(),
            provider: z.enum(MAKERS),
            /** The price at another speed, by the maker's name for it. */
            speeds: z.record(z.string(), ratesSchema).optional(),
        }),
    ),
    object: z.literal("list"),
});

type AgentPrices = z.infer<typeof responseSchema>;
type Rates = z.infer<typeof ratesSchema>;

const ratesOf = (
    provider: string,
    price: { cachedInputPerMillion?: number; cacheWritePerMillion?: number; inputPerMillion: number; outputPerMillion: number },
): Rates => {
    return {
        ...(price.cachedInputPerMillion !== undefined && { cached_input_per_million: price.cachedInputPerMillion }),
        ...(price.cacheWritePerMillion !== undefined && { cache_write_per_million: price.cacheWritePerMillion }),
        ...(provider === "anthropic" && { cache_write_1h_per_million: price.inputPerMillion * HOUR_WRITE_FACTOR }),
        input_per_million: price.inputPerMillion,
        output_per_million: price.outputPerMillion,
    };
};

/** Every priced model of the makers' own lists. A model without a price is left out: it is unknown, not free. */
export const agentPricesOf = (document: ModelsDevelopmentData): AgentPrices["data"] =>
    MAKERS.flatMap((provider) =>
        Object.entries(document[provider]?.models ?? {}).flatMap(([id, model]) => {
            const price = toPricing(model);

            if (!price) {
                return [];
            }

            const speeds = Object.entries(model.experimental?.modes ?? {}).flatMap(([name, { cost }]) => {
                const atSpeed = toPricing({ cost });

                return atSpeed ? [[name, ratesOf(provider, atSpeed)] as const] : [];
            });

            return [
                {
                    ...ratesOf(provider, price),
                    ...(price.contextTiers && {
                        context_tiers: price.contextTiers.map((tier) => {
                            return { ...ratesOf(provider, tier), above_prompt_tokens: tier.abovePromptTokens };
                        }),
                    }),
                    id,
                    provider,
                    ...(speeds.length > 0 && { speeds: Object.fromEntries(speeds) }),
                },
            ];
        }),
    );

const agentPricesRouter = new OpenAPIHono<HonoEnv>();

agentPricesRouter.openapi(
    {
        method: "get",
        path: "/v1/agent-prices",
        responses: {
            200: { content: { "application/json": { schema: responseSchema } }, description: "US dollars per million tokens, by model" },
            503: { content: { "application/json": { schema: z.record(z.string(), z.unknown()) } }, description: "No price list could be read" },
        },
        summary: "List what the models of coding agents cost",
        tags: ["SaaS API"],
    },
    async (c) => {
        // `Vary: Origin` always, for the reason given at the headers of `/v1/models`.
        const headers = { "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400", Vary: "Origin" };
        const kv = c.env.PRICING_KV;
        const cached = await kv.get<AgentPrices>(CACHE_KEY, "json").catch(() => null);

        if (cached) {
            return c.json(cached, 200, headers);
        }

        const document = await new PricingService(c.env).getDocument();
        const data = document ? agentPricesOf(document) : [];

        if (data.length === 0) {
            return c.json({ error: { code: "PRICES_UNAVAILABLE", message: "The price list could not be read. Try again later." } }, 503);
        }

        const prices: AgentPrices = { data, object: "list" };

        c.executionCtx.waitUntil(kv.put(CACHE_KEY, JSON.stringify(prices), { expirationTtl: CACHE_TTL_SECONDS }).catch(() => {}));

        return c.json(prices, 200, headers);
    },
);

export { agentPricesRouter };
