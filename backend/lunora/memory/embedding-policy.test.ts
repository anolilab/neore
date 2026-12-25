/**
 * The memory writers that embed a fact: the facts of an extraction or an import, and the re-embed of a row whose wording
 * changed. Each leaves the row to keyword search (no vector) when the owner's rules refuse the embedding model or the organization
 * of the run does not list it, and a revision hands its run's organization to the re-embed job.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { sha256Hex } from "../lib/crypto";
import schema from "../schema";
import { embedMemoryFacts } from "./dedup";
import { regenerateMemoryEmbedding } from "./extract";
import { reviseExtractedMemory } from "./functions";

const { embedMany, loadRules, organizationList, registry, RulesUnavailableError } = vi.hoisted(() => {
    return {
        embedMany: vi.fn(),
        loadRules: vi.fn(),
        organizationList: vi.fn(),
        registry: new Map<string, unknown>(),
        RulesUnavailableError: class RulesUnavailable extends Error {},
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: loadRules,
        ModelFilterRulesUnavailableError: RulesUnavailableError,
        readOrganizationModelList: organizationList,
    };
});
vi.mock("../chat/lib/gateway-embedding-model", () => {
    return {
        createGatewayEmbeddingModel: () => {
            return {};
        },
        embeddingModelAllowed: () => true,
    };
});
vi.mock("../agent/client/search", () => {
    return { embedMany };
});
vi.mock("../lib/services", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/services")>()), gatewayFetch: () => async () => new Response("{}") };
});

const USER = "user-a";
const ORG = "org-a";
const PROVIDERS_WITHOUT_CLOUDFLARE = { kind: "list", providers: ["openai"] };
const ONLY_THE_RERANKER = { allowed: ["bge-reranker-base"], kind: "list" };
const WITH_THE_EMBEDDER = { allowed: ["openai/gpt-5", "bge-m3"], kind: "list", providers: ["cloudflare"] };

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "memory_functions", await import("./functions"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    embedMany.mockResolvedValue({ embeddings: [[1, 0, 0]] });
    loadRules.mockResolvedValue({});
    vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
    harness.close();
    vi.resetAllMocks();
});

describe(embedMemoryFacts, () => {
    const facts = ["likes tea", "lives in Berlin"];
    const embed = async (space?: { organizationId: string | null; organizationUnknown?: true }) =>
        await embedMemoryFacts({} as never, USER, {}, facts, "[test]", undefined, space);

    it("embeds a personal run's facts and reads no policy", async () => {
        embedMany.mockResolvedValue({ embeddings: [[1], [2]] });

        expect(await embed()).toEqual([[1], [2]]);
        expect(organizationList).not.toHaveBeenCalled();
    });

    it("returns a null per fact, so dedup compares words, when the organization lists no cloudflare provider", async () => {
        organizationList.mockResolvedValue(PROVIDERS_WITHOUT_CLOUDFLARE);

        expect(await embed({ organizationId: ORG })).toEqual([null, null]);
        expect(embedMany).not.toHaveBeenCalled();
    });

    it("applies the model list on its own: the reranker alone does not open the embedder, bge-m3 does", async () => {
        organizationList.mockResolvedValue(ONLY_THE_RERANKER);
        expect(await embed({ organizationId: ORG })).toEqual([null, null]);
        expect(embedMany).not.toHaveBeenCalled();

        organizationList.mockResolvedValue(WITH_THE_EMBEDDER);
        embedMany.mockResolvedValue({ embeddings: [[1], [2]] });
        expect(await embed({ organizationId: ORG })).toEqual([[1], [2]]);
    });

    it("fails closed when the policy cannot be read, or the space could not be placed", async () => {
        organizationList.mockRejectedValue(new Error("policy read failed"));
        expect(await embed({ organizationId: ORG })).toEqual([null, null]);

        expect(await embed({ organizationId: null, organizationUnknown: true })).toEqual([null, null]);
        expect(embedMany).not.toHaveBeenCalled();
    });
});

describe("regenerateMemoryEmbedding", () => {
    const seedRow = async (): Promise<string> =>
        await harness.run(
            async (ctx: any) => await ctx.db.insert("memories", { memory: "likes tea", source: "auto", type: "preference", updatedAt: 1, userId: USER }),
        );
    const regenerate = async (organizationId?: string, policyUserId?: string) => {
        const memoryId = await seedRow();

        await harness.action(
            async (ctx: any) =>
                await ctx.runAction(regenerateMemoryEmbedding, {
                    memoryId,
                    ...(organizationId && { organizationId }),
                    ...(policyUserId && { policyUserId }),
                    userId: USER,
                }),
        );
    };

    it("embeds a personal row's new wording and reads no policy", async () => {
        await regenerate();

        expect(embedMany).toHaveBeenCalledTimes(1);
        expect(organizationList).not.toHaveBeenCalled();
    });

    it("leaves the row to keyword search when the run's organization does not list the embedding model", async () => {
        organizationList.mockResolvedValue(PROVIDERS_WITHOUT_CLOUDFLARE);
        await regenerate(ORG);

        expect(embedMany).not.toHaveBeenCalled();

        organizationList.mockResolvedValue(ONLY_THE_RERANKER);
        await regenerate(ORG);
        expect(embedMany).not.toHaveBeenCalled();
    });

    it("reads the policy for the chat owner's membership, as the fresh fact was judged", async () => {
        organizationList.mockResolvedValue(WITH_THE_EMBEDDER);
        await regenerate(ORG, "chat-owner");

        expect(organizationList).toHaveBeenCalledWith(expect.anything(), { organizationId: ORG, policyUserId: "chat-owner" }, USER);
    });

    describe("with no organization handed over: the chat the memory was learned in decides", () => {
        const regenerateFromChat = async (thread: Record<string, unknown> | null) => {
            const threadId = thread
                ? await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", updatedAt: 1, userId: USER, ...thread }))
                : undefined;
            const memoryId = await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("memories", { memory: "likes tea", source: "auto", threadId, type: "preference", updatedAt: 1, userId: USER }),
            );

            await harness.action(async (ctx: any) => await ctx.runAction(regenerateMemoryEmbedding, { memoryId, userId: USER }));
        };

        it("holds a row learned in an organization chat to that organization's list, judged by the owner's membership", async () => {
            organizationList.mockResolvedValue(PROVIDERS_WITHOUT_CLOUDFLARE);
            await regenerateFromChat({ organizationId: ORG });

            expect(embedMany).not.toHaveBeenCalled();
            expect(organizationList).toHaveBeenCalledWith(expect.anything(), { organizationId: ORG, policyUserId: USER }, USER);

            organizationList.mockResolvedValue(WITH_THE_EMBEDDER);
            await regenerateFromChat({ organizationId: ORG });

            expect(embedMany).toHaveBeenCalledTimes(1);
        });

        it("fails the job for a retry when the organization's policy cannot be read", async () => {
            organizationList.mockRejectedValue(new Error("policy read failed"));

            await expect(regenerateFromChat({ organizationId: ORG })).rejects.toThrow("could not be read");
            expect(embedMany).not.toHaveBeenCalled();
        });

        it("holds a row that names its organization to that organization's list, whatever its chat (or none) says", async () => {
            const regenerateStamped = async (extra: Record<string, unknown>) => {
                const memoryId = await harness.run(
                    async (ctx: any) =>
                        await ctx.db.insert("memories", {
                            memory: "likes tea",
                            organizationId: ORG,
                            source: "auto",
                            type: "preference",
                            updatedAt: 1,
                            userId: USER,
                            ...extra,
                        }),
                );

                await harness.action(async (ctx: any) => await ctx.runAction(regenerateMemoryEmbedding, { memoryId, userId: USER }));
            };
            const personalChat = await harness.run(
                async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", updatedAt: 1, userId: USER }),
            );

            organizationList.mockResolvedValue(PROVIDERS_WITHOUT_CLOUDFLARE);
            await regenerateStamped({});
            await regenerateStamped({ threadId: personalChat });

            expect(embedMany).not.toHaveBeenCalled();
            expect(organizationList).toHaveBeenCalledWith(expect.anything(), { organizationId: ORG, policyUserId: USER }, USER);

            organizationList.mockResolvedValue(WITH_THE_EMBEDDER);
            await regenerateStamped({});

            expect(embedMany).toHaveBeenCalledTimes(1);
        });

        it("embeds a row learned in a personal chat, or one whose chat is gone, reading no policy", async () => {
            await regenerateFromChat({});
            await regenerateFromChat(null);

            expect(embedMany).toHaveBeenCalledTimes(2);
            expect(organizationList).not.toHaveBeenCalled();
        });
    });

    describe("bound to the wording it was queued for", () => {
        const regenerateFor = async (wording: string, text = "likes tea") => {
            const memoryId = await harness.run(
                async (ctx: any) => await ctx.db.insert("memories", { memory: text, source: "auto", type: "preference", updatedAt: 1, userId: USER }),
            );

            await harness.action(
                async (ctx: any) =>
                    await ctx.runAction(regenerateMemoryEmbedding, { memoryId, organizationId: ORG, userId: USER, wording: await sha256Hex(wording) }),
            );
        };

        it("embeds a row that still reads as the wording the job covers", async () => {
            organizationList.mockResolvedValue(WITH_THE_EMBEDDER);
            await regenerateFor("likes tea");

            expect(embedMany).toHaveBeenCalledTimes(1);
        });

        it("leaves a row reworded since to the job queued for that wording: nothing is read or sent for it", async () => {
            organizationList.mockResolvedValue(WITH_THE_EMBEDDER);
            await regenerateFor("likes tea", "likes green tea, said in another organization");

            expect(organizationList).not.toHaveBeenCalled();
            expect(embedMany).not.toHaveBeenCalled();
        });
    });

    describe("when the policy cannot be read", () => {
        it("fails the job for the scheduler to retry, and not for a refusal or a superseded wording", async () => {
            organizationList.mockRejectedValue(new Error("policy read failed"));
            await expect(regenerate(ORG)).rejects.toThrow("could not be read");
            expect(embedMany).not.toHaveBeenCalled();

            organizationList.mockResolvedValue(PROVIDERS_WITHOUT_CLOUDFLARE);
            await expect(regenerate(ORG)).resolves.toBeUndefined();
        });
    });

    it("fails the job for the scheduler to retry when the owner's own model rules cannot be read", async () => {
        loadRules.mockRejectedValue(new RulesUnavailableError("rules read failed"));

        await expect(regenerate(ORG)).rejects.toThrow("rules read failed");
        expect(embedMany).not.toHaveBeenCalled();
    });

    it("embeds when the organization lists bge-m3 and cloudflare", async () => {
        organizationList.mockResolvedValue(WITH_THE_EMBEDDER);
        await regenerate(ORG);

        expect(embedMany).toHaveBeenCalledTimes(1);
    });
});

describe("a revision's re-embed", () => {
    const revise = async (organizationId?: string, policyUserId?: string) => {
        const memoryId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("memories", {
                    confidence: 0.5,
                    lastConfirmedAt: 1,
                    memory: "likes tea",
                    // A revision reaches only a row of its own run's organization.
                    ...(organizationId && { organizationId }),
                    source: "auto",
                    type: "preference",
                    updatedAt: 1,
                    userId: USER,
                }),
        );
        const applied = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(
                    reviseExtractedMemory as never,
                    {
                        base: "likes tea",
                        confidence: 0.9,
                        lastConfirmedAt: 2,
                        memory: "likes green tea",
                        memoryId,
                        ...(organizationId && { organizationId }),
                        ...(policyUserId && { policyUserId }),
                        userId: USER,
                    } as never,
                ),
        );

        expect(applied).toBe(true);

        return harness.scheduler.list().filter((job) => job.functionPath?.includes("regenerateMemoryEmbedding") === true);
    };

    it("hands the run's organization and its policy user to the re-embed job", async () => {
        const [withOrganization] = await revise(ORG, "chat-owner");

        expect(withOrganization?.args).toMatchObject({ organizationId: ORG, policyUserId: "chat-owner", userId: USER });
    });

    it("covers the wording the revision left: a digest of the new text", async () => {
        const [job] = await revise(ORG, "chat-owner");

        expect(job?.args).toMatchObject({ wording: await sha256Hex("likes green tea") });
    });

    it("covers the wording of a personal write too, so no job sends a text another write queued permission for", async () => {
        const [job] = await revise();

        expect(job?.args).toMatchObject({ wording: await sha256Hex("likes green tea") });
    });

    it("schedules a re-embed with no organization for a personal run", async () => {
        const [personal] = await revise();

        expect(personal?.args).not.toHaveProperty("organizationId");
        expect(personal?.args).not.toHaveProperty("policyUserId");
    });
});
