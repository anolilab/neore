import { RETIRED_MODEL_ALIASES } from "@neore/ai/models";
import { describe, expect, it } from "vitest";

import { GATEWAY_MODEL_CATALOG, GATEWAY_MODEL_CATALOG_MAP, GATEWAY_MODELS, MODEL_MAP } from "./models";
import { TIER_MODEL_POOLS } from "./routing/tiers";

describe("retired model ids at the gateway", () => {
    it("resolve to the replacement's candidate and catalog row, so a saved id is served and metered as the model that runs it", () => {
        for (const [retired, replacement] of Object.entries(RETIRED_MODEL_ALIASES)) {
            expect(MODEL_MAP.get(retired)?.modelId, retired).toBe(replacement);
            expect(MODEL_MAP.get(retired)?.modelApiId, retired).toBe(MODEL_MAP.get(replacement)?.modelApiId);
            expect(GATEWAY_MODEL_CATALOG_MAP.get(retired)?.id, retired).toBe(replacement);
        }
    });

    it("stay out of the catalog, the candidates and every routing pool, so no alias takes a slot or retries its own endpoint", () => {
        const retired = new Set(Object.keys(RETIRED_MODEL_ALIASES));

        expect(GATEWAY_MODEL_CATALOG.filter((row) => retired.has(row.id))).toHaveLength(0);
        expect(GATEWAY_MODELS.filter((candidate) => retired.has(candidate.modelId))).toHaveLength(0);
        expect(
            MODEL_MAP.keys()
                .filter((id) => retired.has(id))
                .toArray(),
        ).toHaveLength(0);

        for (const pool of Object.values(TIER_MODEL_POOLS)) {
            expect(pool.filter((id) => retired.has(id))).toHaveLength(0);
        }
    });
});
