import { getModelRejectionReason } from "@neore/ai/models";
import { describe, expect, it } from "vitest";

import { mergeModelFilterRules } from "./model-filter-rules";

describe("mergeModelFilterRules with a model Cloudflare removed", () => {
    const qwen = { modelId: "cf-qwen3.8-27b", provider: "cloudflare", regions: ["GLOBAL"] };

    it("treats an allow-list of the removed model and one of the model that runs it as agreeing on it", () => {
        const merged = mergeModelFilterRules({ allowedModels: ["cf-kimi-k2.5"] }, { allowedModels: ["cf-qwen3.8-27b"] });

        expect(getModelRejectionReason(qwen, merged)).toBeNull();
    });

    it("keeps nothing allowed for two allow-lists that share no model", () => {
        const merged = mergeModelFilterRules({ allowedModels: ["cf-kimi-k2.5"] }, { allowedModels: ["cf-gpt-oss-120b"] });

        expect(getModelRejectionReason(qwen, merged)).not.toBeNull();
        expect(getModelRejectionReason({ modelId: "cf-gpt-oss-120b", provider: "cloudflare" }, merged)).not.toBeNull();
    });
});
