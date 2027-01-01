/**
 * What one model call costs, in microdollars: the one place every route prices a finished call.
 *
 * A call through OpenRouter costs what OpenRouter says it charged. OpenRouter runs one model on several hosts with
 * different prices, so the list price can be off by a factor of two either way. Every other call, and an OpenRouter
 * reply that reports no usable cost, is priced from the list (`calculateCost`).
 */
import { logger } from "../lib/logger.js";
import type { ModelPricing, TokenUsage } from "../providers/pricing.js";
import { calculateCost } from "../providers/pricing.js";

const MICRODOLLARS_PER_DOLLAR = 1_000_000;

export interface CallCost {
    costMicrodollars: number;
    /** False only when neither the provider nor the price list says what the call costs; `costMicrodollars` is 0 then. */
    pricingAvailable: boolean;
}

export interface CallToPrice {
    /** The model's list price; `null` when it has none. */
    pricing: ModelPricing | null;
    /** The gateway's provider id. A `custom` endpoint is not believed about its own cost. */
    provider: string;
    tokens: TokenUsage;
    /** The usage the provider reported, with its own body in `raw`. Leave it out for an estimated call. */
    usage?: { raw?: unknown };
}

/**
 * The list price for a call the provider has answered or is answering, or `null` when the read fails: by then the reply exists,
 * so a price store that is down must not lose it or its record. The cost is then what the provider reports, else unknown.
 * Not for a budget's reserve, which is taken before the call and refuses it without a price (`startBudgetedCall`).
 */
export const listPriceOf = async (read: Promise<ModelPricing | null>): Promise<ModelPricing | null> => {
    try {
        return await read;
    } catch (error) {
        logger.error("[CallCost] The list price could not be read", error instanceof Error ? error : undefined);

        return null;
    }
};

const isAmount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * The US dollars an OpenRouter call cost, or `undefined` when its reply does not say. OpenRouter's usage accounting:
 *
 * - `cost` is the total charged to the OpenRouter account. `cost_details.upstream_inference_cost` is what the host charged,
 *   and an ordinary call may report it beside an equal `cost`, so there it is never added.
 * - `is_byok` marks a call that ran on a provider key stored at OpenRouter. Its `cost` is only OpenRouter's fee (0 inside the
 *   free allowance) and the host billed `upstream_inference_cost` to that key, so the call cost both.
 *
 * It is read from `usage.raw`, OpenRouter's own usage object, because the SDK's `providerMetadata` leaves `is_byok` out.
 */
const openRouterDollars = (raw: unknown): number | undefined => {
    if (typeof raw !== "object" || raw === null) {
        return undefined;
    }

    const { cost, cost_details: details, is_byok: isByok } = raw as { cost?: unknown; cost_details?: unknown; is_byok?: unknown };

    if (!isAmount(cost)) {
        return undefined;
    }

    const upstream = (details as { upstream_inference_cost?: unknown } | null | undefined)?.upstream_inference_cost;

    if (isByok === true) {
        // A fee with no host cost beside it is a part of the price, not the price.
        return isAmount(upstream) && (cost === 0 || upstream > 0) ? cost + upstream : undefined;
    }

    // Without the flag, a host cost above `cost` can mean `cost` is only the fee.
    if (isByok !== false && isAmount(upstream) && upstream > cost) {
        return undefined;
    }

    return cost;
};

export const priceCall = ({ pricing, provider, tokens, usage }: CallToPrice): CallCost => {
    const listCost = pricing ? calculateCost(pricing, tokens) : 0;
    const listed: CallCost = { costMicrodollars: listCost, pricingAvailable: pricing !== null };

    if (provider !== "openrouter") {
        return listed;
    }

    const dollars = openRouterDollars(usage?.raw);

    if (dollars === undefined) {
        return listed;
    }

    // OpenRouter charges nothing for a free model, a reply with no output and a reply from its cache (which reports no tokens).
    // None of those is output from a model with a price, so a 0 there is not believed.
    if (dollars === 0 && listCost > 0 && tokens.completionTokens > 0) {
        logger.warn(`[CallCost] OpenRouter reported a cost of 0 for a call the price list puts at ${listCost} microdollars; the list price is charged`);

        return listed;
    }

    const costMicrodollars = Math.round(dollars * MICRODOLLARS_PER_DOLLAR);

    return Number.isSafeInteger(costMicrodollars) ? { costMicrodollars, pricingAvailable: true } : listed;
};
