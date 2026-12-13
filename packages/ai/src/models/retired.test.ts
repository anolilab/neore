import { describe, expect, it } from "vitest";

import { FREE_TIER_TEXT_MODELS } from "./free-tier";
import { buildAgents, MODEL_LOOKUP, MODEL_REGISTRY } from "./registry";
import { resolveRetiredModelId, RETIRED_MODEL_ALIASES, RetiredAliasMap } from "./retired";

describe("retired model ids", () => {
    it("name a live, enabled, free model, and are no row of their own", () => {
        for (const [retired, replacement] of Object.entries(RETIRED_MODEL_ALIASES)) {
            expect(
                MODEL_REGISTRY.some((row) => row.id === retired),
                retired,
            ).toBe(false);
            expect(MODEL_LOOKUP.get(replacement)?.enabled, replacement).not.toBe(false);
            expect(FREE_TIER_TEXT_MODELS.has(replacement), replacement).toBe(true);
            expect(FREE_TIER_TEXT_MODELS.has(retired), retired).toBe(false);
        }
    });

    it("resolve to the replacement, and leave every other id alone, an inherited property name included", () => {
        expect(resolveRetiredModelId("cf-kimi-k2.5")).toBe("cf-qwen3.8-27b");
        expect(resolveRetiredModelId("cf-gemma-3-12b")).toBe("cf-gemma-4-26b");
        expect(resolveRetiredModelId("cf-gpt-oss-120b")).toBe("cf-gpt-oss-120b");
        expect(resolveRetiredModelId("constructor")).toBe("constructor");
    });

    it("answer in the lookup with the replacement's row, but never appear when the lookup is listed", () => {
        expect(MODEL_LOOKUP.get("cf-kimi-k2.5")).toBe(MODEL_LOOKUP.get("cf-qwen3.8-27b"));
        expect(MODEL_LOOKUP.has("cf-gemma-3-12b")).toBe(true);
        expect(MODEL_LOOKUP.has("not-a-model")).toBe(false);

        const listed = new Set(MODEL_LOOKUP.keys());

        for (const retired of Object.keys(RETIRED_MODEL_ALIASES)) {
            expect(listed.has(retired), retired).toBe(false);
        }

        expect(MODEL_LOOKUP.size).toBe(listed.size);
    });

    it("read the replacement's agent, without listing a second agent", async () => {
        const agents = await buildAgents();

        expect(agents["cf-kimi-k2.5"]).toBe(agents["cf-qwen3.8-27b"]);
        expect(Object.keys(agents)).not.toContain("cf-kimi-k2.5");
        expect(Object.values(agents)).toHaveLength(Object.keys(agents).length);
    });
});

describe("RetiredAliasMap", () => {
    it("answers a retired key with the replacement's value only through get and has", () => {
        const map = new RetiredAliasMap<number>([["cf-qwen3.8-27b", 1]]);

        expect(map.get("cf-kimi-k2.5")).toBe(1);
        expect(map.has("cf-kimi-k2.5")).toBe(true);
        const keys = new Set(map.keys());

        expect(keys.has("cf-kimi-k2.5")).toBe(false);
        expect(keys.size).toBe(1);
    });
});
