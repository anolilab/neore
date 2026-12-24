/**
 * A case needs the user's model filter rules only for its judge: with the judge off, an unreadable rules read must
 * not error the case or drop the results of its deterministic checks.
 */
import { lunoraTest } from "@lunora/testing";
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { v } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { internalAction } from "../_generated/server";
import schema from "../schema";
import { runEvalCase } from "./execute";

const { knowledgeSearch, loadModelFilterRules, registry, runHeadlessAgent } = vi.hoisted(() => {
    return { knowledgeSearch: vi.fn(), loadModelFilterRules: vi.fn(), registry: new Map<string, unknown>(), runHeadlessAgent: vi.fn() };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../chat/lib/model-filter-rules", () => {
    return { loadModelFilterRules };
});
vi.mock("../chat/lib/headless-run", () => {
    return { runHeadlessAgent };
});
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => async () => new Response("{}") };
});
vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getMemberByOrganizationAndUser: async () => {
            return { role: "member" };
        },
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId };
        },
    };
});

const USER = "user-a";

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "evals_internal", await import("./internal"));
    // The knowledge search is recorded, not run: what an eval case hands it is what the test reads.
    registerModule(registry, "knowledge_retrieve", {
        search: internalAction
            .input({ fileIds: v.optional(v.array(v.string())), organizationId: v.optional(v.string()), query: v.string(), userId: v.string() })
            .output(v.array(v.any()))
            .action(async ({ args }) => {
                knowledgeSearch(args);

                return [];
            }),
    });
});

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    knowledgeSearch.mockReset();
    loadModelFilterRules.mockReset();
    runHeadlessAgent.mockReset();
});

const seed = async (judgeEnabled: boolean, options: { knowledge?: boolean; organizationId?: string } = {}): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const datasetId = await ctx.db.insert("evalDatasets", {
            caseCount: 0,
            createdAt: 1,
            judgeEnabled,
            kind: "agent",
            name: "Dataset",
            updatedAt: 1,
            userId: USER,
        });
        const caseId = await ctx.db.insert("evalCases", {
            checks: [{ kind: "contains", value: "x" }],
            createdAt: 1,
            datasetId,
            expectedSources: [],
            input: "Question",
            source: "manual",
            updatedAt: 1,
            userId: USER,
        });

        return await ctx.db.insert("evalRuns", {
            caseIds: [caseId],
            costCapMicrodollars: 1_000_000,
            costMicrodollars: 0,
            createdAt: 1,
            datasetId,
            datasetKind: options.knowledge ? "rag" : "agent",
            judgeEnabled,
            nextIndex: 0,
            ...(options.organizationId && { organizationId: options.organizationId }),
            status: "running",
            target: options.knowledge ? { fileIds: [], kind: "knowledge" } : { kind: "model", model: DEFAULT_CHAT_MODEL },
            tokenBudget: 200_000,
            updatedAt: 1,
            userId: USER,
        });
    });

const resultOf = async (): Promise<string> => await harness.run(async (ctx: any) => JSON.stringify(await ctx.db.query("evalResults").collect()));

describe("runEvalCase when the model filter rules cannot be read", () => {
    it("scores a case by its checks when the judge is off", async () => {
        loadModelFilterRules.mockRejectedValue(new Error("rules unavailable"));
        runHeadlessAgent.mockResolvedValue({ text: "x marks the spot", threadId: "t1", totalTokens: 10 });
        const runId = await seed(false);

        await harness.action(async (ctx: any) => await ctx.runAction(runEvalCase, { index: 0, runId }));

        const result = await resultOf();

        expect(loadModelFilterRules).not.toHaveBeenCalled();
        expect(result).toContain('"status":"scored"');
        expect(result).not.toContain("judge model could not be reached");
    });
});

describe("runEvalCase when the organization's policy refuses the judge's model", () => {
    it("says so, not that the judge could not be reached", async () => {
        const { OrganizationModelPolicyError } = await import("../chat/lib/policy-space");

        loadModelFilterRules.mockRejectedValue(new OrganizationModelPolicyError());
        runHeadlessAgent.mockResolvedValue({ text: "x marks the spot", threadId: "t1", totalTokens: 10 });
        const runId = await seed(true);

        await harness.action(async (ctx: any) => await ctx.runAction(runEvalCase, { index: 0, runId }));

        const result = await resultOf();

        expect(result).toContain("organization");
        expect(result).not.toContain("judge model could not be reached");
    });
});

const EVAL_SOURCE = /^eval:/u;

describe("an eval case's agent run", () => {
    it("names the eval as its chain's source, so a sub-agent it starts refuses an `ask` tool instead of waiting", async () => {
        runHeadlessAgent.mockResolvedValue({ text: "x marks the spot", threadId: "t1", totalTokens: 10 });
        const runId = await seed(false);

        await harness.action(async (ctx: any) => await ctx.runAction(runEvalCase, { index: 0, runId }));

        expect(runHeadlessAgent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ chainSource: expect.stringMatching(EVAL_SOURCE) }));
    });
});

describe("an eval case on a knowledge target", () => {
    const runCase = async (options: { organizationId?: string }) => {
        runHeadlessAgent.mockResolvedValue({ text: "x marks the spot", threadId: "t1", totalTokens: 10 });
        const runId = await seed(false, { knowledge: true, ...options });

        await harness.action(async (ctx: any) => await ctx.runAction(runEvalCase, { index: 0, runId }));
    };

    it("searches in the organization the eval ran in, so its model list decides the embedding and the rerank", async () => {
        await runCase({ organizationId: "org-1" });

        expect(knowledgeSearch).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org-1", userId: USER }));
    });

    it("names no organization for a personal eval", async () => {
        await runCase({});

        expect(knowledgeSearch).toHaveBeenCalledOnce();
        expect(knowledgeSearch.mock.calls[0]?.[0]).not.toHaveProperty("organizationId");
    });
});
