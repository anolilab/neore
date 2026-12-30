import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelPricing } from "../providers/pricing.js";
import { priceCall } from "./call-cost.js";

/** 1,000 prompt and 500 output tokens cost 1,250 + 5,000 = 6,250 microdollars at this list price. */
const LIST: ModelPricing = { inputPerMillion: 1.25, outputPerMillion: 10 };
const FREE: ModelPricing = { inputPerMillion: 0, outputPerMillion: 0 };
const TOKENS = { completionTokens: 500, promptTokens: 1000 };

const openRouter = (raw: unknown, pricing: ModelPricing | null = LIST, tokens = TOKENS) =>
    priceCall({ pricing, provider: "openrouter", tokens, usage: { raw } });

describe("priceCall", () => {
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });

    afterEach(() => {
        warn.mockRestore();
    });

    it.each([
        ["a host dearer than the list", { cost: 0.0125, is_byok: false }, 12_500],
        ["a host cheaper than the list", { cost: 0.003125, is_byok: false }, 3125],
        ["an upstream cost equal to the cost, counted once", { cost: 0.0125, cost_details: { upstream_inference_cost: 0.0125 }, is_byok: false }, 12_500],
        ["the same with no is_byok flag", { cost: 0.0125, cost_details: { upstream_inference_cost: 0.0125 } }, 12_500],
        [
            "an upstream cost above the cost of a call not on a stored key",
            { cost: 0.01, cost_details: { upstream_inference_cost: 0.02 }, is_byok: false },
            10_000,
        ],
        ["a fraction of a microdollar, rounded", { cost: 0.0000126, is_byok: false }, 13],
        ["a stored key: the fee and what the host charged", { cost: 0.0003, cost_details: { upstream_inference_cost: 0.006 }, is_byok: true }, 6300],
        ["a stored key inside the free allowance: what the host charged", { cost: 0, cost_details: { upstream_inference_cost: 0.006 }, is_byok: true }, 6000],
    ])("takes what OpenRouter charged: %s", (_name, raw, expected) => {
        expect(openRouter(raw)).toEqual({ costMicrodollars: expected, pricingAvailable: true });
    });

    it.each([
        ["no usage body", undefined],
        ["no cost", { prompt_tokens: 1000 }],
        ["a null cost", { cost: null }],
        ["a cost that is text", { cost: "0.01" }],
        ["a negative cost", { cost: -0.01 }],
        ["a cost that is not a number", { cost: NaN }],
        ["an endless cost", { cost: Infinity }],
        ["a cost too large to count in microdollars", { cost: 1e300 }],
        ["a stored key's fee with no upstream cost", { cost: 0.0003, is_byok: true }],
        ["a stored key's fee with an upstream cost of 0", { cost: 0.0003, cost_details: { upstream_inference_cost: 0 }, is_byok: true }],
        ["a stored key's fee with a negative upstream cost", { cost: 0.0003, cost_details: { upstream_inference_cost: -1 }, is_byok: true }],
        ["a cost that may be only a fee: no is_byok flag, and upstream above it", { cost: 0.0003, cost_details: { upstream_inference_cost: 0.006 } }],
    ])("keeps the list price for %s", (_name, raw) => {
        expect(openRouter(raw)).toEqual({ costMicrodollars: 6250, pricingAvailable: true });
        expect(openRouter(raw, null)).toEqual({ costMicrodollars: 0, pricingAvailable: false });
    });

    it("prices a model that has no list price by what was charged", () => {
        expect(openRouter({ cost: 0.0125, is_byok: false }, null)).toEqual({ costMicrodollars: 12_500, pricingAvailable: true });
    });

    describe("a reported cost of 0", () => {
        const zero = { cost: 0, is_byok: false };

        it("does not make output from a model with a price free, and says so in the log", () => {
            expect(openRouter(zero)).toEqual({ costMicrodollars: 6250, pricingAvailable: true });
            expect(warn).toHaveBeenCalledTimes(1);
        });

        it.each([
            ["a reply with no output, which OpenRouter does not charge", LIST, { completionTokens: 0, promptTokens: 1000 }],
            ["a free model", FREE, TOKENS],
            ["a model with no list price", null, TOKENS],
        ])("is taken for %s", (_name, pricing, tokens) => {
            expect(openRouter(zero, pricing, tokens)).toEqual({ costMicrodollars: 0, pricingAvailable: true });
            expect(warn).not.toHaveBeenCalled();
        });
    });

    it.each(["custom", "openai", "requesty"])("does not believe a cost in the reply of the provider %s", (provider) => {
        expect(priceCall({ pricing: LIST, provider, tokens: TOKENS, usage: { raw: { cost: 0.000001 } } }).costMicrodollars).toBe(6250);
        expect(priceCall({ pricing: null, provider, tokens: TOKENS, usage: { raw: { cost: 5 } } })).toEqual({ costMicrodollars: 0, pricingAvailable: false });
    });
});
