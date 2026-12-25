/**
 * The memory block's 60 s retrieval cache. A run in an organization reads or fills it only once the person is confirmed a
 * member now, so a removed member (or one whose membership could not be read) is never served what an entry holds from when they
 * belonged. The search always gets the run's own organization, whatever that read said: its gate judges the space's policy and the
 * membership itself, so a failed read must never make the search believe the run is personal.
 */
import { lunoraTest } from "@lunora/testing";
import { v } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../../test/registered-api";
import { internal } from "../../_generated/internal";
import { internalAction, internalQuery } from "../../_generated/server";
import { memoryOrganizationOf } from "../../memory/organization-member";
import schema from "../../schema";
import { retrieveMemoryContext } from "./agent-run";

const { registry, searches, state } = vi.hoisted(() => {
    return { registry: new Map<string, unknown>(), searches: [] as { organizationId?: string }[], state: { failNextMembershipRead: false } };
});

vi.mock("../../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const USER = "user-a";
const ORG = "org-a";
const FACT = "leads the Acme merger";

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "memory_functions", {
        ...(await import("../../memory/functions")),
        // The run's membership read, which fails once when a test says so.
        getMemoryOrganization: internalQuery
            .input({ organizationId: v.string(), userId: v.string() })
            .output(v.union(v.string(), v.null()))
            .query(async ({ args, ctx }) => {
                if (state.failNextMembershipRead) {
                    state.failNextMembershipRead = false;

                    throw new Error("the membership read failed");
                }

                return await memoryOrganizationOf(ctx, args.userId, args.organizationId);
            }),
    });
    registerModule(registry, "lib_action_cache", await import("../../lib/action-cache"));
    // The search, with the gate's own rule: the organization's memory is found only for a run that names it and a person who belongs to it.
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
            .action(async ({ args, ctx }) => {
                searches.push(args);

                const member = args.organizationId
                    ? await ctx.runQuery(internal.memory.functions.getMemoryOrganization, { organizationId: args.organizationId, userId: args.userId })
                    : null;

                return member === null
                    ? []
                    : [{ category: "context", confidence: 90, lastConfirmedAt: 1, memory: FACT, memoryId: "m1", relevance: 1, score: 1 }];
            }),
    });
});

beforeEach(() => {
    harness = lunoraTest(schema as never);
    searches.length = 0;
    state.failNextMembershipRead = false;
});

afterEach(() => {
    harness.close();
});

const read = async (organizationId: string | undefined = ORG): Promise<string | undefined> =>
    await harness.action(async (ctx: any) => await retrieveMemoryContext(ctx, USER, "what do I know about the team", undefined, "UTC", organizationId));

const join = async () =>
    await harness.run(async (ctx: any) => await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: USER }));

const leave = async () =>
    await harness.run(async (ctx: any) => {
        const member = await ctx.db.member.findFirst({ where: { organizationId: ORG, userId: USER } });

        await ctx.db.delete("member", member._id);
    });

describe("the retrieval cache", () => {
    it("answers a confirmed member from the cache the second time", async () => {
        await join();

        expect(await read()).toContain(FACT);
        expect(await read()).toContain(FACT);
        expect(searches).toHaveLength(1);
    });

    it("answers a personal run from the cache, naming no organization", async () => {
        expect(await read(null as never)).toBeUndefined();
        expect(await read(null as never)).toBeUndefined();
        expect(searches).toHaveLength(1);
        expect(searches[0]).not.toHaveProperty("organizationId");
    });

    it("does not serve a member's entry once the person has left, and asks the search again", async () => {
        await join();

        expect(await read()).toContain(FACT);

        await leave();

        // The same question inside the cache's minute.
        expect(await read()).toBeUndefined();
        expect(searches).toHaveLength(2);
    });

    it("names the run's organization to the search for a person who is not a member, so its gate judges that space", async () => {
        expect(await read()).toBeUndefined();
        expect(searches).toHaveLength(1);
        expect(searches[0]).toMatchObject({ organizationId: ORG });
    });

    it("names the run's organization and skips the member's entry when the membership read fails", async () => {
        await join();

        expect(await read()).toContain(FACT);

        state.failNextMembershipRead = true;

        // The read failed: no entry is used, and the search is not told the run is personal.
        await read();

        expect(searches).toHaveLength(2);
        expect(searches[1]).toMatchObject({ organizationId: ORG });
    });
});
