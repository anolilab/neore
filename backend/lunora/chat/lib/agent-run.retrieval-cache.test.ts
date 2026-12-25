/**
 * The memory block's 60 s retrieval cache is keyed on the organization the person still belongs to, never on the run's own space:
 * a member who was removed is not served the organization's memories the cache holds from when they belonged.
 */
import { lunoraTest } from "@lunora/testing";
import { v } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../../test/registered-api";
import { internalAction } from "../../_generated/server";
import schema from "../../schema";
import { retrieveMemoryContext } from "./agent-run";

const { registry, searches } = vi.hoisted(() => {
    return { registry: new Map<string, unknown>(), searches: [] as unknown[] };
});

vi.mock("../../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const USER = "user-a";
const ORG = "org-a";

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "memory_functions", await import("../../memory/functions"));
    registerModule(registry, "lib_action_cache", await import("../../lib/action-cache"));
    // The search finds the organization's memory only for a run that names the organization.
    registerModule(registry, "memory_retrieve", {
        retrieveRelevantMemories: internalAction
            .input({
                botId: v.optional(v.string()),
                localDay: v.optional(v.string()),
                organizationId: v.optional(v.string()),
                searchText: v.string(),
                timeZone: v.optional(v.union(v.string(), v.null())),
                userId: v.string(),
            })
            .action(async ({ args }) => {
                searches.push(args);

                return args.organizationId === undefined
                    ? []
                    : [{ category: "context", confidence: 90, lastConfirmedAt: 1, memory: "leads the Acme merger", memoryId: "m1", relevance: 1, score: 1 }];
            }),
    });
});

beforeEach(() => {
    harness = lunoraTest(schema as never);
    searches.length = 0;
});

afterEach(() => {
    harness.close();
});

const read = async (): Promise<string | undefined> =>
    await harness.action(async (ctx: any) => await retrieveMemoryContext(ctx, USER, "what do I know about the team", undefined, "UTC", ORG));

describe("the retrieval cache", () => {
    it("serves a member the organization's memories, and does not serve them again once the person has left", async () => {
        await harness.run(async (ctx: any) => await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: USER }));

        expect(await read()).toContain("leads the Acme merger");

        await harness.run(async (ctx: any) => {
            const member = await ctx.db.member.findFirst({ where: { organizationId: ORG, userId: USER } });

            await ctx.db.delete("member", member._id);
        });

        // The same question inside the cache's minute: answered as a personal run, not from the member's entry.
        expect(await read()).toBeUndefined();
        expect(searches.at(-1)).not.toHaveProperty("organizationId");
    });

    it("never asks the search for the organization on behalf of a person who is not a member", async () => {
        expect(await read()).toBeUndefined();
        expect(searches).toHaveLength(1);
        expect(searches[0]).not.toHaveProperty("organizationId");
    });
});
