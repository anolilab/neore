/**
 * Model pricing database via models.dev.
 *
 * Fetches up-to-date pricing from the community-maintained models.dev API,
 * caches in KV with 24h TTL. Falls back to last cached data when unavailable.
 */
import type { AppEnv } from "../env.js";
import { isMockLlmEnabled, MOCK_PRICE_DOCUMENT, MOCK_PRICING } from "./mock-model.js";

/** The rates a call pays once its prompt is longer than `abovePromptTokens` (a long-context price). */
export interface ContextTierPricing {
    abovePromptTokens: number;
    cachedInputPerMillion?: number;
    cacheWritePerMillion?: number;
    inputPerMillion: number;
    outputPerMillion: number;
}

export interface ModelPricing {
    cachedInputPerMillion?: number;
    /** Price of tokens written to the prompt cache. Falls back to the input price when absent. */
    cacheWritePerMillion?: number;
    /** Long-context rates, smallest threshold first. A prompt past a threshold pays that tier for the whole call. */
    contextTiers?: ContextTierPricing[];
    contextWindow?: number;
    inputPerMillion: number;
    outputPerMillion: number;
    reasoningOutputPerMillion?: number;
}

export interface TokenUsage {
    cachedTokens?: number;
    /** Prompt tokens written to the cache this call. They are part of `promptTokens`, not on top of it. */
    cacheWriteTokens?: number;
    completionTokens: number;
    promptTokens: number;
    reasoningTokens?: number;
}

interface ModelsDevelopmentCost {
    cache_read?: number;
    cache_write?: number;
    input?: number;
    output?: number;
    reasoning?: number;
}

/** The models.dev model fields this module reads. `cost` is USD per million tokens. */
interface ModelsDevelopmentModel {
    cost?: ModelsDevelopmentCost & { tiers?: (ModelsDevelopmentCost & { tier?: { size?: number; type?: string } })[] };
    /** Ways to run the model that have a price of their own, such as `fast` or `flex`. */
    experimental?: { modes?: Record<string, { cost?: ModelsDevelopmentCost }> };
    id?: string;
    limit?: { context?: number; output?: number };
}

interface ModelsDevelopmentProvider {
    id?: string;
    models?: Record<string, ModelsDevelopmentModel>;
}

/** models.dev is keyed by provider id; each provider holds its models keyed by model id. */
export type ModelsDevelopmentData = Record<string, ModelsDevelopmentProvider>;

const MODELS_DEV_URL = "https://models.dev/api.json";
/** The whole models.dev document, provider-keyed (`data[provider].models[model]`). */
const FULL_CACHE_KEY = "models_dev_full";
const FULL_CACHE_TTL = 86_400; // 24 hours
// Keys are `pricing:v4:<providerHint | _>:<modelApiId>`: one model id can be hosted
// by several providers at different prices. v3 added the cache-write price and v4 the
// long-context tiers, so entries cached under an older version are dropped and refetched.
const PRICING_KEY_PREFIX = "pricing:v4:";
const PRICING_TTL = 86_400;

/**
 * Calculate cost in microdollars from token usage and pricing.
 * $1.00 = 1,000,000 microdollars.
 *
 * `promptTokens` covers every input token. Cache reads and cache writes are taken out of it and priced at
 * their own rates, so each input token is charged once. `completionTokens` is the total output, reasoning
 * included (AI SDK `outputTokens.total`), so reasoning is charged once: at its own rate, and the rest of the
 * output at the output rate. A prompt past a long-context threshold pays that tier's rates for the whole call, as
 * the provider bills it.
 */
export const calculateCost = (basePricing: ModelPricing, usage: TokenUsage): number => {
    // A tier names no reasoning rate, so reasoning pays the tier's output rate below.
    const pricing: ModelPricing = basePricing.contextTiers?.findLast((tier) => usage.promptTokens > tier.abovePromptTokens) ?? basePricing;
    const cachedTokens = usage.cachedTokens ?? 0;
    const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
    const regularInputTokens = usage.promptTokens - cachedTokens - cacheWriteTokens;
    const inputCost = (regularInputTokens * pricing.inputPerMillion) / 1_000_000;
    const textOutputTokens = Math.max(0, usage.completionTokens - (usage.reasoningTokens ?? 0));
    const outputCost = (textOutputTokens * pricing.outputPerMillion) / 1_000_000;
    const cachedCost = (cachedTokens * (pricing.cachedInputPerMillion ?? pricing.inputPerMillion)) / 1_000_000;
    const cacheWriteCost = (cacheWriteTokens * (pricing.cacheWritePerMillion ?? pricing.inputPerMillion)) / 1_000_000;
    const reasoningCost = ((usage.reasoningTokens ?? 0) * (pricing.reasoningOutputPerMillion ?? pricing.outputPerMillion)) / 1_000_000;

    // Convert dollars to microdollars
    return Math.round((inputCost + outputCost + cachedCost + cacheWriteCost + reasoningCost) * 1_000_000);
};

/** Fetches with a 5s timeout to avoid blocking requests when models.dev is slow. */
const fetchWithTimeout = async (url: string): Promise<ModelsDevelopmentData | null> => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    try {
        const response = await fetch(url, { signal: controller.signal });

        if (!response.ok) {
            await response.body?.cancel();

            return null;
        }

        return (await response.json()) as ModelsDevelopmentData;
    } finally {
        clearTimeout(timeoutId);
    }
};

/** Reads the full models.dev payload from KV, fetching (and caching) it on a cold start. */
const getFullData = async (kv: KVNamespace): Promise<ModelsDevelopmentData | null> => {
    const cached = await kv.get(FULL_CACHE_KEY, "json");

    if (cached) {
        return cached as ModelsDevelopmentData;
    }

    // Cold start: fetch from models.dev
    try {
        const data = await fetchWithTimeout(MODELS_DEV_URL);

        if (!data) {
            return null;
        }

        await kv.put(FULL_CACHE_KEY, JSON.stringify(data), { expirationTtl: FULL_CACHE_TTL });

        return data;
    } catch {
        return null;
    }
};

/** Strips trailing `/` and `:` separators without the backtracking a `[/:]+$` regex would incur. */
const stripTrailingSeparators = (value: string): string => {
    let end = value.length;

    while (end > 0 && (value[end - 1] === "/" || value[end - 1] === ":")) {
        end--;
    }

    return value.slice(0, end);
};

/** The long-context tiers of a models.dev price, smallest threshold first; a tier without both prices is skipped. */
const contextTiersOf = (cost: NonNullable<ModelsDevelopmentModel["cost"]>): Pick<ModelPricing, "contextTiers"> => {
    const tiers = (cost.tiers ?? [])
        .flatMap((tier): ContextTierPricing[] =>
            tier.tier?.type === "context" && typeof tier.tier.size === "number" && tier.input !== undefined && tier.output !== undefined
                ? [
                      {
                          abovePromptTokens: tier.tier.size,
                          ...(tier.cache_read !== undefined && { cachedInputPerMillion: tier.cache_read }),
                          ...(tier.cache_write !== undefined && { cacheWritePerMillion: tier.cache_write }),
                          inputPerMillion: tier.input,
                          outputPerMillion: tier.output,
                      },
                  ]
                : [],
        )
        .toSorted((a, b) => a.abovePromptTokens - b.abovePromptTokens);

    return tiers.length > 0 ? { contextTiers: tiers } : {};
};

/**
 * Maps a models.dev model to our pricing, or `null` when it carries no usable price. `isFreeAllowed` admits an
 * explicit zero price: the hinted provider's own free tier. Fallback tiers never admit it, because resellers
 * list placeholder zeros that must not win a bare-id lookup.
 */
export const toPricing = (model: ModelsDevelopmentModel | undefined, isFreeAllowed = false): ModelPricing | null => {
    const cost = model?.cost;
    const isPriced = isFreeAllowed ? cost?.input !== undefined || cost?.output !== undefined : Boolean(cost?.input || cost?.output);

    if (!cost || !isPriced) {
        return null;
    }

    return {
        ...(cost.cache_read !== undefined && { cachedInputPerMillion: cost.cache_read }),
        ...(cost.cache_write !== undefined && { cacheWritePerMillion: cost.cache_write }),
        ...(model.limit?.context !== undefined && { contextWindow: model.limit.context }),
        ...contextTiersOf(cost),
        inputPerMillion: cost.input ?? 0,
        outputPerMillion: cost.output ?? 0,
        ...(cost.reasoning !== undefined && { reasoningOutputPerMillion: cost.reasoning }),
    };
};

/** The first model in `models` that carries a usable price, mapped. */
const firstPriced = (models: (ModelsDevelopmentModel | undefined)[], isFreeAllowed = false): ModelPricing | null => {
    for (const model of models) {
        const pricing = toPricing(model, isFreeAllowed);

        if (pricing) {
            return pricing;
        }
    }

    return null;
};

/** The first `/` or `:` in a model id, which separates a provider prefix. */
const PROVIDER_SEPARATOR = /[/:]/;

/**
 * Extract pricing from the models.dev document, which is keyed by provider
 * (`data[provider].models[model]`). The model id may be bare (`gpt-5`),
 * provider-prefixed (`anthropic/claude-sonnet-4-5`, `anthropic:claude-sonnet-4-5`)
 * or an OpenRouter-style id (`meta-llama/llama-4-scout`). The hinted provider is
 * tried first, then every provider; entries without a price are skipped, because
 * resellers list many models without one.
 */
export const extractPricing = (data: ModelsDevelopmentData, modelApiId: string, providerHint?: string): ModelPricing | null => {
    // Normalise: strip trailing slashes/colons that would otherwise produce
    // an empty base id and match every key with a separator.
    const normalisedId = stripTrailingSeparators(modelApiId);

    if (!normalisedId) {
        return null;
    }

    const separator = normalisedId.search(PROVIDER_SEPARATOR);
    const prefix = separator > 0 ? normalisedId.slice(0, separator) : undefined;
    const afterPrefix = separator > 0 ? normalisedId.slice(separator + 1) : undefined;
    const baseId = normalisedId.slice(normalisedId.lastIndexOf("/") + 1);

    const candidates = [...new Set([normalisedId, afterPrefix, baseId].filter((id): id is string => Boolean(id)))];
    const hints = [...new Set([providerHint, prefix].filter((hint): hint is string => Boolean(hint)))];
    const providers = Object.values(data);
    // An explicit zero price is trusted only from the provider that serves the call, never from a prefix it does not name.
    const freeHints = providerHint ? [providerHint] : hints;

    return (
        firstPriced(
            freeHints.flatMap((hint) => candidates.map((candidate) => data[hint]?.models?.[candidate])),
            true,
        ) ??
        firstPriced(hints.flatMap((hint) => candidates.map((candidate) => data[hint]?.models?.[candidate]))) ??
        firstPriced(candidates.flatMap((candidate) => providers.map((provider) => provider.models?.[candidate]))) ??
        // Suffix match (e.g. "llama-4-scout" -> "meta-llama/llama-4-scout").
        firstPriced(
            providers.flatMap((provider) =>
                Object.entries(provider.models ?? {})
                    .filter(([key]) => key === baseId || key.endsWith(`/${baseId}`))
                    .map(([, model]) => model),
            ),
        )
    );
};

export class PricingService {
    private kv: KVNamespace;

    private mock: boolean;

    constructor(env: AppEnv) {
        this.kv = env.PRICING_KV;
        this.mock = isMockLlmEnabled(env);
    }

    /**
     * Get pricing for a specific model. `providerHint` is the gateway provider id
     * (e.g. "anthropic"), tried first in the provider-keyed models.dev document.
     * Checks KV cache first, then fetches from models.dev if needed.
     */
    async getPricing(modelApiId: string, providerHint?: string): Promise<ModelPricing | null> {
        // Every model is the mock then, so it is priced as one — deterministic,
        // and no models.dev fetch in an offline e2e run.
        if (this.mock) {
            return MOCK_PRICING;
        }

        // Check per-model KV cache
        const cacheKey = `${PRICING_KEY_PREFIX}${providerHint ?? "_"}:${modelApiId}`;
        const cached = await this.kv.get(cacheKey, "json");

        if (cached) {
            return cached as ModelPricing;
        }

        // Try to get from full cached data
        const fullData = await getFullData(this.kv);

        if (!fullData) {
            return null;
        }

        const pricing = extractPricing(fullData, modelApiId, providerHint);

        if (pricing) {
            await this.kv.put(cacheKey, JSON.stringify(pricing), { expirationTtl: PRICING_TTL });
        }

        return pricing;
    }

    /** The whole price document, for a route that lists prices the catalogue has no model for. */
    async getDocument(): Promise<ModelsDevelopmentData | null> {
        return this.mock ? MOCK_PRICE_DOCUMENT : await getFullData(this.kv);
    }

    /**
     * Refresh all pricing data from models.dev (called by scheduled cron, daily).
     */
    async refreshAll(): Promise<void> {
        try {
            const data = await fetchWithTimeout(MODELS_DEV_URL);

            if (data) {
                await this.kv.put(FULL_CACHE_KEY, JSON.stringify(data), { expirationTtl: FULL_CACHE_TTL });
            }
        } catch {
            // Silent failure — keep serving from existing cache
        }
    }
}
