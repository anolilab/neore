/**
 * A memory learned in an organization carries it and is used only inside it (`organization-scope.ts`). The reads a run makes take the
 * person's own rows beside the run's organization's; every write that matches an existing row (a supersession, a revision, a
 * confirmation, the import, compression, a reflection merge or promotion) takes only the rows of its own organization, so an
 * organization's content never reaches a run outside it and never merges into, or is revised by, another's.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { getThreadMemoriesForCompression } from "./compress";
import {
    ACTIVE_READ_MAX_ROWS,
    confirmMemories,
    getActiveMemoriesForUser,
    getMemoriesByEmbeddingIds,
    getMemoryRetrievalGate,
    reviseExtractedMemory,
    saveImportedMemoryBatch,
    saveMemoryBatch,
    searchMemoriesByKeyword,
} from "./functions";
import { inOrganizationReach, readableInOrganization, sameOrganization } from "./organization-scope";
import { applyReflectionOps } from "./reflection";
import { keywordLookupOf, selectCandidateWindow, topScopedHits, withSearchHits } from "./retrieve-ranking";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

const USER = "user-1";
const ORG_A = "org-a";
const ORG_B = "org-b";

beforeEach(async () => {
    // Rows written in the same millisecond have no older or newer one, so the clock is held and `insert` moves it.
    vi.useFakeTimers({ toFake: ["Date"] });
    harness = lunoraTest(schema as never);
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: USER });
    });
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;

const insert = async (memory: string, extra: Record<string, unknown> = {}): Promise<string> => {
    const id = await run(
        async (ctx) =>
            await ctx.db.insert("memories", {
                lastConfirmedAt: Date.now(),
                memory,
                source: "auto",
                type: "context",
                updatedAt: Date.now(),
                userId: USER,
                ...extra,
            }),
    );

    vi.advanceTimersByTime(1);

    return id;
};

const rowOf = async (id: string) => await run(async (ctx) => await ctx.db.get("memories", id));

/** One field of a stored memory. */
const fieldOf = async (id: string, field: string): Promise<unknown> => {
    const row = await rowOf(id);

    return row[field];
};

const textsOf = (rows: { memory: string }[]): string[] => rows.map((row) => row.memory).toSorted((a, b) => a.localeCompare(b));

describe("the organization of a row", () => {
    it("is readable in its own organization and, when it is the person's own, in every one", () => {
        expect(readableInOrganization({}, null)).toBe(true);
        expect(readableInOrganization({}, ORG_A)).toBe(true);
        expect(readableInOrganization({ organizationId: ORG_A }, ORG_A)).toBe(true);
        expect(readableInOrganization({ organizationId: ORG_A }, ORG_B)).toBe(false);
        expect(readableInOrganization({ organizationId: ORG_A }, null)).toBe(false);
        expect(readableInOrganization({ organizationId: ORG_A }, undefined)).toBe(false);
    });

    it("matches only a row of the same organization when a write looks for one", () => {
        expect(sameOrganization({}, null)).toBe(true);
        expect(sameOrganization({}, undefined)).toBe(true);
        expect(sameOrganization({ organizationId: ORG_A }, ORG_A)).toBe(true);
        expect(sameOrganization({}, ORG_A)).toBe(false);
        expect(sameOrganization({ organizationId: ORG_A }, null)).toBe(false);
        expect(sameOrganization({ organizationId: ORG_A }, ORG_B)).toBe(false);
    });

    it("reads the person's own beside the organization's, or only the organization's for a write", () => {
        expect(inOrganizationReach({}, { organizationId: ORG_A })).toBe(true);
        expect(inOrganizationReach({ organizationId: ORG_A }, { organizationId: ORG_A })).toBe(true);
        expect(inOrganizationReach({}, { organizationId: ORG_A, organizationOnly: true })).toBe(false);
        expect(inOrganizationReach({ organizationId: ORG_A }, { organizationId: ORG_A, organizationOnly: true })).toBe(true);
        expect(inOrganizationReach({ organizationId: ORG_A }, { organizationOnly: true })).toBe(false);
        // Naming no organization reads the person's own alone.
        expect(inOrganizationReach({ organizationId: ORG_A }, {})).toBe(false);
        expect(inOrganizationReach({}, {})).toBe(true);
    });
});

describe("ranking's second guard", () => {
    const rows = [
        { _creationTime: 3, _id: "own", lastConfirmedAt: 1, memory: "likes tea", type: "context" },
        { _creationTime: 2, _id: "a", lastConfirmedAt: 1, memory: "likes tea at Acme", organizationId: ORG_A, type: "context" },
        { _creationTime: 1, _id: "b", lastConfirmedAt: 1, memory: "likes tea at Beta", organizationId: ORG_B, type: "context" },
    ];

    it("keeps a hit of another organization out of the window, the hits and the keyword lookups", () => {
        expect(selectCandidateWindow(rows, { organizationId: ORG_A }).map((row) => row._id)).toEqual(["own", "a"]);
        expect(selectCandidateWindow(rows, {}).map((row) => row._id)).toEqual(["own"]);
        expect(topScopedHits(rows, { organizationId: ORG_A }).map((row) => row._id)).toEqual(["own", "a"]);
        expect(topScopedHits(rows, {}).map((row) => row._id)).toEqual(["own"]);

        const lookup = keywordLookupOf({ code: false, term: "tea", tokens: ["tea"] }, [rows], { organizationId: ORG_B }, undefined);

        expect(lookup.hits.map((row) => row._id)).toEqual(["own", "b"]);
        expect(lookup.corpusRows).toBe(2);
        const added = withSearchHits([], rows, { organizationId: ORG_B });

        expect(added.map((row) => row._id)).toEqual(["own", "b"]);
    });
});

describe("what a read takes", () => {
    it("reads the person's own rows alone unless the run is in an organization, and then its rows beside them", async () => {
        await insert("likes tea");
        await insert("leads the Acme merger", { organizationId: ORG_A });
        await insert("leads the Beta rollout", { organizationId: ORG_B });

        const read = async (args: Record<string, unknown>) =>
            textsOf(await run(async (ctx) => await ctx.runQuery(getActiveMemoriesForUser, { userId: USER, ...args })));

        expect(await read({})).toEqual(["likes tea"]);
        expect(await read({ organizationId: ORG_A })).toEqual(["leads the Acme merger", "likes tea"]);
        expect(await read({ organizationId: ORG_B })).toEqual(["leads the Beta rollout", "likes tea"]);
    });

    it("pages past rows of other organizations to fill a personal run's window", async () => {
        await insert("older personal one");
        await insert("older personal two");

        for (let index = 0; index < 5; index += 1) {
            await insert(`organization row ${String(index)}`, { organizationId: ORG_A });
        }

        const rows = (await run(async (ctx) => await ctx.runQuery(getActiveMemoriesForUser, { limit: 2, newestFirst: true, userId: USER }))) as {
            memory: string;
        }[];

        expect(textsOf(rows)).toEqual(["older personal one", "older personal two"]);
    });

    it("reads past other organizations' rows only within the shared read budget: a longer run of them leaves a personal window short", async () => {
        // Rows written in one millisecond have no order of their own, so the clock is held and moved by hand.
        vi.useFakeTimers({ toFake: ["Date"] });
        await insert("older personal row");
        vi.advanceTimersByTime(1);
        await run(async (ctx) => {
            for (let index = 0; index < ACTIVE_READ_MAX_ROWS; index += 1) {
                await ctx.db.insert("memories", {
                    lastConfirmedAt: Date.now(),
                    memory: `organization row ${String(index)}`,
                    organizationId: ORG_A,
                    source: "auto",
                    type: "context",
                    updatedAt: Date.now(),
                    userId: USER,
                });
            }
        });

        const read = async (args: Record<string, unknown>) =>
            textsOf(await run(async (ctx) => await ctx.runQuery(getActiveMemoriesForUser, { limit: 2, newestFirst: true, userId: USER, ...args })));

        // The organization's rows count against `ACTIVE_READ_MAX_ROWS` (the newest are read first, and the budget ends before the older row).
        expect(await read({})).toEqual([]);
        expect(await read({ organizationId: ORG_A })).toHaveLength(2);
    }, 20_000);

    it("takes only the organization's own rows for a write (`organizationOnly`), or only the person's own with none named", async () => {
        await insert("likes tea");
        await insert("leads the Acme merger", { organizationId: ORG_A });

        const read = async (args: Record<string, unknown>) =>
            textsOf(await run(async (ctx) => await ctx.runQuery(getActiveMemoriesForUser, { organizationOnly: true, userId: USER, ...args })));

        expect(await read({ organizationId: ORG_A })).toEqual(["leads the Acme merger"]);
        expect(await read({})).toEqual(["likes tea"]);
    });

    it("leaves a vector hit of another organization's row unresolved", async () => {
        await insert("likes tea", { embeddingId: "emb-own" });
        await insert("leads the Acme merger", { embeddingId: "emb-a", organizationId: ORG_A });

        const hits = async (args: Record<string, unknown>) =>
            (
                (await run(async (ctx) => await ctx.runQuery(getMemoriesByEmbeddingIds, { embeddingIds: ["emb-own", "emb-a"], userId: USER, ...args }))) as {
                    embeddingId: string;
                }[]
            )
                .map((row) => row.embeddingId)
                .toSorted((a, b) => a.localeCompare(b));

        expect(await hits({})).toEqual(["emb-own"]);
        expect(await hits({ organizationId: ORG_A })).toEqual(["emb-a", "emb-own"]);
        expect(await hits({ organizationId: ORG_A, organizationOnly: true })).toEqual(["emb-a"]);
        expect(await hits({ organizationId: ORG_B })).toEqual(["emb-own"]);
    });

    it("leaves a keyword hit of another organization's row out, and out of the term's count", async () => {
        await insert("deploys on Fridays");
        await insert("deploys through the Acme pipeline", { organizationId: ORG_A });

        const lookup = async (args: Record<string, unknown>) =>
            (await run(
                async (ctx) =>
                    await ctx.runQuery(searchMemoriesByKeyword, { terms: [{ code: false, term: "deploys", tokens: ["deploys"] }], userId: USER, ...args }),
            )) as { corpusRows: number; hits: { memory: string }[] }[];

        const personal = await lookup({});

        expect(textsOf(personal.flatMap((entry) => entry.hits))).toEqual(["deploys on Fridays"]);
        expect(personal[0]?.corpusRows).toBe(1);

        const inside = await lookup({ organizationId: ORG_A });

        expect(textsOf(inside.flatMap((entry) => entry.hits))).toEqual(["deploys on Fridays", "deploys through the Acme pipeline"]);
    });

    it("places a run in an organization only while the person belongs to it, and never a chat that could not be read", async () => {
        const gate = async (args: Record<string, unknown> = {}) =>
            (await run(async (ctx) => await ctx.runQuery(getMemoryRetrievalGate, { userId: USER, ...args }))) as {
                enabled: boolean;
                memoryOrganizationId: string | null;
            };
        const memoryOrganizationOf = async (args: Record<string, unknown> = {}): Promise<string | null> => {
            const placed = await gate(args);

            return placed.memoryOrganizationId;
        };

        // Personal: no organization.
        expect(await memoryOrganizationOf()).toBeNull();
        // Named, but the person never joined (or left): none of its memories.
        expect(await memoryOrganizationOf({ organizationId: ORG_A })).toBeNull();

        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: ORG_A, role: "member", userId: USER }));

        expect(await memoryOrganizationOf({ organizationId: ORG_A })).toBe(ORG_A);
        expect(await memoryOrganizationOf({ organizationId: ORG_B })).toBeNull();

        // The chat's own organization comes first.
        const filed = await run(async (ctx) => await ctx.db.insert("threads", { organizationId: ORG_B, status: "active", userId: USER }));

        expect(await memoryOrganizationOf({ organizationId: ORG_A, threadId: filed })).toBeNull();

        // A chat that was named and is gone: the space cannot be placed, so no organization's memories.
        const gone = await run(async (ctx) => {
            const id = await ctx.db.insert("threads", { status: "active", userId: USER });

            await ctx.db.delete("threads", id);

            return id;
        });
        const unreadable = await gate({ organizationId: ORG_A, threadId: gone });

        expect(unreadable.memoryOrganizationId).toBeNull();
    });
});

describe("what a write stamps and matches", () => {
    const save = async (memories: Record<string, unknown>[]) =>
        (await run(
            async (ctx) =>
                await ctx.runMutation(saveMemoryBatch, {
                    memories: memories.map((memory) => {
                        return { type: "context", userId: USER, ...memory };
                    }),
                }),
        )) as (string | null)[];

    it("stamps the organization on a new memory and leaves a personal one unstamped", async () => {
        const [learned, own] = await save([{ memory: "leads the Acme merger", organizationId: ORG_A }, { memory: "likes tea" }]);

        expect(await fieldOf(learned as string, "organizationId")).toBe(ORG_A);
        expect(await fieldOf(own as string, "organizationId")).toBeUndefined();
    });

    it("never supersedes a row of another organization, or a personal row from an organization's fact", async () => {
        const own = await insert("lives in Berlin");
        const acme = await insert("lives in Berlin during the Acme project", { organizationId: ORG_A });

        // An organization's fact never retires a personal row, nor another organization's.
        await save([{ memory: "lives in Hamburg now", organizationId: ORG_A, supersedes: own, supersedesBase: "lives in Berlin" }]);
        await save([{ memory: "lives in Rome now", organizationId: ORG_B, supersedes: acme, supersedesBase: "lives in Berlin during the Acme project" }]);
        // A personal fact never retires an organization's row.
        await save([{ memory: "lives in Oslo now", supersedes: acme, supersedesBase: "lives in Berlin during the Acme project" }]);

        expect(await fieldOf(own, "supersededBy")).toBeUndefined();
        expect(await fieldOf(acme, "supersededBy")).toBeUndefined();
    });

    it("supersedes a row of its own organization (the control)", async () => {
        const acme = await insert("lives in Berlin during the Acme project", { organizationId: ORG_A });

        await save([
            {
                memory: "lives in Hamburg during the Acme project",
                organizationId: ORG_A,
                supersedes: acme,
                supersedesBase: "lives in Berlin during the Acme project",
            },
        ]);

        expect(await fieldOf(acme, "supersededBy")).toBeDefined();
    });

    it("saves a compression of one organization's rows only when every original belongs to it", async () => {
        const own = await insert("likes tea");
        const acme = await insert("leads the Acme merger", { organizationId: ORG_A });

        const refused = await save([
            { evidenceFrom: [{ id: acme, memory: "leads the Acme merger" }], memory: "summary", organizationId: ORG_A, source: "compressed" },
        ]);

        expect(refused).toHaveLength(1);

        // The save names the originals it replaces: a personal one among an organization's summary stops it whole.
        const outcome = (await run(
            async (ctx) =>
                await ctx.runMutation(saveMemoryBatch, {
                    compressedFrom: [acme, own],
                    memories: [{ memory: "summary of both", organizationId: ORG_A, source: "compressed", type: "context", userId: USER }],
                }),
        )) as (string | null)[];

        expect(outcome).toEqual([null]);
        expect(await fieldOf(own, "supersededBy")).toBeUndefined();
        expect(await fieldOf(acme, "supersededBy")).toBeUndefined();
    });

    it("never lends an organization's quote to a personal summary", async () => {
        const acme = await insert("leads the Acme merger", { evidence: { at: 5, messageId: "m", quote: "I lead Acme", threadId: "t" }, organizationId: ORG_A });
        const [summary] = await save([{ evidenceFrom: [{ id: acme, memory: "leads the Acme merger" }], memory: "leads a merger", source: "compressed" }]);

        expect(await fieldOf(summary as string, "evidence")).toBeUndefined();
    });

    it("reads a compression's rows from its own organization only", async () => {
        const threadId = await run(async (ctx) => await ctx.db.insert("threads", { status: "regular", title: "t", userId: USER }));

        await insert("likes tea", { threadId });
        await insert("leads the Acme merger", { organizationId: ORG_A, threadId });

        const read = async (args: Record<string, unknown>) =>
            textsOf(
                (await run(async (ctx) => await ctx.runQuery(getThreadMemoriesForCompression, { threadId, userId: USER, ...args }))) as { memory: string }[],
            );

        expect(await read({})).toEqual(["likes tea"]);
        expect(await read({ organizationId: ORG_A })).toEqual(["leads the Acme merger"]);
    });
});

describe("a revision and a confirmation", () => {
    const revise = async (memoryId: string, organizationId?: string): Promise<unknown> =>
        await run(
            async (ctx) =>
                await ctx.runMutation(reviseExtractedMemory, {
                    base: "likes tea",
                    confidence: 90,
                    lastConfirmedAt: 2,
                    memory: "likes green tea",
                    memoryId,
                    ...(organizationId && { organizationId }),
                    userId: USER,
                }),
        );

    it("rewords only a row of the run's own organization", async () => {
        const own = await insert("likes tea");
        const acme = await insert("likes tea", { organizationId: ORG_A });

        // An organization's run never rewords a personal row, nor another organization's.
        expect(await revise(own, ORG_A)).toBe(false);
        expect(await revise(acme, ORG_B)).toBe(false);
        // A personal run never rewords an organization's row.
        expect(await revise(acme)).toBe(false);
        expect(await fieldOf(own, "memory")).toBe("likes tea");
        expect(await fieldOf(acme, "memory")).toBe("likes tea");

        // Each in its own space (the control).
        expect(await revise(acme, ORG_A)).toBe(true);
        expect(await revise(own)).toBe(true);
    });

    it("confirms only a row of the run's own organization", async () => {
        const own = await insert("likes tea", { lastConfirmedAt: 1 });
        const acme = await insert("likes tea", { lastConfirmedAt: 1, organizationId: ORG_A });
        const confirm = async (memoryId: string, organizationId?: string) =>
            (await run(
                async (ctx) =>
                    await ctx.runMutation(confirmMemories, {
                        confirms: [{ base: "likes tea", memoryId }],
                        ...(organizationId && { organizationId }),
                        userId: USER,
                    }),
            )) as number[];

        // Not confirmed: reported as one that did not apply, so the fact is saved as new in its own space.
        expect(await confirm(own, ORG_A)).toEqual([0]);
        expect(await confirm(acme)).toEqual([0]);
        expect(await fieldOf(own, "lastConfirmedAt")).toBe(1);
        expect(await fieldOf(acme, "lastConfirmedAt")).toBe(1);

        expect(await confirm(acme, ORG_A)).toEqual([]);
        expect(await confirm(own)).toEqual([]);
    });
});

describe("the import", () => {
    const importBatch = async (facts: unknown[], confirms: unknown[] = []) =>
        (await run(async (ctx) => await ctx.runMutation(saveImportedMemoryBatch, { app: "chatgpt", confirms, facts, userId: USER } as never))) as {
            confirms: { memoryId: string | null; status: string }[];
            facts: { memoryId: string | null; status: string }[];
        };

    it("never confirms an organization's row of the same text: it adds the person's own", async () => {
        const acme = await insert("likes tea", { lastConfirmedAt: 1, organizationId: ORG_A });
        const { facts } = await importBatch([{ memory: "likes tea", type: "preference" }]);

        expect(facts[0]?.status).toBe("added");
        expect(facts[0]?.memoryId).not.toBe(acme);
        expect(await fieldOf(acme, "lastConfirmedAt")).toBe(1);
        expect(await fieldOf(facts[0]?.memoryId as string, "organizationId")).toBeUndefined();
    });

    it("never merges into, confirms or supersedes an organization's row it was planned against", async () => {
        const acme = await insert("likes tea", { lastConfirmedAt: 1, organizationId: ORG_A });
        const { confirms, facts } = await importBatch(
            [
                { memory: "likes green tea", merge: { base: "likes tea", confidence: 70, memory: "likes green tea", memoryId: acme }, type: "preference" },
                { memory: "likes oolong", supersede: { base: "likes tea", memoryId: acme }, type: "preference" },
            ],
            [{ base: "likes tea", memory: "likes tea", memoryId: acme, type: "preference" }],
        );

        expect(facts.map((fact) => fact.status)).toEqual(["added", "added"]);
        expect(confirms[0]?.status).not.toBe("known");
        expect(confirms[0]?.memoryId).not.toBe(acme);

        const row = await rowOf(acme);

        expect(row.memory).toBe("likes tea");
        expect(row.supersededBy).toBeUndefined();
        expect(row.lastConfirmedAt).toBe(1);
    });
});

describe("a reflection's writes", () => {
    it("never folds a row into one of another organization, nor promotes an organization's rows", async () => {
        const own = await insert("likes tea", { source: "auto" });
        const acme = await insert("likes tea at Acme", { organizationId: ORG_A });
        const apply = async (ops: unknown[]) =>
            (await run(async (ctx) => await ctx.runMutation(applyReflectionOps, { ops, userId: USER } as never))) as {
                promotedIds: (string | null)[];
                supersededIds: string[];
            };

        const merged = await apply([{ absorbedText: "likes tea", byMemoryId: acme, kind: "supersede", memoryId: own, merge: true }]);

        expect(merged.supersededIds).toEqual([]);
        expect(await fieldOf(own, "supersededBy")).toBeUndefined();

        const promoted = await apply([{ confidence: 70, importance: 50, kind: "promote", memory: "drinks tea often", sourceIds: [acme], type: "preference" }]);

        expect(promoted.promotedIds).toEqual([null]);
        expect(await fieldOf(acme, "supersededBy")).toBeUndefined();
    });

    it("still retires an organization's expired row by itself", async () => {
        const acme = await insert("in Lisbon until 2026-09-20", { organizationId: ORG_A, validUntil: "2026-09-20" });
        const result = (await run(
            async (ctx) =>
                await ctx.runMutation(applyReflectionOps, {
                    ops: [{ byMemoryId: acme, expiredOn: "2026-12-25", kind: "supersede", memoryId: acme }],
                    userId: USER,
                } as never),
        )) as { supersededIds: string[] };

        expect(result.supersededIds).toEqual([acme]);
    });
});
