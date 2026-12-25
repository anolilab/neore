import { describe, expect, it } from "vitest";

import {
    CLAUDE_PROVIDER,
    EMBEDDING_MODEL_ID,
    parseOrganizationPolicy,
    parseOrganizationPolicyForSave,
    policyListWarnings,
    policyProviderIds,
    RERANK_MODEL_ID,
    serializeOrganizationPolicy,
    WORKERS_AI_PROVIDER,
} from "./index";

describe("policyListWarnings", () => {
    it("warns about nothing for a policy without lists", () => {
        expect(policyListWarnings({})).toEqual([]);
    });

    it("warns about each search model a model list leaves out, and the provider a provider list leaves out", () => {
        expect(policyListWarnings({ models: { allowed: ["gpt-5"] }, providers: { allowed: [CLAUDE_PROVIDER] } })).toEqual([
            "embedding-model-missing",
            "rerank-model-missing",
            "workers-ai-provider-missing",
        ]);
    });

    it("is quiet once the lists name them", () => {
        expect(
            policyListWarnings({
                models: { allowed: ["gpt-5", EMBEDDING_MODEL_ID, RERANK_MODEL_ID] },
                providers: { allowed: [CLAUDE_PROVIDER, WORKERS_AI_PROVIDER] },
            }),
        ).toEqual([]);
        expect(policyListWarnings({ models: { allowed: [EMBEDDING_MODEL_ID] } })).toEqual(["rerank-model-missing"]);
    });
});

describe("the shared parser", () => {
    it("parses and re-serialises a document the same way every time", () => {
        const parsed = parseOrganizationPolicy(`{ "settings": { "memoryEnabled": { "value": false, "locked": true } }, "schemaVersion": 1 }`);

        expect(parsed.ok).toBe(true);

        if (parsed.ok) {
            expect(serializeOrganizationPolicy(parsed.policy)).toBe(`{"schemaVersion":1,"settings":{"memoryEnabled":{"locked":true,"value":false}}}`);
        }
    });

    it("refuses an unknown provider on save only, and names Claude's provider", () => {
        const text = JSON.stringify({ providers: { allowed: ["anthropic"] }, schemaVersion: 1 });

        expect(parseOrganizationPolicy(text).ok).toBe(true);
        expect(parseOrganizationPolicyForSave(text)).toMatchObject({ error: expect.stringContaining(`"${CLAUDE_PROVIDER}"`), ok: false });
        expect(policyProviderIds()).toContain(CLAUDE_PROVIDER);
        expect(policyProviderIds()).not.toContain("external");
    });
});
