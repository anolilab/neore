import { describe, expect, it, vi } from "vitest";

import type { AgentUsageRow } from "./agent-usage";
import { agentModelInfo, agentNameOf, toUsageRows } from "./agent-usage";
import { makerKeyOf } from "./usage-series";

vi.mock("@neore/ai/models", () => {
    return {
        MODEL_LOOKUP: new Map([
            ["anthropic/claude-a-4.5", { name: "Claude A 4.5" }],
            // A reseller's row of the same model has a name of its own.
            ["reseller/claude-b-1", { name: "Claude B by Reseller" }],
        ]),
        RETIRED_MODELS: {
            "anthropic/claude-a-4.5": { name: "An older name", provider: "Anthropic" },
            "openai/o3": { name: "o3", provider: "OpenAI" },
            "openai/o4-mini": { name: "o4 Mini", provider: "OpenAI" },
        },
    };
});

const words = { other: "Other models", unknown: "Unknown model" };

const row = (overrides: Partial<AgentUsageRow> = {}): AgentUsageRow => {
    return {
        agent: "claude",
        answers: 2,
        cacheRead: 1000,
        cacheWrite1h: 30,
        cacheWrite5m: 200,
        costMicrodollars: 500,
        costMissing: false,
        date: "2026-12-10",
        input: 4,
        model: "claude-a-4-5",
        origin: "neore",
        output: 50,
        reasoning: 20,
        ...overrides,
    };
};

describe("toUsageRows", () => {
    it("counts every token of a prompt, and thinking once, as a part of the output", () => {
        expect(toUsageRows([row()])).toEqual([
            {
                completionTokens: 50,
                costMicrodollars: 500,
                costMissing: false,
                date: "2026-12-10",
                modelId: "claude claude-a-4.5",
                promptTokens: 1234,
                requestCount: 2,
            },
        ]);
    });

    it("takes a dated id for the model it is a version of, and keeps the agents apart", () => {
        const ids = toUsageRows([
            row(),
            row({ model: "claude-a-4-5-20251001" }),
            row({ agent: "codex" }),
            row({ agent: "pi" }),
            row({ agent: "opencode" }),
        ]).map((entry) => entry.modelId);

        expect(ids).toEqual(["claude claude-a-4.5", "claude claude-a-4.5", "codex claude-a-4.5", "pi claude-a-4.5", "opencode claude-a-4.5"]);
        expect(ids.map((id) => agentNameOf(id))).toEqual(["Claude Code", "Claude Code", "Codex", "Pi", "OpenCode"]);
    });
});

describe("agentModelInfo", () => {
    it.each([
        ["claude-a-4-5", "Claude A 4.5", "anthropic"],
        // Not in the catalogue under its maker: its id says whose it is.
        ["claude-b-1", "claude-b-1", "anthropic"],
        ["gpt-9.1-codex", "gpt-9.1-codex", "openai"],
        // Retired in our catalogue, but the agent used it itself; its id does not say whose it is.
        ["o3", "o3", "openai"],
        ["o4-mini-2025-04-16", "o4 Mini", "openai"],
        ["other", "Other models", "other"],
        ["unknown", "Unknown model", "other"],
    ])("names %s %s, of %s", (model, name, maker) => {
        const modelId = toUsageRows([row({ model })])[0]?.modelId ?? "";
        const info = agentModelInfo(modelId, words);

        expect(info.name).toBe(name);
        expect(makerKeyOf(modelId, info)).toBe(maker);
    });
});
