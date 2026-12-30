import { describe, expect, it } from "vitest";

import { buildReasoningProviderOptions, effortForRun, lowReasoningUtilityOptions, toReasoningLevel } from "./reasoning-options";

describe("toReasoningLevel", () => {
    it("collapses the slider's five stops onto three levels", () => {
        expect(toReasoningLevel(0)).toBe("low");
        expect(toReasoningLevel(25)).toBe("low");
        expect(toReasoningLevel(50)).toBe("medium");
        expect(toReasoningLevel(75)).toBe("high");
        expect(toReasoningLevel(100)).toBe("high");
    });
});

describe("buildReasoningProviderOptions", () => {
    it("keys the bag by provider name, which is what the gateway filter indexes", () => {
        const options = buildReasoningProviderOptions(100, "openai", true);

        // The regression this guards: a FLAT `{ reasoningEffort }` made
        // `filterProviderOptions` return undefined and the option vanished.
        expect(options).toEqual({ openai: { reasoningEffort: "high" } });
        expect(options?.["openai"]).toBeDefined();
    });

    it("uses each provider's own allowlisted key", () => {
        expect(buildReasoningProviderOptions(50, "openrouter", true)).toEqual({ openrouter: { reasoning: { effort: "medium" } } });
        expect(buildReasoningProviderOptions(0, "openai", true)).toEqual({ openai: { reasoningEffort: "low" } });
    });

    it('resolves the midpoint upward for xAI, which rejects "medium"', () => {
        expect(buildReasoningProviderOptions(50, "xai", true)).toEqual({ xai: { reasoningEffort: "high" } });
        expect(buildReasoningProviderOptions(0, "xai", true)).toEqual({ xai: { reasoningEffort: "low" } });
    });

    it("sends nothing for providers with no effort control rather than risk a 400", () => {
        expect(buildReasoningProviderOptions(100, "anthropic", true)).toBeUndefined();
        expect(buildReasoningProviderOptions(100, "google", true)).toBeUndefined();
        expect(buildReasoningProviderOptions(100, "", true)).toBeUndefined();
    });

    it("sends nothing when unset or unsupported", () => {
        expect(buildReasoningProviderOptions(undefined, "openai", true)).toBeUndefined();
        expect(buildReasoningProviderOptions(100, "openai", false)).toBeUndefined();
    });
});

describe("effortForRun", () => {
    it("keeps a chat saved on a removed thinking variant thinking, at medium", () => {
        expect(effortForRun("anthropic/claude-sonnet-4.6:thinking", undefined)).toBe(50);
        expect(buildReasoningProviderOptions(effortForRun("anthropic/claude-opus-4.6:thinking", undefined), "openrouter", true)).toStrictEqual({
            openrouter: { reasoning: { effort: "medium" } },
        });
    });

    it("asks a successor for medium effort only when it can reason", () => {
        expect(effortForRun("openai/gpt-5.1:thinking", undefined)).toBe(50);
        expect(effortForRun("x-ai/grok-4-fast:thinking", undefined)).toBe(50);
        expect(effortForRun("cohere/command-a:thinking", undefined)).toBeUndefined();
        expect(effortForRun("qwen/qwen3-next-80b-a3b:thinking", undefined)).toBeUndefined();
    });

    it("keeps a chat saved on a removed model that always reasoned thinking, where the successor takes an effort", () => {
        for (const model of ["o3", "openai/o3", "openai/o4-mini", "openai/gpt-5-medium", "qwen/qwen3-235b-a22b-thinking-2507"]) {
            expect(effortForRun(model, undefined), model).toBe(50);
            expect(effortForRun(model, 0), model).toBe(0);
        }

        expect(effortForRun("openai/gpt-5.1", undefined)).toBeUndefined();
        expect(effortForRun("deepseek/deepseek-r1", undefined)).toBeUndefined();
    });

    it("sends the stored effort over the default, and nothing for any other id without one", () => {
        expect(effortForRun("anthropic/claude-sonnet-4.6:thinking", 0)).toBe(0);
        expect(effortForRun("anthropic/claude-sonnet-4.6", undefined)).toBeUndefined();
        expect(effortForRun("anthropic/claude-opus-4", undefined)).toBeUndefined();
        expect(effortForRun("some/model:thinking", undefined)).toBeUndefined();
    });
});

describe("lowReasoningUtilityOptions", () => {
    it("asks a Workers AI reasoning model for low effort", () => {
        expect(lowReasoningUtilityOptions({ modelId: "cf-gpt-oss-20b" })).toStrictEqual({ "workers-ai": { reasoning_effort: "low" } });
        expect(lowReasoningUtilityOptions({ modelId: "cf-gpt-oss-120b" })).toStrictEqual({ "workers-ai": { reasoning_effort: "low" } });
    });

    it("sends nothing to a model that does not reason, which the adapter would otherwise pass the key to", () => {
        expect(lowReasoningUtilityOptions({ modelId: "cf-llama-3.3-70b" })).toBeUndefined();
        expect(lowReasoningUtilityOptions({ modelId: "openai/gpt-4.1-mini" })).toBeUndefined();
    });
});
