import { describe, expect, it } from "vitest";

import { ANONYMOUS_FREE_MODEL, DEFAULT_CHAT_MODEL } from "../constants";
import { FREE_TIER_TEXT_MODELS, requiresPaidPlan, resolveRetiredModelId, RETIRED_FREE_TIER_ALIASES } from "./free-tier";
import { MODEL_LOOKUP } from "./registry";

describe("free tier", () => {
    it("lists only enabled text models that exist", () => {
        for (const id of FREE_TIER_TEXT_MODELS) {
            if (Object.keys(RETIRED_FREE_TIER_ALIASES).includes(id)) {
                continue;
            }

            const model = MODEL_LOOKUP.get(id);

            expect(model, id).toBeDefined();
            expect(model?.mode ?? "text", id).toBe("text");
            expect(model?.enabled, id).not.toBe(false);
        }
    });

    it("keeps each retired id hidden and running on an enabled free model, so a saved id does not fail", () => {
        for (const [retired, replacement] of Object.entries(RETIRED_FREE_TIER_ALIASES)) {
            const row = MODEL_LOOKUP.get(retired);
            const target = MODEL_LOOKUP.get(replacement);

            expect(row?.enabled, retired).toBe(false);
            expect(target?.enabled, replacement).not.toBe(false);
            expect(FREE_TIER_TEXT_MODELS.has(replacement), replacement).toBe(true);
            expect(row?.modelApiId, retired).toBe(target?.modelApiId);
            expect(requiresPaidPlan({ id: retired }), retired).toBe(false);
        }
    });

    it("names the model that runs a retired id, and leaves every other id, even an inherited property name, alone", () => {
        expect(resolveRetiredModelId("cf-kimi-k2.5")).toBe("cf-qwen3.8-27b");
        expect(resolveRetiredModelId("cf-gemma-3-12b")).toBe("cf-gemma-4-26b");
        expect(resolveRetiredModelId("cf-gpt-oss-120b")).toBe("cf-gpt-oss-120b");
        expect(resolveRetiredModelId("constructor")).toBe("constructor");
    });

    it("keeps the default and the guest model free, and gates the rest", () => {
        expect(requiresPaidPlan({ id: DEFAULT_CHAT_MODEL })).toBe(false);
        expect(requiresPaidPlan({ id: ANONYMOUS_FREE_MODEL })).toBe(false);
        expect(requiresPaidPlan({ id: "anthropic/claude-opus-4.6", mode: "text" })).toBe(true);
        expect(requiresPaidPlan({ id: "some-image-model", mode: "image" })).toBe(false);
        expect(requiresPaidPlan({ id: "pro-image-model", isPremium: true, mode: "image" })).toBe(true);
    });
});
