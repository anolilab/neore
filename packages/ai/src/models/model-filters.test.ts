import { describe, expect, it } from "vitest";

import { deriveModelRegions, getModelRejectionReason, GLOBAL_REGION } from "./model-filters";

const workersAi = {
    modelId: "cf-gpt-oss-20b",
    provider: "cloudflare",
    regions: deriveModelRegions({ modelApiId: "@cf/openai/gpt-oss-20b", provider: "cloudflare" }),
};
const usAndEu = { modelId: "google/gemini-2.5-flash-lite", provider: "openrouter", regions: ["US", "EU"] };

describe("region rules for a model served from any region", () => {
    it("places Workers AI in no one region", () => {
        expect(workersAi.regions).toStrictEqual([GLOBAL_REGION]);
    });

    it("admits it while the user set no region rule", () => {
        expect(getModelRejectionReason(workersAi, {})).toBeNull();
        expect(getModelRejectionReason(workersAi, { blockedProviders: ["openrouter"] })).toBeNull();
    });

    it("refuses it under an allow-list, which it cannot keep to", () => {
        expect(getModelRejectionReason(workersAi, { allowedRegions: ["EU"] })).toContain("any region");
        expect(getModelRejectionReason(workersAi, { allowedRegions: ["US", "EU", "CN"] })).toContain("any region");
    });

    it("refuses it under a block-list, though no region it names is blocked", () => {
        expect(getModelRejectionReason(workersAi, { blockedRegions: ["CN"] })).toContain("any region");
        expect(getModelRejectionReason(usAndEu, { blockedRegions: ["CN"] })).toBeNull();
    });
});

describe("data-handling rules for Workers AI", () => {
    it("refuses it when the user requires zero data retention or no data collection", () => {
        expect(getModelRejectionReason(workersAi, { requireZDR: true })).toContain("zero data retention");
        expect(getModelRejectionReason(workersAi, { denyDataCollection: true })).toContain("zero data retention");
    });

    it("leaves those flags to OpenRouter's routing for its own models", () => {
        expect(getModelRejectionReason(usAndEu, { denyDataCollection: true, requireZDR: true })).toBeNull();
    });
});

describe("model filters and a model Cloudflare removed", () => {
    const qwen = { modelId: "cf-qwen3.8-27b", provider: "cloudflare", regions: ["GLOBAL"] };

    it("keeps a saved block on the model that now runs the blocked one, whichever id the candidate carries", () => {
        expect(getModelRejectionReason(qwen, { blockedModels: ["cf-kimi-k2.5"] })).toContain("blocked");
        expect(getModelRejectionReason({ ...qwen, modelId: "cf-kimi-k2.5" }, { blockedModels: ["cf-qwen3.8-27b"] })).toContain("blocked");
    });

    it("lets a saved allow-list entry for the removed model allow the model that now runs it", () => {
        expect(getModelRejectionReason(qwen, { allowedModels: ["cf-kimi-k2.5"] })).toBeNull();
        expect(getModelRejectionReason(qwen, { allowedModels: ["cf-gpt-oss-120b"] })).toContain("not in the allowed models list");
    });

    it("reads a rule on a model OpenRouter no longer lists as a rule on its successor", () => {
        const grok = { modelId: "x-ai/grok-4.3", provider: "openrouter", regions: ["US"] };

        expect(getModelRejectionReason(grok, { blockedModels: ["x-ai/grok-4-fast"] })).toContain("blocked");
        expect(getModelRejectionReason({ ...grok, modelId: "x-ai/grok-4-fast" }, { blockedModels: ["x-ai/grok-4.3"] })).toContain("blocked");
        expect(getModelRejectionReason(grok, { allowedModels: ["x-ai/grok-code-fast-1"] })).toBeNull();
    });

    it("leaves ids that were never removed as they were", () => {
        expect(getModelRejectionReason({ modelId: "cf-gpt-oss-120b", provider: "cloudflare" }, { blockedModels: ["cf-kimi-k2.5"] })).toBeNull();
    });
});
