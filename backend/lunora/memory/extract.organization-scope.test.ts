/**
 * Extraction and the organization of a memory: a fact learned in a chat of an organization is stamped with it, and a fact only
 * matches (confirms, revises, supersedes) the rows of its own organization, so an organization's chat never touches a personal row or
 * another organization's, and a personal chat never touches an organization's. The extractor's prompt holds only those rows.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { extractMemories } from "./extract";

const { embedMany, generateText, registry, space } = vi.hoisted(() => {
    return {
        embedMany: vi.fn(),
        generateText: vi.fn(),
        registry: new Map<string, unknown>(),
        /** The space the chat's job resolves: an organization, or `null` for a personal chat. `real`: the job's own resolution runs instead. */
        space: { current: null as string | null, real: false },
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});
vi.mock("../chat/lib/policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        jobPolicySpace: async (...args: Parameters<(typeof import("../chat/lib/policy-space"))["jobPolicySpace"]>) => {
            if (!space.real) {
                return { organizationId: space.current };
            }

            const original = await importOriginal<typeof import("../chat/lib/policy-space")>();

            return await original.jobPolicySpace(...args);
        },
    };
});
vi.mock("../chat/lib/model-filter-rules", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        loadModelFilterRules: async () => {
            return {};
        },
        readOrganizationModelList: async () => {
            return { kind: "none" };
        },
    };
});
vi.mock("../lib/utility-model", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        getUtilityModel: async () => {
            return {};
        },
    };
});
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => async () => new Response("{}") };
});
vi.mock("../agent/client/search", () => {
    return { embedMany };
});

const USER = "user-a";
const ORG_A = "org-a";
const ORG_B = "org-b";
const FACT = "The user owns a blue vase from Lisbon";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

beforeAll(async () => {
    registerModule(registry, "chat_sensitive_terms_store", await import("../chat/sensitive-terms-store"));
    registerModule(registry, "memory_functions", await import("./functions"));
    registerModule(registry, "lib_action_cache", await import("../lib/action-cache"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    space.current = null;
    space.real = false;
    embedMany.mockRejectedValue(new Error("no embeddings here"));
    generateText.mockResolvedValue({ output: { facts: [{ confidence: 90, importance: 80, memory: FACT, quote: "blue vase in Lisbon", type: "activity" }] } });

    threadId = await harness.run(async (ctx: any) => {
        await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: USER });

        // The person belongs to both organizations, as a fact is filed only under one they belong to.
        for (const organizationId of [ORG_A, ORG_B]) {
            await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: USER });
        }

        return await ctx.db.insert("threads", { status: "active", title: "Vases", updatedAt: Date.now(), userId: USER });
    });
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
    embedMany.mockReset();
    generateText.mockReset();
});

const extract = async () =>
    await harness.action(
        async (ctx: any) =>
            await ctx.runAction(extractMemories, {
                assistantResponse: "A lovely vase.",
                quotablePrompt: "I bought a blue vase in Lisbon, please remember that about me",
                threadId,
                userId: USER,
                userMessage: "I bought a blue vase in Lisbon, please remember that about me",
            }),
    );

const insert = async (memory: string, extra: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("memories", { lastConfirmedAt: 1, memory, source: "auto", type: "activity", updatedAt: 1, userId: USER, ...extra }),
    );

const rows = async (): Promise<{ _id: string; lastConfirmedAt: number; memory: string; organizationId?: string }[]> =>
    (await harness.run(async (ctx: any) => await ctx.db.query("memories").collect())) as never;

/** Each stored memory's text with its organization. */
const textsWithOrganizations = async (): Promise<(string | undefined)[][]> => {
    const stored = await rows();

    return stored.map((row) => [row.memory, row.organizationId]);
};

describe("what an extraction stamps", () => {
    it("stamps the organization of the chat's space on a new memory", async () => {
        space.current = ORG_A;

        await extract();

        expect(await textsWithOrganizations()).toEqual([[FACT, ORG_A]]);
    });

    it("leaves a memory learned in a personal chat unstamped", async () => {
        await extract();

        expect(await textsWithOrganizations()).toEqual([[FACT, undefined]]);
    });
});

describe("which organization a fact is stamped with", () => {
    const extractIn = async (startedIn: string | undefined, unknown = false) =>
        await harness.action(
            async (ctx: any) =>
                await ctx.runAction(extractMemories, {
                    assistantResponse: "A lovely vase.",
                    ...(startedIn && { organizationId: startedIn }),
                    ...(unknown && { sessionOrganizationUnknown: true }),
                    quotablePrompt: "I bought a blue vase in Lisbon, please remember that about me",
                    threadId,
                    userId: USER,
                    userMessage: "I bought a blue vase in Lisbon, please remember that about me",
                }),
        );

    beforeEach(() => {
        space.real = true;
    });

    it("stamps the organization the run started in when the chat is filed in none", async () => {
        await extractIn(ORG_A);

        expect(await textsWithOrganizations()).toEqual([[FACT, ORG_A]]);
    });

    it("stamps the chat's own organization, whatever organization the run started in", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { organizationId: ORG_B }));
        await extractIn(ORG_A);

        expect(await textsWithOrganizations()).toEqual([[FACT, ORG_B]]);
    });

    it("stamps nothing for a personal run in a chat filed in no organization", async () => {
        await extractIn(undefined);

        expect(await textsWithOrganizations()).toEqual([[FACT, undefined]]);
    });

    it("learns nothing when the run's organization cannot be told and the chat is filed in none", async () => {
        await extractIn(undefined, true);

        expect(await textsWithOrganizations()).toEqual([]);
        expect(generateText).not.toHaveBeenCalled();
    });

    it("still learns in a chat that names its own organization, whatever the run could confirm", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { organizationId: ORG_B }));
        await extractIn(undefined, true);

        expect(await textsWithOrganizations()).toEqual([[FACT, ORG_B]]);
    });
});

describe("who a fact may be filed for", () => {
    it("learns nothing for a person who is not a member of the chat's organization, and leaves the turn extractable", async () => {
        space.current = "org-left";

        await extract();

        expect(await textsWithOrganizations()).toEqual([]);

        // The membership comes back (or was only unreadable): the same turn learns it.
        await harness.run(async (ctx: any) => await ctx.db.insert("member", { createdAt: 0, organizationId: "org-left", role: "member", userId: USER }));
        await extract();

        expect(await textsWithOrganizations()).toEqual([[FACT, "org-left"]]);
    });

    it("learns nothing for a person who left, however the chat reached the job", async () => {
        space.current = ORG_A;

        await harness.run(async (ctx: any) => {
            const member = await ctx.db.member.findFirst({ where: { organizationId: ORG_A, userId: USER } });

            await ctx.db.delete("member", member._id);
        });
        await extract();

        expect(await textsWithOrganizations()).toEqual([]);
    });
});

describe("what an extraction matches", () => {
    it("saves an organization chat's fact beside a personal row of the same text, which it never confirms", async () => {
        space.current = ORG_A;

        const own = await insert(FACT);

        await extract();

        const stored = await rows();

        expect(stored).toHaveLength(2);
        expect(stored.find((row) => row._id === own)?.lastConfirmedAt).toBe(1);
        expect(stored.filter((row) => row.organizationId === ORG_A)).toHaveLength(1);
    });

    it("saves a personal chat's fact beside an organization's row of the same text, which it never confirms", async () => {
        const acme = await insert(FACT, { organizationId: ORG_A });

        await extract();

        const stored = await rows();

        expect(stored).toHaveLength(2);
        expect(stored.find((row) => row._id === acme)?.lastConfirmedAt).toBe(1);
        expect(stored.filter((row) => row.organizationId === undefined)).toHaveLength(1);
    });

    it("never matches another organization's row", async () => {
        space.current = ORG_A;

        const beta = await insert(FACT, { organizationId: ORG_B });

        await extract();

        const stored = await rows();

        expect(stored).toHaveLength(2);
        expect(stored.find((row) => row._id === beta)?.lastConfirmedAt).toBe(1);
    });

    it("still confirms a row of its own organization instead of adding a twin", async () => {
        const now = 1_800_000_000_000;

        vi.useFakeTimers({ now, toFake: ["Date"] });
        space.current = ORG_A;

        const acme = await insert(FACT, { organizationId: ORG_A });

        await extract();

        const stored = await rows();

        expect(stored).toHaveLength(1);
        expect(stored[0]?._id).toBe(acme);
        expect(stored[0]?.lastConfirmedAt).toBe(now);
    });

    it("shows the extractor only the rows of its own organization", async () => {
        space.current = ORG_A;
        generateText.mockResolvedValue({ output: { facts: [] } });

        await insert("The user keeps bees", { organizationId: ORG_A });
        await insert("The user likes tea");
        await insert("The user plays the cello", { organizationId: ORG_B });
        await extract();

        const prompts = generateText.mock.calls.map(([options]) => `${String(options.prompt)}${String(options.system ?? "")}`).join("\n");

        expect(prompts).toContain("The user keeps bees");
        expect(prompts).not.toContain("The user likes tea");
        expect(prompts).not.toContain("The user plays the cello");
    });
});
