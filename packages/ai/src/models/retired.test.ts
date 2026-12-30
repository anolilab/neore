import { describe, expect, it } from "vitest";

import { DEFAULT_CHAT_MODEL, isDefaultChatModel } from "../constants";
import { FREE_TIER_TEXT_MODELS } from "./free-tier";
import { buildAgents, MODEL_LOOKUP, MODEL_REGISTRY } from "./registry";
import { resolveRetiredModelId, RETIRED_MODEL_ALIASES } from "./retired";

describe("retired model ids", () => {
    it("name a live, enabled model, and are no row of their own", () => {
        for (const [retired, replacement] of Object.entries(RETIRED_MODEL_ALIASES)) {
            expect(
                MODEL_REGISTRY.some((row) => row.id === retired),
                retired,
            ).toBe(false);
            expect(
                MODEL_REGISTRY.some((row) => row.id === replacement && row.enabled !== false),
                replacement,
            ).toBe(true);
            expect(FREE_TIER_TEXT_MODELS.has(retired), retired).toBe(false);
        }
    });

    it("keep a free model free", () => {
        const wasFree = [
            "cf-gemma-3-12b",
            "cf-kimi-k2.5",
            "cf-nemotron-3-120b",
            "cf-qwen3-30b-a3b",
            "gemma3-8b:free",
            "google/gemini-2.0-flash-001",
            "google/gemini-2.0-flash-lite-001",
            "gpt-oss-20b:free",
            "moonshotai/kimi-k2-0905",
            "qwen3-8b:free",
            "qwen/qwen3-4b",
            "qwen/qwen3.5-flash",
        ];

        for (const retired of wasFree) {
            const replacement = RETIRED_MODEL_ALIASES[retired];

            expect(replacement !== undefined && FREE_TIER_TEXT_MODELS.has(replacement), `${retired} -> ${String(replacement)}`).toBe(true);
        }
    });

    it("send a removed Claude id to the model that runs it, with its effort control", () => {
        expect(resolveRetiredModelId("anthropic/claude-opus-4")).toBe("anthropic/claude-opus-4.6");
        // The short ids the gateway's Auto routing answered with before.
        expect(resolveRetiredModelId("claude-sonnet-4")).toBe("anthropic/claude-sonnet-4.6");
        expect(MODEL_LOOKUP.get("claude-opus-4")?.id).toBe("anthropic/claude-opus-4.6");
        expect(resolveRetiredModelId("anthropic/claude-sonnet-4.6:thinking")).toBe("anthropic/claude-sonnet-4.6");
        expect(MODEL_LOOKUP.get("anthropic/claude-sonnet-4.6:thinking")?.filterCapabilities).toContain("reasoning");
        expect(MODEL_LOOKUP.get("anthropic/claude-sonnet-4.5:thinking")?.filterCapabilities).toContain("reasoning");
    });

    it("send a thinking variant to a model with the effort control, but for the two whose successor cannot reason", () => {
        const withoutReasoning = Object.keys(RETIRED_MODEL_ALIASES).filter(
            (retired) => retired.endsWith(":thinking") && !MODEL_LOOKUP.get(retired)?.filterCapabilities?.includes("reasoning"),
        );

        expect(new Set(withoutReasoning)).toStrictEqual(new Set(["cohere/command-a:thinking", "qwen/qwen3-next-80b-a3b:thinking"]));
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

describe("the platform default", () => {
    it("is the current default and the one it replaced, not another removed model that was only ever a pin", () => {
        expect(isDefaultChatModel(DEFAULT_CHAT_MODEL)).toBe(true);
        expect(isDefaultChatModel("cf-kimi-k2.5")).toBe(true);
        expect(isDefaultChatModel("cf-nemotron-3-120b")).toBe(false);
        expect(isDefaultChatModel("cf-qwen3-30b-a3b")).toBe(false);
        expect(isDefaultChatModel("cf-gpt-oss-120b")).toBe(false);
    });
});
