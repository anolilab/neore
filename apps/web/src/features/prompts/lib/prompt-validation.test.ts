import type { GatewayModel } from "@neore/ai/models";
import { describe, expect, it } from "vitest";

import validatePromptSettings, { mergePromptSettings, promptEffortApplies, promptFeaturesToApply } from "./prompt-validation";

const mockModels: GatewayModel[] = [
    {
        filterCapabilities: ["reasoning", "effort_control", "vision"],
        id: "gpt-4",
        name: "GPT-4",
    } as unknown as GatewayModel,
    {
        filterCapabilities: ["fast"],
        id: "gpt-3.5",
        name: "GPT-3.5",
    } as unknown as GatewayModel,
    {
        filterCapabilities: ["reasoning", "effort_control", "vision", "code"],
        id: "claude-3",
        name: "Claude 3",
    } as unknown as GatewayModel,
];

describe("validatePromptSettings", () => {
    describe("no model specified", () => {
        it("should return valid when modelId is undefined", () => {
            const result = validatePromptSettings(undefined, undefined, undefined, mockModels);

            expect(result.isValid).toBe(true);
            expect(result.errors).toEqual({});
        });
    });

    describe("model validation", () => {
        it("should return valid for existing model with no extra settings", () => {
            const result = validatePromptSettings("gpt-4", undefined, undefined, mockModels);

            expect(result.isValid).toBe(true);
        });

        it("accepts a saved retired id when the model that now runs it is available, whatever settings were saved with it", () => {
            // The replacement advertises vision only: the effort and feature saved with the old model are not checked against it.
            const models = [{ filterCapabilities: ["vision"], id: "cf-qwen3.8-27b", name: "Qwen3.8 27B" } as unknown as GatewayModel];

            expect(validatePromptSettings("cf-kimi-k2.5", undefined, undefined, models).isValid).toBe(true);
            expect(validatePromptSettings("cf-kimi-k2.5", 2, ["code"], models).isValid).toBe(true);
            // A retired id whose replacement is not offered is still reported unavailable.
            expect(validatePromptSettings("cf-kimi-k2.5", undefined, undefined, mockModels).errors.model).toContain("no longer available");
            // A current model is still checked strictly.
            expect(validatePromptSettings("cf-qwen3.8-27b", 2, undefined, models).errors.reasoningEffort).toContain("does not support reasoning effort");
        });

        it("should return error for non-existent model", () => {
            const result = validatePromptSettings("non-existent", undefined, undefined, mockModels);

            expect(result.isValid).toBe(false);
            expect(result.errors.model).toContain("no longer available");
        });
    });

    describe("reasoning effort validation", () => {
        it("should accept valid reasoning effort for supporting model", () => {
            const result = validatePromptSettings("gpt-4", 2, undefined, mockModels);

            expect(result.isValid).toBe(true);
        });

        it("should reject reasoning effort for non-supporting model", () => {
            const result = validatePromptSettings("gpt-3.5", 2, undefined, mockModels);

            expect(result.isValid).toBe(false);
            expect(result.errors.reasoningEffort).toContain("does not support reasoning effort");
        });

        it("should accept reasoning effort at maximum for supporting model", () => {
            const result = validatePromptSettings("gpt-4", 4, undefined, mockModels);

            expect(result.isValid).toBe(true);
        });

        it("should accept max reasoning effort for Claude", () => {
            const result = validatePromptSettings("claude-3", 4, undefined, mockModels);

            expect(result.isValid).toBe(true);
        });

        it("should reject negative reasoning effort", () => {
            const result = validatePromptSettings("gpt-4", -1, undefined, mockModels);

            expect(result.isValid).toBe(false);
            expect(result.errors.reasoningEffort).toContain("between 0 and 4");
        });

        it("should reject reasoning effort above 4", () => {
            const result = validatePromptSettings("claude-3", 5, undefined, mockModels);

            expect(result.isValid).toBe(false);
        });
    });

    describe("feature validation", () => {
        it("should accept supported features", () => {
            const result = validatePromptSettings("gpt-4", undefined, ["vision"], mockModels);

            expect(result.isValid).toBe(true);
        });

        it("should reject unsupported features", () => {
            const result = validatePromptSettings("gpt-3.5", undefined, ["vision", "code"], mockModels);

            expect(result.isValid).toBe(false);
            expect(result.errors.enabledFeatures).toHaveLength(2);
        });

        it("should skip reserved features (fast, effort_control, reasoning)", () => {
            const result = validatePromptSettings("gpt-3.5", undefined, ["fast", "effort_control", "reasoning"], mockModels);

            expect(result.isValid).toBe(true);
        });

        it("should accept empty features array", () => {
            const result = validatePromptSettings("gpt-4", undefined, [], mockModels);

            expect(result.isValid).toBe(true);
        });
    });

    describe("combined validation", () => {
        it("should report multiple errors", () => {
            const result = validatePromptSettings("gpt-3.5", 2, ["vision"], mockModels);

            expect(result.isValid).toBe(false);
            expect(result.errors.reasoningEffort).toBeDefined();
            expect(result.errors.enabledFeatures).toBeDefined();
        });
    });
});

describe("promptEffortApplies", () => {
    const qwen = { filterCapabilities: ["vision"], id: "cf-qwen3.8-27b", name: "Qwen3.8 27B" } as unknown as GatewayModel;
    const reasoner = { filterCapabilities: ["reasoning"], id: "cf-qwen3.8-27b", name: "Qwen3.8 27B" } as unknown as GatewayModel;

    it("is false for a retired model whose replacement does not take an effort, and true where it does", () => {
        expect(promptEffortApplies("cf-kimi-k2.5", 2, [qwen])).toBe(false);
        expect(promptEffortApplies("cf-kimi-k2.5", 2, [reasoner])).toBe(true);
    });

    it("is true for a current model, an unknown one and no model, and false for no effort", () => {
        expect(promptEffortApplies("cf-qwen3.8-27b", 2, [qwen])).toBe(true);
        expect(promptEffortApplies("gone", 2, [qwen])).toBe(true);
        expect(promptEffortApplies(undefined, 2, [qwen])).toBe(true);
        expect(promptEffortApplies("cf-kimi-k2.5", undefined, [qwen])).toBe(false);
    });
});

describe("promptFeaturesToApply", () => {
    const model = { filterCapabilities: ["vision", "code"], id: "cf-qwen3.8-27b", name: "Qwen3.8 27B" } as unknown as GatewayModel;

    it("cuts a retired model's saved list to what its replacement has, without duplicates", () => {
        expect(promptFeaturesToApply("cf-kimi-k2.5", ["code", "code", "search", "vision"], [model])).toEqual(["code", "vision"]);
        const long = Array.from({ length: 150 }, (_, index) => `feature-${index}`);

        expect(promptFeaturesToApply("cf-kimi-k2.5", long, [model])).toEqual([]);
    });

    it("cuts the capability markers a retired model's replacement does not advertise", () => {
        expect(promptFeaturesToApply("cf-kimi-k2.5", ["reasoning", "fast", "effort_control", "code"], [model])).toEqual(["code"]);
    });

    it("passes the list on as saved for a current model, an unknown one, no model and no list", () => {
        expect(promptFeaturesToApply("cf-qwen3.8-27b", ["search", "search"], [model])).toEqual(["search", "search"]);
        expect(promptFeaturesToApply("gone", ["search"], [model])).toEqual(["search"]);
        expect(promptFeaturesToApply(undefined, ["search"], [model])).toEqual(["search"]);
        expect(promptFeaturesToApply("cf-kimi-k2.5", undefined, [model])).toBeUndefined();
    });
});

describe("mergePromptSettings", () => {
    const draft = { autoModel: true, isTempChat: true, projectId: "p1", retentionHours: 24 };

    it("writes the prompt's settings and keeps the draft's temporary-chat, retention and project choices", () => {
        expect(mergePromptSettings(draft, { enabledFeatures: ["code"], model: undefined, reasoningEffort: 2 })).toEqual({
            autoModel: true,
            enabledFeatures: ["code"],
            isTempChat: true,
            projectId: "p1",
            reasoningEffort: 2,
            retentionHours: 24,
        });
    });

    it("turns Auto off when the prompt names a model, so the router cannot answer with another one", () => {
        expect(mergePromptSettings(draft, { enabledFeatures: undefined, model: "gpt-4", reasoningEffort: 2 }).autoModel).toBe(false);
    });

    it("turns Auto off for a prompt that names only a model, and leaves the draft's effort and features", () => {
        const withSettings = { ...draft, enabledFeatures: ["code"], reasoningEffort: 3 };

        expect(mergePromptSettings(withSettings, { enabledFeatures: undefined, model: "gpt-4", reasoningEffort: undefined })).toEqual({
            ...withSettings,
            autoModel: false,
        });
    });

    it("keeps the draft's features for a prompt with only an effort, and its effort for one with only features", () => {
        const withSettings = { enabledFeatures: ["code"], reasoningEffort: 3 };

        expect(mergePromptSettings(withSettings, { enabledFeatures: undefined, model: undefined, reasoningEffort: 0 })).toEqual({
            enabledFeatures: ["code"],
            reasoningEffort: 0,
        });
        expect(mergePromptSettings(withSettings, { enabledFeatures: [], model: undefined, reasoningEffort: undefined })).toEqual({
            enabledFeatures: [],
            reasoningEffort: 3,
        });
    });

    it("works on a draft with no settings yet", () => {
        expect(mergePromptSettings(undefined, { enabledFeatures: undefined, model: undefined, reasoningEffort: 1 })).toEqual({
            autoModel: undefined,
            enabledFeatures: undefined,
            reasoningEffort: 1,
        });
    });
});
