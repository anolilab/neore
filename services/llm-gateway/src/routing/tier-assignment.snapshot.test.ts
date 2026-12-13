import { describe, expect, it } from "vitest";

import type { AppEnv } from "../env.js";
import { GATEWAY_MODELS } from "../models";
import { loadTierPools } from "./tier-assignment";
import { QueryTier } from "./tiers";

const envWith = (stored: unknown) => ({ PRICING_KV: { get: async () => stored } }) as unknown as AppEnv;
const live = GATEWAY_MODELS.slice(0, 3).map((candidate) => candidate.modelId);
const RETIRED = "cf-kimi-k2.5";
const snapshot = (poolOf: (tier: QueryTier) => string[]) => {
    return { pools: Object.fromEntries(Object.values(QueryTier).map((tier) => [tier, poolOf(tier)])) };
};

describe("loadTierPools with a snapshot written before a model was removed", () => {
    it("drops the removed id from each tier and keeps the rest of the snapshot", async () => {
        const pools = await loadTierPools(envWith(snapshot(() => [RETIRED, ...live])), GATEWAY_MODELS);

        for (const tier of Object.values(QueryTier)) {
            expect(pools[tier], tier).toStrictEqual(live);
        }
    });

    it("keeps the snapshot's own models for a request narrowed to a few candidates, and does not rebuild its tiers from them", async () => {
        const [only] = GATEWAY_MODELS;
        const pools = await loadTierPools(envWith(snapshot(() => live)), [only!]);

        for (const tier of Object.values(QueryTier)) {
            expect(pools[tier], tier).toStrictEqual(live);
        }
    });

    it("rebuilds from the current candidates when a tier held only removed ids, never returning one", async () => {
        const pools = await loadTierPools(envWith(snapshot((tier) => (tier === QueryTier.Simple ? [RETIRED] : live))), GATEWAY_MODELS);

        for (const tier of Object.values(QueryTier)) {
            expect(pools[tier].length, tier).toBeGreaterThan(0);
            expect(pools[tier], tier).not.toContain(RETIRED);
        }
    });
});
