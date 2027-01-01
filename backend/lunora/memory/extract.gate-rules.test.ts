/**
 * The gate's classifier fails OPEN, and reading the user's model filter rules is part of that call: an unreadable
 * read must not crash the extraction (no gate log, exchange never marked processed), it extracts anyway and the
 * extraction itself then skips for lack of an allowed model.
 */
/* eslint-disable max-classes-per-file -- `Refusal` and `RulesUnreadable` are small stand-ins for the errors the module under test raises */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { extractMemories } from "./extract";

const { generateText, loadModelFilterRules, ModelFilterRulesUnavailableError, NoAllowedUtilityModelError, registry } = vi.hoisted(() => {
    class Refusal extends Error {}
    class RulesUnreadable extends Refusal {}

    return {
        generateText: vi.fn(),
        loadModelFilterRules: vi.fn(),
        ModelFilterRulesUnavailableError: RulesUnreadable,
        NoAllowedUtilityModelError: Refusal,
        registry: new Map<string, unknown>(),
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});
// The thread's space is not what these tests are about: a personal one, so no organization's model list is read.
vi.mock("../chat/lib/policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        jobPolicySpace: async () => {
            return { organizationId: null };
        },
        threadPolicySpace: async () => {
            return { organizationId: null };
        },
    };
});
vi.mock("../chat/lib/model-filter-rules", () => {
    return { loadModelFilterRules, ModelFilterRulesUnavailableError };
});
vi.mock("../lib/utility-model", () => {
    return {
        getUtilityModel: async () => {
            return {};
        },
        NoAllowedUtilityModelError,
    };
});
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => async () => new Response("{}") };
});

const USER = "user-a";
// First person, but no explicit disclosure pattern: the heuristic is unsure and asks the classifier.
const MESSAGE = "I wonder whether we could restructure the importer a little differently this time around";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

beforeAll(async () => {
    registerModule(registry, "chat_sensitive_terms_store", await import("../chat/sensitive-terms-store"));
    registerModule(registry, "memory_functions", await import("./functions"));
    registerModule(registry, "lib_action_cache", await import("../lib/action-cache"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    threadId = await harness.run(async (ctx: any) => {
        await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: USER });

        return await ctx.db.insert("threads", { status: "regular", title: "Intro", updatedAt: Date.now(), userId: USER });
    });
});

afterEach(() => {
    harness.close();
    generateText.mockReset();
    loadModelFilterRules.mockReset();
});

describe("extractMemories with an empty quotable prompt", () => {
    const runWith = async (extra: Record<string, unknown>) =>
        await harness.action(
            async (ctx: any) =>
                await ctx.runAction(extractMemories, {
                    assistantResponse: "Sure, here is one way.",
                    quotablePrompt: "",
                    threadId,
                    userId: USER,
                    userMessage: MESSAGE,
                    ...extra,
                }),
        );

    it("runs no gate, classifier or model call when no typed steer is left", async () => {
        loadModelFilterRules.mockResolvedValue({});
        generateText.mockResolvedValue({ output: { facts: [], remember: true } });

        await expect(runWith({})).resolves.toStrictEqual({ asked: false, facts: [], refused: 0, refusedAsked: [] });

        expect(loadModelFilterRules).not.toHaveBeenCalled();
        expect(generateText).not.toHaveBeenCalled();

        const { page } = await harness.run(async (ctx: any) => await ctx.db.actionCache.findMany({}));

        expect(page.filter((row: any) => row.name === "memory.processedExchange")).toHaveLength(0);
    });

    it("still reads a typed steer: the gate and the model run on its text", async () => {
        const steer = "Actually I am vegetarian, please remember that about me";

        loadModelFilterRules.mockResolvedValue({});
        generateText.mockResolvedValue({ output: { facts: [], remember: true } });

        await runWith({ steeredFrom: 0, steers: [{ at: 100, from: 0 }], userMessage: steer });

        expect(loadModelFilterRules).toHaveBeenCalled();
        expect(generateText).toHaveBeenCalled();
        expect(generateText.mock.calls.some(([call]) => JSON.stringify(call).includes(steer))).toBe(true);
    });
});

describe("extractMemories with a privacy marker in a part the extractor does not read", () => {
    const TYPED = "Actually I am vegetarian, please remember that about me";

    const run = async (extra: Record<string, unknown>) => {
        loadModelFilterRules.mockResolvedValue({});
        generateText.mockResolvedValue({ output: { facts: [{ memory: "User is vegetarian", type: "identity" }], remember: true } });

        await harness.action(async (ctx: any) => await ctx.runAction(extractMemories, { assistantResponse: "Noted.", threadId, userId: USER, ...extra }));

        const { page } = await harness.run(async (ctx: any) => await ctx.db.memories.findMany({}));

        return page as unknown[];
    };

    it("skips the turn when a prompt that is not quotable holds the marker and a typed steer follows", async () => {
        const prompt = "Forwarded draft [private] about my plans";

        const stored = await run({
            quotablePrompt: "",
            steeredFrom: prompt.length + 2,
            steers: [{ at: 100, from: prompt.length + 2 }],
            userMessage: `${prompt}\n\n${TYPED}`,
        });

        expect(stored).toHaveLength(0);
        expect(loadModelFilterRules).not.toHaveBeenCalled();
        expect(generateText).not.toHaveBeenCalled();
    });

    it("skips the turn when a steer the owner did not type holds the marker", async () => {
        const prompt = "Plan my week";

        const stored = await run({
            quotablePrompt: prompt,
            steeredFrom: prompt.length + 2,
            steers: [
                { at: 100, from: prompt.length + 2, notTyped: true },
                { at: 200, from: prompt.length + 2 + "🔒 do not keep this".length + 2 },
            ],
            userMessage: `${prompt}\n\n🔒 do not keep this\n\n${TYPED}`,
        });

        expect(stored).toHaveLength(0);
        expect(loadModelFilterRules).not.toHaveBeenCalled();
        expect(generateText).not.toHaveBeenCalled();
    });

    it("skips the turn when a typed steer holds the marker", async () => {
        const prompt = "Plan my week";

        const stored = await run({
            quotablePrompt: prompt,
            steeredFrom: prompt.length + 2,
            steers: [{ at: 100, from: prompt.length + 2 }],
            userMessage: `${prompt}\n\n${TYPED} [no-memory]`,
        });

        expect(stored).toHaveLength(0);
        expect(loadModelFilterRules).not.toHaveBeenCalled();
        expect(generateText).not.toHaveBeenCalled();
    });
});

describe("extractMemories when the model filter rules cannot be read", () => {
    it("does not crash: the classifier fails open and the extraction skips quietly", async () => {
        loadModelFilterRules.mockRejectedValue(new NoAllowedUtilityModelError());

        await expect(
            harness.action(
                async (ctx: any) =>
                    await ctx.runAction(extractMemories, {
                        assistantResponse: "Sure, here is one way.",
                        quotablePrompt: MESSAGE,
                        threadId,
                        userId: USER,
                        userMessage: MESSAGE,
                    }),
            ),
        ).resolves.toStrictEqual({ asked: false, facts: [], refused: 0, refusedAsked: [] });

        expect(loadModelFilterRules).toHaveBeenCalled();
        expect(generateText).not.toHaveBeenCalled();
    });

    const run = async () =>
        await harness.action(
            async (ctx: any) =>
                await ctx.runAction(extractMemories, {
                    assistantResponse: "Sure, here is one way.",
                    quotablePrompt: MESSAGE,
                    threadId,
                    userId: USER,
                    userMessage: MESSAGE,
                }),
        );
    const processedRows = async () => {
        const { page } = await harness.run(async (ctx: any) => await ctx.db.actionCache.findMany({}));

        return page.filter((row: any) => row.name === "memory.processedExchange");
    };

    it("leaves the exchange unmarked when the rules were unreadable, so a retry can extract it", async () => {
        loadModelFilterRules.mockRejectedValue(new ModelFilterRulesUnavailableError());
        await run();
        expect(await processedRows()).toHaveLength(0);

        loadModelFilterRules.mockResolvedValue({});
        generateText.mockResolvedValue({ output: { facts: [], remember: true } });
        await run();
        expect(generateText).toHaveBeenCalled();
    });

    it("leaves a marker a concurrent attempt refreshed, when this attempt's rules read fails", async () => {
        loadModelFilterRules.mockImplementation(async () => {
            // Another attempt for the same exchange refreshes the marker while this one is still reading the rules.
            await harness.run(async (ctx: any) => {
                const { page } = await ctx.db.actionCache.findMany({});

                for (const row of page) {
                    if (row.name === "memory.processedExchange") {
                        await ctx.db.patch("actionCache", row._id, { value: { attempt: "another-attempt", reason: "heuristic" } });
                    }
                }
            });

            throw new ModelFilterRulesUnavailableError();
        });
        await run();

        const rows = await processedRows();

        expect(rows).toHaveLength(1);
        expect(rows[0].value.attempt).toBe("another-attempt");
    });

    it("keeps the exchange processed when the rules allow no model", async () => {
        loadModelFilterRules.mockRejectedValue(new NoAllowedUtilityModelError());
        await run();
        expect(await processedRows()).toHaveLength(1);
    });
});
