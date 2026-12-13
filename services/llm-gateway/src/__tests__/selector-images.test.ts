import { describe, expect, it, vi } from "vitest";

import type { ProviderHealthService } from "../providers/health.js";
import type { ModelCandidate } from "../routing/selector.js";
import { selectModel } from "../routing/selector.js";
import { QueryTier } from "../routing/tiers.js";

const healthy = { isHealthy: vi.fn(async () => true) } as unknown as ProviderHealthService;

const candidate = (modelId: string, isMultimodal: boolean): ModelCandidate => {
    return {
        costPerMillionInput: 1,
        costPerMillionOutput: 1,
        modelApiId: modelId,
        modelId,
        provider: "test",
        supportsMultimodal: isMultimodal,
        supportsTools: true,
    };
};

const score = (multimodal: number) => {
    return {
        codeGeneration: 0,
        combined: 0.1,
        complexity: 0,
        contextLength: 0,
        creativity: 0,
        language: "en",
        multimodal,
        preferredQuality: 0.5,
        reasoning: 0,
        technicalDomain: 0,
        toolUse: 0,
        userTier: "free",
    };
};

describe("selectModel with an image", () => {
    // Every tier's pool holds only a text-only model, so nothing in a pool is eligible for an image.
    const pools = Object.fromEntries(Object.values(QueryTier).map((tier) => [tier, ["text-only"]])) as Record<QueryTier, string[]>;
    const candidates = [candidate("text-only", false), candidate("vision", true)];

    it("never falls back to a model that cannot take the image when no pool model can", async () => {
        const route = await selectModel(score(1), candidates, healthy, undefined, undefined, pools);

        expect(route.modelId).toBe("vision");
    });

    it("keeps the pool's own fallback for a query without an image", async () => {
        const route = await selectModel(score(0), candidates, healthy, undefined, undefined, pools);

        expect(route.modelId).toBe("text-only");
    });
});
