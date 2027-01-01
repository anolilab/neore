/**
 * A workflow node on a provider's own SDK never reaches the gateway, so the runner's model filters are checked before
 * the call: a node naming a model they exclude fails instead of running.
 */
import { MODEL_LOOKUP } from "@neore/ai/models";
import { describe, expect, it, vi } from "vitest";

import { AI_NODE_DEFAULT_MODEL, directModelRefusal, nodeMaxTokens, workflowModelRefusals } from "./executor";

const withRules = (modelFilterRules: Record<string, unknown>) =>
    ({
        runQuery: vi.fn(async () => {
            return { modelFilterRules };
        }),
    }) as never;

describe(directModelRefusal, () => {
    it("refuses a model the rules exclude", async () => {
        await expect(directModelRefusal(withRules({ blockedModels: ["openai/gpt-5"] }), "user-1", undefined, "openai/gpt-5")).resolves.toContain(
            "Your model settings exclude this node's model.",
        );
        await expect(directModelRefusal(withRules({ blockedRegions: ["US"] }), "user-1", undefined, "openai/gpt-5")).resolves.toBeDefined();
    });

    it("refuses a retired model id when the rules block the model that now runs it, and when they block the id itself", async () => {
        await expect(directModelRefusal(withRules({ blockedModels: ["cf-qwen3.8-27b"] }), "user-1", undefined, "cf-kimi-k2.5")).resolves.toContain(
            "Your model settings exclude this node's model.",
        );
        await expect(directModelRefusal(withRules({ blockedModels: ["cf-gemma-4-26b"] }), "user-1", undefined, "cf-gemma-3-12b")).resolves.toBeDefined();
        await expect(directModelRefusal(withRules({ blockedModels: ["cf-gpt-oss-120b"] }), "user-1", undefined, "cf-kimi-k2.5")).resolves.toBeUndefined();
    });

    it("allows a model the rules allow, and a user with no rules", async () => {
        await expect(directModelRefusal(withRules({ blockedModels: ["openai/gpt-5.1"] }), "user-1", undefined, "openai/gpt-5")).resolves.toBeUndefined();
        await expect(directModelRefusal(withRules({}), "user-1", undefined, "openai/gpt-5")).resolves.toBeUndefined();
    });

    it("fails closed when the rules cannot be read", async () => {
        const unreadable = {
            runQuery: vi.fn(async () => {
                return { readFailed: true };
            }),
        } as never;

        await expect(directModelRefusal(unreadable, "user-1", undefined, "openai/gpt-5")).rejects.toMatchObject({
            code: "no-allowed-utility-model",
            message: "Your model settings could not be read; try again.",
        });
    });
});

describe(workflowModelRefusals, () => {
    const aiNode = (model?: string) => ({ data: model === undefined ? {} : { model }, id: model ?? "default", type: "ai" }) as never;
    const imageNode = { data: { model: "fal-ai/flux-2-pro" }, id: "image", type: "image" } as never;

    it("refuses a run before any node when an AI node's model is excluded, once per model", async () => {
        const refusals = await workflowModelRefusals(withRules({ blockedRegions: ["US"] }), "user-1", undefined, [
            imageNode,
            aiNode("cf-kimi-k2.5"),
            aiNode("cf-kimi-k2.5"),
        ]);

        expect(refusals).toHaveLength(1);
        expect(refusals[0]).toContain("Your model settings exclude this node's model.");
    });

    it("refuses a model the registry does not know while any rule is active, since it cannot be checked", async () => {
        const [refusal] = await workflowModelRefusals(withRules({ blockedRegions: ["CN"] }), "user-1", undefined, [aiNode("retired/model")]);

        expect(refusal).toContain("retired/model");
        await expect(workflowModelRefusals(withRules({}), "user-1", undefined, [aiNode("retired/model")])).resolves.toStrictEqual([]);
    });

    it("runs a node that names no model on a registry default, moved to a fallback the rules allow", async () => {
        expect(MODEL_LOOKUP.has(AI_NODE_DEFAULT_MODEL)).toBe(true);
        await expect(workflowModelRefusals(withRules({}), "user-1", undefined, [aiNode()])).resolves.toStrictEqual([]);
        await expect(workflowModelRefusals(withRules({ blockedRegions: ["CN"] }), "user-1", undefined, [aiNode()])).resolves.toStrictEqual([]);
    });

    it("passes a graph whose models the rules allow, and one with no AI node without reading the rules", async () => {
        const noRead = { runQuery: vi.fn() } as never;

        await expect(
            workflowModelRefusals(withRules({ blockedModels: ["openai/gpt-5.1"] }), "user-1", undefined, [aiNode("openai/gpt-5")]),
        ).resolves.toStrictEqual([]);
        await expect(workflowModelRefusals(noRead, "user-1", undefined, [imageNode])).resolves.toStrictEqual([]);
    });

    it("refuses the run when the rules cannot be read", async () => {
        const unreadable = {
            runQuery: vi.fn(async () => {
                return { readFailed: true };
            }),
        } as never;

        await expect(workflowModelRefusals(unreadable, "user-1", undefined, [aiNode("openai/gpt-5")])).resolves.toStrictEqual([
            "Your model settings could not be read; try again.",
        ]);
    });
});

describe(nodeMaxTokens, () => {
    it("passes a positive integer, capped, and drops anything else", () => {
        expect(nodeMaxTokens(512)).toBe(512);
        expect(nodeMaxTokens(10_000_000)).toBe(32_768);
        expect(nodeMaxTokens(0)).toBeUndefined();
        expect(nodeMaxTokens(-5)).toBeUndefined();
        expect(nodeMaxTokens(1.5)).toBeUndefined();
        expect(nodeMaxTokens(undefined)).toBeUndefined();
    });
});
