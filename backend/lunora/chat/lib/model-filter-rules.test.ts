/**
 * A failed read of the user's model filters is not "no rules": a background call must not pick a model without them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { resolveBackgroundModel } from "./background-model";
import { createRunLowRiskCheck } from "./low-risk-check";
import { runInShard } from "../../lib/shard-context";
import { NoAllowedUtilityModelError } from "../../lib/utility-model";
import { getUtilityModelForUser, loadModelFilterRules, MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE, ModelFilterRulesUnavailableError } from "./model-filter-rules";

const generateText = vi.hoisted(() => vi.fn());

vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});
vi.mock("@neore/ai/providers", async () => {
    const { MODEL_REGISTRY } = await import("@neore/ai/models");

    return { buildAgents: () => Object.fromEntries(MODEL_REGISTRY.map((model) => [model.id, { chat: { modelId: model.id } }])) };
});
const callOnShard = vi.hoisted(() => vi.fn());

vi.mock("../../lib/cross-shard", () => {
    return { callOnShard };
});
vi.mock("../../lib/services", () => {
    return { gatewayFetch: () => async () => new Response("{}") };
});

const prefs = (extra: object = {}) => {
    return {
        autoDetectComplexity: false,
        autoMediaEnrichment: false,
        enableDatasource: false,
        enableKnowledge: false,
        enablePlanner: false,
        ...extra,
    };
};
const PERSONAL = { organizationId: null } as const;
const FREE_PLAN = { isAdmin: false, plan: null };
const PLAN_REF = "getUserRunPlanQuery";
const TERMS_REF = "getSensitiveTermsQuery";

/** A ctx whose preferences read behaves as `preferences` says; `plan` answers the plan read. */
const ctxOf = (preferences: () => unknown, plan: unknown = FREE_PLAN) =>
    ({
        log: { event: vi.fn() },
        runMutation: vi.fn(async () => true),
        runQuery: vi.fn(async (reference: unknown) =>
            JSON.stringify(reference).includes(PLAN_REF) || String(reference).includes(PLAN_REF) ? plan : preferences(),
        ),
    }) as never;

const failing = () => {
    throw new Error("D1 unavailable");
};

beforeEach(() => {
    generateText.mockReset();
    generateText.mockResolvedValue({ output: { lowRisk: false, reason: "x" } });
});

describe("loadModelFilterRules", () => {
    it("reads no rules as an empty set", async () => {
        await expect(
            loadModelFilterRules(
                ctxOf(() => prefs()),
                "u1",
                PERSONAL,
            ),
        ).resolves.toEqual({});
    });

    it("throws when the preferences query throws", async () => {
        await expect(loadModelFilterRules(ctxOf(failing), "u1", PERSONAL)).rejects.toBeInstanceOf(ModelFilterRulesUnavailableError);
    });

    it("reads a collaborator's rules on their own shard, not the thread owner's it runs on", async () => {
        callOnShard.mockResolvedValueOnce(prefs({ modelFilterRules: { blockedRegions: ["CN"] } }));
        const ctx = ctxOf(() => prefs());

        await expect(runInShard("owner", async () => await loadModelFilterRules(ctx, "collaborator", PERSONAL))).resolves.toEqual({ blockedRegions: ["CN"] });
        expect(callOnShard).toHaveBeenCalledWith(expect.anything(), { userId: "collaborator" }, { shardKey: "collaborator" });
    });

    it("throws when the read on the user's own shard fails", async () => {
        callOnShard.mockRejectedValueOnce(new Error("shard unreachable"));

        await expect(
            runInShard(
                "owner",
                async () =>
                    await loadModelFilterRules(
                        ctxOf(() => prefs()),
                        "collaborator",
                        PERSONAL,
                    ),
            ),
        ).rejects.toBeInstanceOf(ModelFilterRulesUnavailableError);
    });

    it("throws when the query reports its own read failed", async () => {
        await expect(
            loadModelFilterRules(
                ctxOf(() => prefs({ readFailed: true })),
                "u1",
                PERSONAL,
            ),
        ).rejects.toBeInstanceOf(ModelFilterRulesUnavailableError);
    });
});

describe("a failed rules read", () => {
    it("makes a background caller skip rather than pick a model", async () => {
        await expect(resolveBackgroundModel(ctxOf(failing), "u1", "google/gemini-2.5-flash-lite", PERSONAL)).resolves.toBeUndefined();
        await expect(
            resolveBackgroundModel(
                ctxOf(() => prefs({ readFailed: true })),
                "u1",
                "google/gemini-2.5-flash-lite",
                PERSONAL,
            ),
        ).resolves.toBeUndefined();
    });

    it("still resolves a model when the read succeeded with no rules", async () => {
        await expect(
            resolveBackgroundModel(
                ctxOf(() => prefs()),
                "u1",
                "google/gemini-2.5-flash-lite",
                PERSONAL,
            ),
        ).resolves.toMatchObject({ model: "google/gemini-2.5-flash-lite" });
    });

    it("keeps a tool call for a person, with no model call, in the quick check", async () => {
        const { check } = createRunLowRiskCheck(ctxOf(failing), { threadId: "t1", untrustedContext: Promise.resolve(false), userId: "u1" });

        await expect(check({ input: { query: "weather" }, key: "mcp:Weather:get_forecast", messages: [], toolCallId: "c1" })).resolves.toBe(false);
        expect(generateText).not.toHaveBeenCalled();
    });
});

describe("the plan carried by the rules", () => {
    it("lets a paid user's background call fall back to a paid model, and a free user's not", async () => {
        const rules = () => prefs({ modelFilterRules: { allowedModels: ["anthropic/claude-haiku-4.5"] } });

        await expect(
            resolveBackgroundModel(ctxOf(rules, { isAdmin: false, plan: null }), "u1", "google/gemini-2.5-flash-lite", PERSONAL),
        ).resolves.toBeUndefined();
        await expect(
            resolveBackgroundModel(ctxOf(rules, { isAdmin: false, plan: "premium" }), "u1", "google/gemini-2.5-flash-lite", PERSONAL),
        ).resolves.toMatchObject({
            model: "anthropic/claude-haiku-4.5",
        });
        await expect(
            resolveBackgroundModel(ctxOf(rules, { isAdmin: true, plan: null }), "u1", "google/gemini-2.5-flash-lite", PERSONAL),
        ).resolves.toMatchObject({
            model: "anthropic/claude-haiku-4.5",
        });
    });

    // The owner pays for a collaborator's follow-up: the owner's plan grades the paid fallback and is the one it is metered to.
    it("grades a collaborator's paid fallback by the owner's plan when the owner pays", async () => {
        const paid = "anthropic/claude-haiku-4.5";
        // Both users may use the paid model; only the plan of `premiumUserId` is paid.
        const planOf = (premiumUserId: string) =>
            ({
                runQuery: vi.fn(async (reference: unknown, args: { userId?: string } = {}) => {
                    const isPlanRead = JSON.stringify(reference).includes(PLAN_REF) || String(reference).includes(PLAN_REF);

                    if (!isPlanRead) {
                        return prefs({ modelFilterRules: { allowedModels: [paid] } });
                    }

                    return args.userId === premiumUserId ? { isAdmin: false, plan: "premium" } : FREE_PLAN;
                }),
            }) as never;

        await expect(
            resolveBackgroundModel(planOf("collaborator"), "owner", "google/gemini-2.5-flash-lite", {
                ...PERSONAL,
                planUserId: "owner",
                sharedWithCaller: "collaborator",
            }),
        ).resolves.toBeUndefined();
        await expect(
            resolveBackgroundModel(planOf("owner"), "owner", "google/gemini-2.5-flash-lite", {
                ...PERSONAL,
                planUserId: "owner",
                sharedWithCaller: "collaborator",
            }),
        ).resolves.toMatchObject({
            billedUserId: "owner",
            model: paid,
        });
    });
});

describe("getUtilityModelForUser", () => {
    it("answers an unreadable rules read as a BAD_REQUEST with its own message", async () => {
        await expect(getUtilityModelForUser(ctxOf(failing), async () => new Response("{}"), { space: PERSONAL, userId: "u1" })).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE,
        });
    });

    it("answers rules that allow no model as a BAD_REQUEST", async () => {
        await expect(
            getUtilityModelForUser(
                ctxOf(() => prefs({ modelFilterRules: { allowedModels: ["no/such-model"] } })),
                async () => new Response("{}"),
                { space: PERSONAL, userId: "u1" },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("None of the background models") });
    });
});

describe("getUtilityModelForUser for a collaborator on the owner's thread", () => {
    it("applies the owner's filter rules but meters and grades the caller", async () => {
        const runQuery = vi.fn(async (reference: unknown, args: { userId: string }) => {
            if (String(reference).includes(PLAN_REF) || JSON.stringify(reference).includes(PLAN_REF)) {
                return args.userId === "collaborator" ? { isAdmin: false, plan: "premium" } : FREE_PLAN;
            }

            return prefs(args.userId === "owner" ? { modelFilterRules: { allowedModels: ["anthropic/claude-haiku-4.5"] } } : {});
        });
        const model = await getUtilityModelForUser({ runQuery } as never, async () => new Response("{}"), {
            filterUserId: "owner",
            space: PERSONAL,
            userId: "collaborator",
        });

        expect((model as unknown as { config: { modelId: string; userId: string } }).config).toMatchObject({
            modelId: "anthropic/claude-haiku-4.5",
            userId: "collaborator",
        });
        // The person's sensitive-term read (the model is masked for the caller) is its own read, not a filter-rules read.
        expect(
            runQuery.mock.calls
                .filter(([reference]) => !String(reference).includes(PLAN_REF) && !JSON.stringify(reference).includes(PLAN_REF))
                .filter(([reference]) => !JSON.stringify(reference).includes(TERMS_REF) && !String(reference).includes(TERMS_REF))
                .map(([, args]) => (args as { userId: string }).userId),
        ).toEqual(["collaborator", "owner"]);
        expect(
            runQuery.mock.calls
                .filter(([reference]) => String(reference).includes(PLAN_REF) || JSON.stringify(reference).includes(PLAN_REF))
                .map(([, args]) => (args as { userId: string }).userId),
        ).toEqual(["collaborator", "collaborator"]);
    });

    const withRules = (rules: Record<string, object>) =>
        ({
            runQuery: vi.fn(async (reference: unknown, args: { userId: string }) =>
                JSON.stringify(reference).includes(PLAN_REF) ? { isAdmin: false, plan: "premium" } : prefs({ modelFilterRules: rules[args.userId] ?? {} }),
            ),
        }) as never;

    const idOf = (model: unknown) => (model as { config: { modelId: string } }).config.modelId;

    it("does not use a model the caller forbids although the owner allows it", async () => {
        const owner = { allowedModels: ["openai/gpt-4.1-mini", "anthropic/claude-haiku-4.5"] };
        const gateway = async () => new Response("{}");
        const alone = await getUtilityModelForUser(withRules({ owner }), gateway, { filterUserId: "owner", space: PERSONAL, userId: "collaborator" });
        const model = await getUtilityModelForUser(withRules({ collaborator: { blockedModels: ["openai/gpt-4.1-mini"] }, owner }), gateway, {
            filterUserId: "owner",
            space: PERSONAL,
            userId: "collaborator",
        });

        expect(idOf(alone)).toBe("openai/gpt-4.1-mini");
        expect(idOf(model)).toBe("anthropic/claude-haiku-4.5");
    });

    it("answers a BAD_REQUEST when no model satisfies both users", async () => {
        await expect(
            getUtilityModelForUser(
                withRules({ collaborator: { allowedModels: ["openai/gpt-4.1-mini"] }, owner: { allowedModels: ["anthropic/claude-haiku-4.5"] } }),
                async () => new Response("{}"),
                { filterUserId: "owner", space: PERSONAL, userId: "collaborator" },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
});

describe("ModelFilterRulesUnavailableError", () => {
    it("reads as a settings problem, not as a refusal by the rules", () => {
        const error = new ModelFilterRulesUnavailableError();

        expect(error).toBeInstanceOf(NoAllowedUtilityModelError);
        expect(error.message).toBe("Your model settings could not be read; try again.");
    });
});
