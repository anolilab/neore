import { isSelectableTextModel, MODEL_LOOKUP, MODEL_REGISTRY, RETIRED_MODEL_ALIASES } from "@neore/ai/models";
import type { OrganizationPolicy } from "@neore/ai/organization-policy";
import { parseOrganizationPolicyForSave } from "@neore/ai/organization-policy";
import { describe, expect, it } from "vitest";

import {
    draftModelProblems,
    draftToPolicy,
    draftWarnings,
    isDraftDirty,
    MANAGED_SETTING_KEYS,
    modelProblems,
    parseIdList,
    policyDocument,
    policyRestrictsNothing,
    policyToDraft,
    providerOptions,
} from "./organization-policy-form";

const FULL: OrganizationPolicy = {
    maxThreadMode: "supervised",
    models: { allowed: ["gpt-5", "bge-m3", "bge-reranker-base"] },
    permissionCap: "ask",
    providers: { allowed: ["openrouter", "cloudflare"] },
    schemaVersion: 1,
    settings: { memoryEnabled: { locked: true, value: false }, threadSummariesEnabled: { locked: false, value: true } },
};

describe("a draft of a policy", () => {
    it("saves what it loaded, unchanged, whatever the policy holds", () => {
        for (const policy of [FULL, { schemaVersion: 1 } as OrganizationPolicy, { permissionCap: "off", schemaVersion: 1 } as OrganizationPolicy]) {
            expect(draftToPolicy(policy, policyToDraft(policy))).toEqual(policy);
            expect(isDraftDirty(policy, policyToDraft(policy))).toBe(false);
        }

        expect(draftToPolicy(null, policyToDraft(null))).toEqual({ schemaVersion: 1 });
        expect(isDraftDirty(null, policyToDraft(null))).toBe(false);
    });

    it("turns telemetry off for members, and back to their own choice", () => {
        const off = draftToPolicy(FULL, { ...policyToDraft(FULL), telemetryOff: true });

        expect(off).toEqual({ ...FULL, telemetry: "off" });
        expect(policyToDraft(off).telemetryOff).toBe(true);
        expect(draftToPolicy(off, { ...policyToDraft(off), telemetryOff: false })).toEqual(FULL);

        // `on` says the same as leaving the key out: it is kept as the owner wrote it, not read as a change.
        const on: OrganizationPolicy = { ...FULL, telemetry: "on" };

        expect(draftToPolicy(on, policyToDraft(on))).toEqual(on);
        expect(isDraftDirty(on, policyToDraft(on))).toBe(false);
    });

    it("compares a document put into the form with the stored policy, whatever order its keys are in", () => {
        const same: OrganizationPolicy = Object.fromEntries(Object.entries(FULL).toReversed()) as OrganizationPolicy;
        const other: OrganizationPolicy = { schemaVersion: 1, telemetry: "on" };

        expect(isDraftDirty(FULL, policyToDraft(same), same)).toBe(false);
        expect(isDraftDirty(FULL, policyToDraft(other), other)).toBe(true);
        // The document replaces the stored policy: nothing of the old one is carried over.
        expect(draftToPolicy(other, policyToDraft(other))).toEqual(other);
    });

    it("keeps every setting and key the person did not touch when one thing changes", () => {
        const draft = { ...policyToDraft(FULL), permissionCap: "off" as const };
        const saved = draftToPolicy(FULL, draft);

        expect(saved).toEqual({ ...FULL, permissionCap: "off" });
        expect(isDraftDirty(FULL, draft)).toBe(true);
    });

    it("keeps a settings entry the form has no row for, and a key a newer server added", () => {
        const base = {
            ...FULL,
            futureKey: { x: 1 },
            settings: { ...FULL.settings, futureSetting: { locked: true, value: true } },
        } as unknown as OrganizationPolicy;
        const saved = draftToPolicy(base, { ...policyToDraft(base), maxThreadMode: "auto" }) as unknown as {
            futureKey: unknown;
            maxThreadMode: string;
            settings: { futureSetting: unknown };
        };

        expect(saved.futureKey).toEqual({ x: 1 });
        expect(saved.settings.futureSetting).toEqual({ locked: true, value: true });
        expect(saved.maxThreadMode).toBe("auto");
    });

    it("turns a list off by leaving it out, never by saving it empty", () => {
        const saved = draftToPolicy(FULL, { ...policyToDraft(FULL), modelsEnabled: false, providersEnabled: false });

        expect(saved).not.toHaveProperty("models");
        expect(saved).not.toHaveProperty("providers");
        expect(parseOrganizationPolicyForSave(policyDocument(saved)).ok).toBe(true);
    });

    it("drops a setting set back to not managed, and the whole key when none is left", () => {
        const draft = policyToDraft(FULL);
        const cleared = { ...draft, settings: { ...draft.settings, memoryEnabled: "unmanaged" as const, threadSummariesEnabled: "unmanaged" as const } };

        expect(draftToPolicy(FULL, cleared)).not.toHaveProperty("settings");
    });

    it("maps the four setting choices to a default or a lock", () => {
        const draft = policyToDraft(null);
        const saved = draftToPolicy(null, {
            ...draft,
            settings: {
                ...draft.settings,
                autoApproveLowRisk: "default-off",
                memoryEnabled: "locked-on",
                resumeInterruptedRuns: "locked-off",
                threadSummariesEnabled: "default-on",
            },
        });

        expect(saved.settings).toEqual({
            autoApproveLowRisk: { locked: false, value: false },
            memoryEnabled: { locked: true, value: true },
            resumeInterruptedRuns: { locked: true, value: false },
            threadSummariesEnabled: { locked: false, value: true },
        });
        expect(Object.keys(policyToDraft(null).settings)).toEqual(MANAGED_SETTING_KEYS);
    });

    it("saves a stored policy that still held the retired brief setting without it, and keeps every other restriction", () => {
        const loaded = parseOrganizationPolicyForSave(
            JSON.stringify({ ...FULL, settings: { ...FULL.settings, dailyBriefEnabled: { locked: true, value: false } } }),
        );

        if (!loaded.ok) {
            throw new Error(loaded.error);
        }

        const saved = draftToPolicy(loaded.policy, policyToDraft(loaded.policy));

        expect(saved).toEqual(FULL);
        expect(policyDocument(saved)).not.toContain("dailyBriefEnabled");
    });

    it("opens a stored policy whose only setting was the retired brief setting as unchanged", () => {
        const loaded = parseOrganizationPolicyForSave('{"schemaVersion":1,"settings":{"dailyBriefEnabled":{"locked":true,"value":false}}}');

        if (!loaded.ok) {
            throw new Error(loaded.error);
        }

        expect(isDraftDirty(loaded.policy, policyToDraft(loaded.policy))).toBe(false);
        expect(policyRestrictsNothing(loaded.policy)).toBe(true);

        const saved = draftToPolicy(loaded.policy, policyToDraft(loaded.policy));

        expect(policyDocument(saved)).toBe('{"schemaVersion":1}');
    });

    it("builds a document the server's parser accepts", () => {
        const document = policyDocument(draftToPolicy(FULL, policyToDraft(FULL)));

        expect(parseOrganizationPolicyForSave(document).ok).toBe(true);
    });
});

describe("the model list text", () => {
    it("reads one id per line or comma-separated, trimmed, blanks dropped, repeats once", () => {
        expect(parseIdList(" gpt-5 \n\n a/b, gpt-5 ,c ")).toEqual(["gpt-5", "a/b", "c"]);
        expect(parseIdList("")).toEqual([]);
    });

    it("counts an edit of the text as a change, and a retyped identical list as none", () => {
        expect(isDraftDirty(FULL, { ...policyToDraft(FULL), modelsText: "gpt-5\n\nbge-m3\nbge-reranker-base\n" })).toBe(false);
        expect(isDraftDirty(FULL, { ...policyToDraft(FULL), modelsText: "gpt-5" })).toBe(true);
    });
});

describe("warnings before a save", () => {
    it("names what the lists leave out, from the draft and not the stored policy", () => {
        expect(draftWarnings(FULL, policyToDraft(FULL))).toEqual([]);
        expect(draftWarnings(FULL, { ...policyToDraft(FULL), modelsText: "gpt-5", providers: ["openrouter"] })).toEqual([
            "embedding-model-missing",
            "rerank-model-missing",
            "workers-ai-provider-missing",
        ]);
        expect(draftWarnings(null, policyToDraft(null))).toEqual([]);
    });

    it("warns about nothing for a list that is switched off", () => {
        expect(draftWarnings(FULL, { ...policyToDraft(FULL), modelsEnabled: false, providersEnabled: false })).toEqual([]);
    });
});

describe("provider options", () => {
    it("offers every provider that serves a run and keeps a stored unknown id visible so it can be removed", () => {
        const options = providerOptions(["anthropic"]);

        expect(options).toContain("openrouter");
        expect(options).toContain("cloudflare");
        expect(options).not.toContain("external");
        expect(options).toContain("anthropic");
    });
});

describe("what the lists leave members with", () => {
    const chat = MODEL_REGISTRY.filter((model) => isSelectableTextModel(model));
    const first = chat[0]!;
    const other = chat.find((model) => model.provider !== first.provider)!;

    it("finds nothing wrong with a list of a chat model, and with no list at all", () => {
        expect(modelProblems({})).toEqual({ noUsableChatModel: false, unknownModels: [] });
        expect(modelProblems({ models: { allowed: [first.id, "bge-m3", "bge-reranker-base"] } })).toEqual({ noUsableChatModel: false, unknownModels: [] });
        expect(modelProblems({ providers: { allowed: [first.provider] } })).toEqual({ noUsableChatModel: false, unknownModels: [] });
    });

    it("flags a model list of only the two search ids: nothing could chat", () => {
        expect(modelProblems({ models: { allowed: ["bge-m3", "bge-reranker-base"] } })).toEqual({ noUsableChatModel: true, unknownModels: [] });
    });

    it("flags model and provider lists that do not overlap, though each names something real", () => {
        const problems = modelProblems({ models: { allowed: [first.id] }, providers: { allowed: [other.provider] } });

        expect(problems).toEqual({ noUsableChatModel: true, unknownModels: [] });
    });

    it("flags an id no model has, and counts only the rest as usable", () => {
        expect(modelProblems({ models: { allowed: [first.id, "gpt-9-imaginary"] } })).toEqual({ noUsableChatModel: false, unknownModels: ["gpt-9-imaginary"] });
        expect(modelProblems({ models: { allowed: ["gpt-9-imaginary"] } })).toEqual({ noUsableChatModel: true, unknownModels: ["gpt-9-imaginary"] });
    });

    it("takes a retired id for the model that now runs it, not for an unknown one", () => {
        const retired = Object.entries(RETIRED_MODEL_ALIASES).find(([, current]) => MODEL_LOOKUP.get(current) !== undefined);

        expect(retired).toBeDefined();
        expect(modelProblems({ models: { allowed: [retired![0]] } }).unknownModels).toEqual([]);
    });

    it("reads the draft, so an edit in progress is judged before it is saved", () => {
        const draft = { ...policyToDraft(null), modelsEnabled: true, modelsText: "bge-m3\nbge-reranker-base" };

        expect(draftModelProblems(null, draft)).toEqual({ noUsableChatModel: true, unknownModels: [] });
    });
});

describe("a policy that restricts nothing", () => {
    it("is one with no list, cap, ceiling or setting, however the draft was built", () => {
        expect(policyRestrictsNothing({ schemaVersion: 1 })).toBe(true);
        const fresh = draftToPolicy(null, policyToDraft(null));

        expect(policyRestrictsNothing(fresh)).toBe(true);
        expect(policyRestrictsNothing({ schemaVersion: 1, settings: {} })).toBe(true);
    });

    it("is not one once anything is set", () => {
        expect(policyRestrictsNothing({ schemaVersion: 1, permissionCap: "auto" })).toBe(false);
        expect(policyRestrictsNothing({ models: { allowed: ["a"] }, schemaVersion: 1 })).toBe(false);
        expect(policyRestrictsNothing({ schemaVersion: 1, settings: { memoryEnabled: { locked: false, value: true } } })).toBe(false);
        expect(policyRestrictsNothing(FULL)).toBe(false);
    });
});
