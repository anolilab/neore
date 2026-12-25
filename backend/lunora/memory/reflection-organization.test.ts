/**
 * What an organization owns stays out of the nightly reflection's model call: a memory learned in an organization (it names it, or, saved
 * before that, was learned in a chat filed under one) is not shown to the model, merged or promoted, and its chat's title is not in the
 * digest prompt, whether or not the organization lists models. It still expires and decays like any row. No policy is read.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { loadReflectionInputs, runMemoryReflection } from "./reflection";
import { REFLECTION_LIMITS } from "./reflection-logic";

const { generateText, policyReads, registry } = vi.hoisted(() => {
    return { generateText: vi.fn(), policyReads: [] as string[], registry: new Map<string, unknown>() };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});
vi.mock("../auth/lib/run-settings", async (importOriginal) => {
    const original = await importOriginal<typeof import("../auth/lib/run-settings")>();

    return {
        ...original,
        readRunPolicy: async (...args: Parameters<typeof original.readRunPolicy>) => {
            policyReads.push(String(args[2]));

            return await original.readRunPolicy(...args);
        },
    };
});
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async () => {
            return {};
        },
    };
});
vi.mock("../lib/utility-model", () => {
    return {
        getUtilityModel: async () => {
            return {};
        },
    };
});
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => async () => new Response("{}") };
});

const USER = "user-a";
const ORG = "org-1";
// 03:00 UTC on 2026-09-26: inside the 02:00-06:00 night window.
const NIGHT = Date.UTC(2026, 8, 26, 3, 0);
const LIST = JSON.stringify({ models: { allowed: ["some/model"] }, schemaVersion: 1 });
const NO_LIST = JSON.stringify({ permissionCap: "ask", schemaVersion: 1 });

let harness: ReturnType<typeof lunoraTest>;

const insertThread = async (fields: Record<string, unknown>): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", updatedAt: NIGHT, userId: USER, ...fields }));

const insertMemory = async (memory: string, threadId: string | undefined, fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("memories", {
                lastConfirmedAt: NIGHT - 60_000,
                memory,
                source: "auto",
                type: "identity",
                updatedAt: NIGHT - 60_000,
                userId: USER,
                ...(threadId && { threadId }),
                ...fields,
            }),
    );

const joinOrganization = async (document?: string) =>
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: USER });

        if (document !== undefined) {
            await ctx.db.insert("organizationPolicies", { document, organizationId: ORG, revision: 1, schemaVersion: 1, updatedAt: NIGHT });
        }
    });

const inputs = async () =>
    await harness.run(
        async (ctx: any) =>
            await (
                loadReflectionInputs as unknown as { handler: (ctx: unknown, args: unknown) => Promise<{ memories: any[]; threadTitles: string[] }> }
            ).handler(ctx, {
                now: NIGHT,
                userId: USER,
            }),
    );

const reflect = async () => await harness.action(async (ctx: any) => await ctx.runAction(runMemoryReflection, { userId: USER }));

/** A personal chat and an organization chat, each with a memory learned today. */
const seed = async () => {
    const personal = await insertThread({ title: "Garden plans" });
    const filed = await insertThread({ organizationId: ORG, title: "Acme merger" });

    return {
        filedMemory: await insertMemory("User leads the Acme merger", filed),
        personalMemory: await insertMemory("User grows tomatoes", personal),
    };
};

beforeAll(async () => {
    registerModule(registry, "memory_reflection", await import("./reflection"));
    registerModule(registry, "bots_functions", await import("../bots/functions"));
    registerModule(registry, "chat_sensitive_terms_store", await import("../chat/sensitive-terms-store"));
});

beforeEach(async () => {
    vi.useFakeTimers({ now: NIGHT, toFake: ["Date"] });
    harness = lunoraTest(schema as never);
    generateText.mockResolvedValue({ output: undefined, steps: [], text: "", totalUsage: {}, usage: {} });

    await harness.run(async (ctx: any) => {
        await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: USER });
        await ctx.db.insert("memoryReflectionState", { lastActiveAt: NIGHT - 60 * 60 * 1000, userId: USER });
    });
});

afterEach(() => {
    harness.close();
    policyReads.length = 0;
    generateText.mockReset();
    vi.useRealTimers();
});

describe("what the reflection reads", () => {
    it("marks a memory learned in a chat of an organization that lists models, and drops that chat's title", async () => {
        const { filedMemory, personalMemory } = await seed();

        await joinOrganization(LIST);

        const { memories, threadTitles } = await inputs();
        const byId = new Map(memories.map((memory) => [memory.id, memory]));

        expect(byId.get(filedMemory)?.held).toBe(true);
        expect(byId.get(personalMemory)).not.toHaveProperty("held");
        expect(threadTitles).toEqual(["Garden plans"]);
    });

    it("withholds when the organization's policy cannot be read", async () => {
        const { filedMemory } = await seed();

        await joinOrganization("{not json");

        const { memories } = await inputs();

        expect(memories.find((memory) => memory.id === filedMemory)?.held).toBe(true);
    });

    it("withholds a memory of an organization with no list, or no policy: it is used only inside the organization", async () => {
        const { filedMemory } = await seed();

        await joinOrganization(NO_LIST);

        const read = await inputs();

        expect(read.memories.find((memory) => memory.id === filedMemory)?.held).toBe(true);
        expect(read.threadTitles).not.toContain("Acme merger");

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.organizationPolicies.findFirst({ where: { organizationId: ORG } });

            await ctx.db.delete("organizationPolicies", row._id);
        });

        const after = await inputs();

        expect(after.memories.find((memory) => memory.id === filedMemory)?.held).toBe(true);
    });

    it("withholds a memory that names its organization, whatever its chat is, and drops the chat's title", async () => {
        const chat = await insertThread({ title: "Acme merger" });
        const stamped = await insertMemory("User leads the Acme merger", chat, { organizationId: ORG });
        const unchatted = await insertMemory("User prefers Acme's tone", undefined, { organizationId: ORG });
        const own = await insertMemory("User grows tomatoes", undefined);

        const { memories, threadTitles } = await inputs();
        const byId = new Map(memories.map((memory) => [memory.id, memory]));

        expect(byId.get(stamped)?.held).toBe(true);
        expect(byId.get(unchatted)?.held).toBe(true);
        expect(byId.get(own)).not.toHaveProperty("held");
        expect(threadTitles).not.toContain("Acme merger");
    });

    it("makes no policy read at all: an organization's content is withheld whether or not it lists models", async () => {
        await seed();
        await joinOrganization(LIST);
        await inputs();

        expect(policyReads).toEqual([]);
    });
});

describe("what the reflection sends to its model", () => {
    const sentToTheModel = (): string => generateText.mock.calls.map(([options]) => `${String(options.prompt)}${String(options.system ?? "")}`).join("\n");

    it("leaves out a memory learned in an organization chat that lists models, and the chat's title", async () => {
        await seed();
        await joinOrganization(LIST);
        await reflect();

        expect(generateText).toHaveBeenCalled();
        expect(sentToTheModel()).toContain("User grows tomatoes");
        expect(sentToTheModel()).not.toContain("Acme");
    });

    it("leaves it out for an organization that lists no models too", async () => {
        await seed();
        await joinOrganization(NO_LIST);
        await reflect();

        expect(generateText).toHaveBeenCalled();
        expect(sentToTheModel()).toContain("User grows tomatoes");
        expect(sentToTheModel()).not.toContain("Acme");
    });

    it("leaves out a memory that names its organization", async () => {
        const chat = await insertThread({ title: "Garden plans" });

        await insertMemory("User leads the Acme merger", chat, { organizationId: ORG });
        await insertMemory("User grows tomatoes", chat);
        await reflect();

        expect(sentToTheModel()).toContain("User grows tomatoes");
        expect(sentToTheModel()).not.toContain("Acme");
    });

    it("still decays a stale activity of such a chat, which needs no model, and leaves it out of the model's input", async () => {
        const filed = await insertThread({ organizationId: ORG, title: "Acme merger" });
        const stale = await insertMemory("User was reviewing the Acme deck", filed, {
            confidence: 80,
            lastConfirmedAt: NIGHT - 40 * 24 * 60 * 60 * 1000,
            type: "activity",
            updatedAt: NIGHT - 10 * 24 * 60 * 60 * 1000,
        });

        await joinOrganization(LIST);
        await reflect();

        const row = await harness.run(async (ctx: any) => await ctx.db.get("memories", stale));

        expect(row.confidence).toBe(65);
        expect(generateText).not.toHaveBeenCalled();
    });

    it("decays held memories within the same selection cap as every other row", async () => {
        const filed = await insertThread({ organizationId: ORG, title: "Acme merger" });
        const total = REFLECTION_LIMITS.maxMemories + 5;

        for (let index = 0; index < total; index += 1) {
            await insertMemory(`User reviewed Acme deck ${String(index)}`, filed, {
                confidence: 80,
                lastConfirmedAt: NIGHT - 40 * 24 * 60 * 60 * 1000,
                type: "activity",
                updatedAt: NIGHT - 10 * 24 * 60 * 60 * 1000,
            });
        }

        await joinOrganization(LIST);
        await reflect();

        const found = await harness.run(async (ctx: any) => await ctx.db.memories.findMany({ where: { userId: USER } }));
        const rows = found.page;
        const decayed = rows.filter((row: any) => row.confidence === 65).length;

        expect(decayed).toBe(REFLECTION_LIMITS.maxMemories);
        expect(rows).toHaveLength(total);
    });

    it("still retires an expired memory of such a chat, which needs no model", async () => {
        const filed = await insertThread({ organizationId: ORG, title: "Acme merger" });
        const expired = await insertMemory("User is in Lisbon until 2026-09-20", filed, { validUntil: "2026-09-20" });

        await joinOrganization(LIST);
        await reflect();

        const row = await harness.run(async (ctx: any) => await ctx.db.get("memories", expired));

        expect(row.supersededBy).toBe(expired);
    });
});
