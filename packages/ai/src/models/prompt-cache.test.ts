import { describe, expect, it } from "vitest";

import { MICRODOLLARS_PER_CREDIT } from "../gateway";
import { MODEL_LOOKUP } from "./index";
import { cachesWholeRequest, estimateInputCostMicrodollars, estimateTokensFromCharacters } from "./prompt-cache";

describe("estimateInputCostMicrodollars", () => {
    it("prices a re-send at one microdollar per token for each dollar per million", () => {
        // 100k tokens at $3 per million is $0.30: 300,000 microdollars, 300 credits.
        const microdollars = estimateInputCostMicrodollars(100_000, 3);

        expect(microdollars).toBe(300_000);
        expect(microdollars / MICRODOLLARS_PER_CREDIT).toBe(300);
    });

    it("follows the characters estimate the notice uses", () => {
        expect(estimateInputCostMicrodollars(estimateTokensFromCharacters(400_000), 1)).toBe(100_000);
    });
});

describe("cachesWholeRequest", () => {
    it("holds for Anthropic's models on the route that marks the end of a request, and for no other", () => {
        expect(cachesWholeRequest(MODEL_LOOKUP.get("anthropic/claude-sonnet-5.6")!)).toBe(true);
        expect(cachesWholeRequest({ id: "anthropic/claude-sonnet-5.6", provider: "requesty" })).toBe(false);
        expect(cachesWholeRequest({ id: "openai/gpt-5", provider: "openrouter" })).toBe(false);
    });
});
