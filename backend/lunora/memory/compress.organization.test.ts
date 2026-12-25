/**
 * Compression and the organization of a memory: a chat's rows are folded together only within their own organization, the summary is
 * stamped with it, and a chat's personal rows are never sent to the model, folded into an organization's summary or retired by it.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { compressThreadMemories } from "./compress";

const { generateText, registry, space } = vi.hoisted(() => {
    return { generateText: vi.fn(), registry: new Map<string, unknown>(), space: { current: null as string | null } };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});
vi.mock("../chat/lib/policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        jobPolicySpace: async () => {
            return { organizationId: space.current };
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
        NoAllowedUtilityModelError: class extends Error {},
    };
});
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => async () => new Response("{}") };
});

const USER = "user-a";
const ORG_A = "org-a";
/** Rows needed before a chat compresses (`COMPRESSION_THRESHOLD`). */
const ENOUGH = 15;

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

beforeAll(async () => {
    registerModule(registry, "chat_sensitive_terms_store", await import("../chat/sensitive-terms-store"));
    registerModule(registry, "memory_compress", await import("./compress"));
    registerModule(registry, "memory_functions", await import("./functions"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    space.current = null;
    generateText.mockResolvedValue({
        output: { facts: [{ confidence: 80, importance: 60, memory: "Summarises the rows", sources: [1, 2], type: "context" }] },
        usage: {},
    });
    threadId = await harness.run(
        async (ctx: any) => await ctx.db.insert("threads", { status: "regular", title: "Notes", updatedAt: Date.now(), userId: USER }),
    );
});

afterEach(() => {
    harness.close();
    generateText.mockReset();
});

const insertMany = async (count: number, prefix: string, extra: Record<string, unknown> = {}): Promise<string[]> =>
    await harness.run(async (ctx: any) => {
        const ids: string[] = [];

        for (let index = 0; index < count; index += 1) {
            ids.push(
                await ctx.db.insert("memories", {
                    lastConfirmedAt: 1,
                    memory: `${prefix} ${String(index)}`,
                    source: "auto",
                    threadId,
                    type: "context",
                    updatedAt: 1,
                    userId: USER,
                    ...extra,
                }),
            );
        }

        return ids;
    });

const compress = async () => await harness.action(async (ctx: any) => await ctx.runAction(compressThreadMemories, { threadId, userId: USER }));

const rows = async (): Promise<{ _id: string; memory: string; organizationId?: string; source?: string; supersededBy?: string }[]> =>
    (await harness.run(async (ctx: any) => await ctx.db.query("memories").collect())) as never;

describe("compression in a chat of an organization", () => {
    it("sends and folds only the organization's rows, and stamps the summary with it", async () => {
        space.current = ORG_A;

        const acme = await insertMany(ENOUGH, "Acme note", { organizationId: ORG_A });
        const own = await insertMany(3, "Personal note");

        await compress();

        const prompt = String(generateText.mock.calls[0]?.[0].prompt);

        expect(prompt).toContain("Acme note");
        expect(prompt).not.toContain("Personal note");

        const stored = await rows();
        const summary = stored.find((row) => row.source === "compressed");

        expect(summary?.organizationId).toBe(ORG_A);
        expect(stored.filter((row) => acme.includes(row._id)).every((row) => row.supersededBy !== undefined)).toBe(true);
        expect(stored.filter((row) => own.includes(row._id)).every((row) => row.supersededBy === undefined)).toBe(true);
    });

    it("leaves the organization's rows out of a personal chat's compression, and its summary unstamped", async () => {
        const acme = await insertMany(3, "Acme note", { organizationId: ORG_A });
        const own = await insertMany(ENOUGH, "Personal note");

        await compress();

        const prompt = String(generateText.mock.calls[0]?.[0].prompt);

        expect(prompt).toContain("Personal note");
        expect(prompt).not.toContain("Acme note");

        const stored = await rows();

        expect(stored.find((row) => row.source === "compressed")?.organizationId).toBeUndefined();
        expect(stored.filter((row) => acme.includes(row._id)).every((row) => row.supersededBy === undefined)).toBe(true);
        expect(stored.filter((row) => own.includes(row._id)).every((row) => row.supersededBy !== undefined)).toBe(true);
    });
});
