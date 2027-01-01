/**
 * The retrieval action, end to end over the test database: the candidates are the newest rows plus the vector
 * hits outside them (in scope only), a row with no relevance is not injected, and `search_memory`'s search finds
 * more than the injection does.
 */
import { lunoraTest } from "@lunora/testing";
import { LunoraError, v } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { internalQuery } from "../_generated/server";
import schema from "../schema";
import { ACTIVE_READ_MAX_ROWS } from "./functions";
import { retrieveRelevantMemories } from "./retrieve";
import { CANDIDATE_WINDOW_SIZE, SEARCH_MAX_RESULTS, VECTOR_FETCH_K, VECTOR_TOP_K } from "./retrieve-ranking";
import { SCOPE_CLAIM, VERIFIED_CLAIM } from "./vector-scope";

const { embeddingModelAllowed, embedMany, gateway, organizationList, registry, searchVectors } = vi.hoisted(() => {
    return {
        embeddingModelAllowed: vi.fn(),
        embedMany: vi.fn(),
        gateway: vi.fn(),
        organizationList: vi.fn(),
        registry: new Map<string, unknown>(),
        searchVectors: vi.fn(),
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async () => {
            return {};
        },
        readOrganizationModelList: organizationList,
    };
});
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => gateway, SERVICE_ORIGIN: { llmGateway: "https://gateway.test" } };
});
vi.mock("../agent/client/search", () => {
    return { embedMany };
});
vi.mock("../agent/vector/index", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../agent/vector/index")>()), searchVectors };
});
vi.mock("../chat/lib/gateway-embedding-model", () => {
    return {
        createGatewayEmbeddingModel: () => {
            return {};
        },
        embeddingModelAllowed,
    };
});

const USER = "user-a";
/** The search's embedding: any 128-dimension vector, since the vector index is replaced. */
const QUERY_VECTOR = Array.from({ length: 128 }, (_, axis) => (axis === 0 ? 1 : 0));

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "memory_functions", await import("./functions"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    embedMany.mockResolvedValue({ embeddings: [QUERY_VECTOR] });
    embeddingModelAllowed.mockReturnValue(true);
    // Locally the gateway has no reranker bound: it answers 503, and the scored order stands.
    gateway.mockImplementation(async () => new Response("{}", { status: 503 }));
    searchVectors.mockResolvedValue([]);
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: USER });
    });
});

afterEach(() => {
    harness.close();
    vi.resetAllMocks();
});

interface Seed {
    botId?: string;
    embeddingId?: string;
    eventStart?: string;
    lastConfirmedAt?: number;
    memory: string;
    othersWroteAt?: number;
    pinned?: boolean;
    type?: "activity" | "context" | "identity" | "preference";
    validUntil?: string;
}

const seed = async (rows: Seed[]): Promise<void> => {
    await harness.run(async (ctx: any) => {
        for (const row of rows) {
            await ctx.db.insert("memories", {
                lastConfirmedAt: Date.now(),
                source: "auto",
                type: "preference",
                updatedAt: Date.now(),
                userId: USER,
                ...row,
            });
        }
    });
};

/** The vector index answers with these embedding ids and cosine scores, best first, at most the `limit` asked for. */
const hits = (...found: [string, number][]) =>
    searchVectors.mockImplementation(async (_context: unknown, _vector: unknown, args: { limit: number }) =>
        found.slice(0, args.limit).map(([id, score]) => {
            return { _id: id, _score: score };
        }),
    );

const retrieve = async (
    args: { botId?: string; headroom?: boolean; limit?: number; organizationId?: string; search?: boolean; searchText?: string; timeZone?: string | null } = {},
): Promise<string[]> => {
    const rows = (await harness.action(
        async (ctx: any) => await ctx.runAction(retrieveRelevantMemories, { searchText: "what did I do on my trip", userId: USER, ...args }),
    )) as { memory: string }[];

    return rows.map((row) => row.memory);
};

/** More rows than the window holds, all newer than whatever is seeded before them and unrelated to any search. */
const filler = (count: number): Seed[] =>
    Array.from({ length: count }, (_, i) => {
        return { memory: `unrelated filler ${String(i)}`, type: i % 2 === 0 ? "preference" : "identity" };
    });

describe("candidates", () => {
    it("injects a relevant activity row of a user with more rows than the window", async () => {
        await seed([{ embeddingId: "emb-trip", memory: "went to the coast in May", type: "activity" }, ...filler(CANDIDATE_WINDOW_SIZE + 20)]);
        hits(["emb-trip", 0.9]);

        // The row is not among the newest 100 and sorts last by type; the vector hit still makes it a candidate.
        expect(await retrieve()).toEqual(["went to the coast in May"]);
    });

    it("does not inject an unrelated recent or pinned row", async () => {
        await seed([{ memory: "likes tea" }, { memory: "always answers in German", pinned: true, type: "identity" }]);

        expect(await retrieve({ searchText: "plan my week" })).toEqual([]);
    });

    it("never adds a hit on another bot's row, in a plain chat or as another bot", async () => {
        await seed([
            { memory: "likes tea" },
            { botId: "bot-a", embeddingId: "emb-a", memory: "bot a secret" },
            { botId: "bot-b", embeddingId: "emb-b", memory: "bot b secret" },
            ...filler(CANDIDATE_WINDOW_SIZE + 5),
        ]);
        hits(["emb-b", 0.95], ["emb-a", 0.9]);

        expect(await retrieve()).toEqual([]);
        expect(await retrieve({ botId: "bot-a" })).toEqual(["bot a secret"]);
    });

    it("searches the vectors when the window is empty", async () => {
        // One live fact behind more expired rows than the read budget holds: the window is empty, and only the hit reaches it.
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("memories", {
                embeddingId: "emb-bees",
                lastConfirmedAt: 0,
                memory: "keeps bees",
                source: "auto",
                type: "activity",
                updatedAt: 0,
                userId: USER,
            });

            for (let i = 0; i < ACTIVE_READ_MAX_ROWS; i += 1) {
                await ctx.db.insert("memories", {
                    lastConfirmedAt: 0,
                    memory: `was in Lisbon, trip ${String(i)}`,
                    source: "auto",
                    type: "activity",
                    updatedAt: 0,
                    userId: USER,
                    validUntil: "2020-01-01",
                });
            }
        });
        hits(["emb-bees", 0.9]);

        expect(await retrieve({ searchText: "do I keep bees" })).toEqual(["keeps bees"]);
        expect(searchVectors).toHaveBeenCalledTimes(1);
    });

    it("finds an in-scope memory outside the window when other bots' hits fill the top 30", async () => {
        const others = Array.from({ length: 40 }, (_, i) => {
            return { botId: "bot-b", embeddingId: `emb-b-${String(i)}`, memory: `bot b fact ${String(i)}` };
        });

        await seed([{ embeddingId: "emb-trip", memory: "went to the coast in May", type: "activity" }, ...others, ...filler(CANDIDATE_WINDOW_SIZE + 5)]);
        // Forty of another bot's rows are nearer than the row: past an index top 30, within what is asked for.
        hits(...others.map((row, i): [string, number] => [row.embeddingId, 0.99 - i / 1000]), ["emb-trip", 0.9]);

        expect(await retrieve()).toEqual(["went to the coast in May"]);
        expect(searchVectors).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ limit: VECTOR_FETCH_K }));
    });

    it("finds an old embedded memory by its words when the hit lookup throws", async () => {
        await seed([{ embeddingId: "emb-peanuts", lastConfirmedAt: 0, memory: "allergic to peanuts" }]);
        hits(["emb-peanuts", 0.9]);

        const real = registry.get("memory_functions:getMemoriesByEmbeddingIds");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        registry.set(
            "memory_functions:getMemoriesByEmbeddingIds",
            internalQuery.input({ activeOn: v.optional(v.number()), embeddingIds: v.array(v.string()), userId: v.string() }).query(async () => {
                throw new Error("lookup failed");
            }),
        );

        try {
            // The search answered but the lookup did not: no hit decided anything, so the memory is found by its words as with no search.
            expect(await retrieve({ searchText: "peanuts?" })).toEqual(["allergic to peanuts"]);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining("Vector search failed"), expect.anything());
        } finally {
            registry.set("memory_functions:getMemoriesByEmbeddingIds", real);
        }
    });

    it("finds a just-written embedded memory the index does not return yet by its words, and leaves out an old one it lacks", async () => {
        // 30 in-scope hits fill the cut (all under the relevance floor), none of them either of the two rows below.
        const near = Array.from({ length: VECTOR_TOP_K }, (_, i) => {
            return { embeddingId: `emb-near-${String(i)}`, memory: `near fact ${String(i)}` };
        });

        await seed([
            ...near,
            { embeddingId: "emb-old", lastConfirmedAt: 0, memory: "adopted a dog named Max" },
            { embeddingId: "emb-new", memory: "adopted a dog named Rex" },
        ]);
        hits(...near.map((row, i): [string, number] => [row.embeddingId, 0.3 - i / 1000]));

        expect(await retrieve({ searchText: "dog named Rex" })).toEqual(["adopted a dog named Rex"]);
    });

    it("finds an old memory outside the window by a rare word the vector search misses, and when the embedding fails", async () => {
        const part = "ordered replacement part KX-2291 for the dishwasher";

        await seed([{ embeddingId: "emb-part", lastConfirmedAt: 0, memory: part }, ...filler(CANDIDATE_WINDOW_SIZE + 5)]);

        // The index answers nothing near it, and the row is older than the newest 100: only the keyword search reaches it.
        expect(await retrieve({ searchText: "did I already order KX-2291" })).toEqual([part]);

        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        embedMany.mockRejectedValue(new Error("gateway down"));

        expect(await retrieve({ searchText: "did I already order KX-2291" })).toEqual([part]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("Vector search failed"), expect.anything());
    });

    it("finds an identifier beside a two-letter word: a short term loses nothing", async () => {
        const part = "ordered replacement part KX-2291 for the dishwasher";

        await seed([{ embeddingId: "emb-part", lastConfirmedAt: 0, memory: part }, ...filler(CANDIDATE_WINDOW_SIZE + 5)]);

        expect(await retrieve({ searchText: "AI KX-2291" })).toEqual([part]);
    });

    it("finds a memory by a serial longer than the index's 16 search terms", async () => {
        const serial = "A1-01-02-03-04-05-06-07-08-09-10-11-12-13-14-15-16";

        await seed([{ embeddingId: "emb-serial", lastConfirmedAt: 0, memory: `router serial ${serial}` }, ...filler(CANDIDATE_WINDOW_SIZE + 5)]);

        expect(await retrieve({ searchText: `where is ${serial}` })).toEqual([`router serial ${serial}`]);
    });

    it("finds a memory spelling a code another way: digits one by one, letter-digit groups, letter groups spaced", async () => {
        await seed([
            { embeddingId: "emb-locker", lastConfirmedAt: 0, memory: "station locker LK 4 7 1 9" },
            { embeddingId: "emb-robot", lastConfirmedAt: 0, memory: "the robot vacuum is R2-D2" },
            { embeddingId: "emb-fob", lastConfirmedAt: 0, memory: "the spare fob is ABC DEF 123" },
            ...filler(CANDIDATE_WINDOW_SIZE + 5),
        ]);

        expect(await retrieve({ searchText: "what is in LK-4719" })).toEqual(["station locker LK 4 7 1 9"]);
        expect(await retrieve({ searchText: "where does R2D2 charge" })).toEqual(["the robot vacuum is R2-D2"]);
        expect(await retrieve({ searchText: "which door does ABC-DEF123 open" })).toEqual(["the spare fob is ABC DEF 123"]);
    });

    it("scores the words of a search past its first 2,000 characters", async () => {
        await seed([{ memory: "descaled the kettle" }]);

        // The embedding reads the first 2,000 characters; the keyword score reads all of it.
        expect(await retrieve({ searchText: `${"the ".repeat(600)}kettle` })).toEqual(["descaled the kettle"]);
    });

    it("never finds by keyword a superseded row, a fact past its end date, or another bot's row", async () => {
        await harness.run(async (ctx: any) => {
            const base = { lastConfirmedAt: 0, source: "auto", type: "preference", updatedAt: 0, userId: USER };
            const newer = await ctx.db.insert("memories", { ...base, memory: "rides a bike" });

            await ctx.db.insert("memories", { ...base, memory: "bike serial WTU-38817, old note", supersededBy: newer });
            await ctx.db.insert("memories", { ...base, memory: "bike serial WTU-38817, lapsed", validUntil: "2020-01-01" });
            await ctx.db.insert("memories", { ...base, botId: "bot-b", memory: "bike serial WTU-38817, bot b" });
        });

        expect(await retrieve({ searchText: "whose serial is WTU-38817" })).toEqual([]);
        expect(await retrieve({ botId: "bot-b", searchText: "whose serial is WTU-38817" })).toEqual(["bike serial WTU-38817, bot b"]);
    });

    it("keeps the vector hits, and logs no warning or error, while the keyword index is still building", async () => {
        await seed([{ embeddingId: "emb-trip", memory: "went to the coast in May", type: "activity" }]);
        hits(["emb-trip", 0.9]);

        const real = registry.get("memory_functions:searchMemoriesByKeyword");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const error = vi.spyOn(console, "error").mockImplementation(() => {});

        registry.set(
            "memory_functions:searchMemoriesByKeyword",
            internalQuery
                .input({
                    activeOn: v.optional(v.number()),
                    terms: v.array(v.object({ code: v.boolean(), term: v.string(), tokens: v.array(v.string()) })),
                    userId: v.string(),
                })
                .query(async () => {
                    throw new LunoraError("SEARCH_INDEX_BUILDING", "search index is still backfilling");
                }),
        );

        try {
            expect(await retrieve()).toEqual(["went to the coast in May"]);
            expect(warn).not.toHaveBeenCalled();
            expect(error).not.toHaveBeenCalled();
        } finally {
            registry.set("memory_functions:searchMemoriesByKeyword", real);
        }
    });

    it("keeps the vector hits when the keyword search throws", async () => {
        await seed([{ embeddingId: "emb-trip", memory: "went to the coast in May", type: "activity" }]);
        hits(["emb-trip", 0.9]);

        const real = registry.get("memory_functions:searchMemoriesByKeyword");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        registry.set(
            "memory_functions:searchMemoriesByKeyword",
            internalQuery
                .input({
                    activeOn: v.optional(v.number()),
                    terms: v.array(v.object({ code: v.boolean(), term: v.string(), tokens: v.array(v.string()) })),
                    userId: v.string(),
                })
                .query(async () => {
                    throw new Error("index unavailable");
                }),
        );

        try {
            expect(await retrieve()).toEqual(["went to the coast in May"]);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining("Keyword search failed"), expect.anything());
        } finally {
            registry.set("memory_functions:searchMemoriesByKeyword", real);
        }
    });

    it("leaves out a hit on a fact past its end date", async () => {
        await seed([{ embeddingId: "emb-old", memory: "trip next week", type: "activity", validUntil: "2020-01-01" }, ...filler(CANDIDATE_WINDOW_SIZE + 5)]);
        hits(["emb-old", 0.95]);

        expect(await retrieve()).toEqual([]);
    });
});

describe("others' words", () => {
    /** What each returned row says of who wrote it, by its text. */
    const flags = async (searchText: string): Promise<Record<string, unknown>> => {
        const rows = (await harness.action(async (ctx: any) => await ctx.runAction(retrieveRelevantMemories, { searchText, userId: USER }))) as {
            memory: string;
            othersWrote?: true;
        }[];

        return Object.fromEntries(rows.map((row) => [row.memory, row.othersWrote]));
    };

    it("says which window row a sign-in not the owner's own wrote", async () => {
        await seed([
            { embeddingId: "emb-tea", memory: "likes green tea" },
            { embeddingId: "emb-matcha", memory: "likes matcha tea", othersWroteAt: 1 },
        ]);
        hits(["emb-tea", 0.9], ["emb-matcha", 0.9]);

        expect(await flags("what tea do I like")).toStrictEqual({ "likes green tea": undefined, "likes matcha tea": true });
    });

    it("says so of a vector hit outside the window", async () => {
        await seed([{ embeddingId: "emb-trip", memory: "went to the coast in May", othersWroteAt: 1, type: "activity" }, ...filler(CANDIDATE_WINDOW_SIZE + 5)]);
        hits(["emb-trip", 0.9]);

        expect(await flags("what did I do on my trip")).toStrictEqual({ "went to the coast in May": true });
    });

    it("says so of a keyword hit outside the window", async () => {
        const part = "ordered replacement part KX-2291 for the dishwasher";

        await seed([{ lastConfirmedAt: 0, memory: part, othersWroteAt: 1 }, ...filler(CANDIDATE_WINDOW_SIZE + 5)]);

        expect(await flags("did I already order KX-2291")).toStrictEqual({ [part]: true });
    });
});

describe("the asked time", () => {
    it("reads tomorrow in the run's timezone, else the user's stored one", async () => {
        // 23:30 UTC on the 27th: already the 28th in Berlin.
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.UTC(2026, 10, 27, 23, 30));

        try {
            await harness.run(async (ctx: any) => {
                const settings = await ctx.db
                    .query("userSettings")
                    .withIndex("by_userId", (q: any) => q.eq("userId", USER))
                    .unique();

                await ctx.db.patch("userSettings", settings._id, { timezone: "Europe/Berlin" });
            });
            await seed([
                { eventStart: "2026-11-28", memory: "dentist at nine", type: "activity" },
                { eventStart: "2026-11-29", memory: "haircut after work", type: "activity" },
            ]);

            expect(await retrieve({ searchText: "what is coming up tomorrow" })).toEqual(["haircut after work"]);
            expect(await retrieve({ searchText: "what is coming up tomorrow", timeZone: "UTC" })).toEqual(["dentist at nine"]);
            // `null`: the caller read no stored zone, so the stored Berlin one is not read again and the day is UTC's.
            expect(await retrieve({ searchText: "what is coming up tomorrow", timeZone: null })).toEqual(["dentist at nine"]);
            expect(await retrieve({ searchText: "what is coming up soon" })).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("search", () => {
    it("returns a memory below the injection floor, which the injection leaves out", async () => {
        await seed([{ embeddingId: "emb-loose", memory: "keeps a garden" }]);
        hits(["emb-loose", 0.4]);

        expect(await retrieve()).toEqual([]);
        expect(await retrieve({ limit: 5, search: true })).toEqual(["keeps a garden"]);
    });

    it("returns up to its own limit, past the 8 injected", async () => {
        const rows = Array.from({ length: 12 }, (_, i) => {
            return { embeddingId: `emb-${String(i)}`, memory: `fact ${String(i)}` };
        });

        await seed(rows);
        hits(...rows.map((row, i): [string, number] => [row.embeddingId, 0.9 - i / 100]));

        expect(await retrieve()).toHaveLength(8);
        expect(await retrieve({ limit: 10, search: true })).toHaveLength(SEARCH_MAX_RESULTS);
        expect(await retrieve({ limit: 3, search: true })).toHaveLength(3);
        expect(await retrieve({ headroom: true, search: true })).toHaveLength(12);
    });
});

describe("reranker", () => {
    /** Twelve relevant rows, scored in their order (cosine 0.90 down to 0.79). */
    const twelve = async (): Promise<string[]> => {
        const rows = Array.from({ length: 12 }, (_, i) => {
            return { embeddingId: `emb-${String(i)}`, memory: `row ${String(i)}` };
        });

        await seed(rows);
        hits(...rows.map((row, i): [string, number] => [row.embeddingId, 0.9 - i / 100]));

        return rows.map((row) => row.memory);
    };
    /** The reranker's answer: the row at `top` best, the rest in the order sent. */
    const reranked = (top: number, count = 12) =>
        gateway.mockImplementation(async () =>
            Response.json({
                results: Array.from({ length: count }, (_, index) => {
                    return { index, score: index === top ? 1 : -index };
                }),
            }),
        );

    it("injects the scored order and the reranker's fused by rank, from the 16 best", async () => {
        const rows = await twelve();

        reranked(11);

        // Row 11 is 12th by score and 1st for the reranker: by rank fused, it passes rows 5 to 7.
        expect(await retrieve({ searchText: "what rows do I have" })).toEqual([rows[0], rows[1], rows[2], rows[3], rows[4], rows[11], rows[5], rows[6]]);
        expect(gateway).toHaveBeenCalledTimes(1);

        const [url, init] = gateway.mock.calls[0]! as [string, RequestInit];

        expect(url).toBe("https://gateway.test/internal/rerank");
        expect(JSON.parse(init.body as string)).toEqual({ documents: rows, query: "what rows do I have", topN: 12 });
    });

    it("keeps the scored order when the reranker fails, times out or answers for only some rows", async () => {
        const rows = await twelve();
        const scored = rows.slice(0, 8);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        // 503: no reranker bound, silently.
        expect(await retrieve({ searchText: "what rows do I have" })).toEqual(scored);
        expect(warn).not.toHaveBeenCalled();

        gateway.mockRejectedValue(new DOMException("timed out", "TimeoutError"));
        expect(await retrieve({ searchText: "what rows do I have" })).toEqual(scored);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenLastCalledWith("[memory/retrieve] Rerank failed, keeping the scored order:", "TimeoutError");

        // Any other refusal logs its status, so a rejected request reads apart from a gateway fault.
        gateway.mockImplementation(async () => new Response("{}", { status: 400 }));
        expect(await retrieve({ searchText: "what rows do I have" })).toEqual(scored);
        expect(warn).toHaveBeenLastCalledWith("[memory/retrieve] Rerank failed, keeping the scored order:", "HTTP 400");

        reranked(11, 11);
        expect(await retrieve({ searchText: "what rows do I have" })).toEqual(scored);
        expect(warn).toHaveBeenCalledWith("[memory/retrieve] Rerank answered for", 11, "of", 12, "rows, keeping the scored order");

        gateway.mockImplementation(async () =>
            Response.json({
                results: rows.map((_, index) => {
                    return { index: index === 0 ? 1 : index, score: 1 };
                }),
            }),
        );
        expect(await retrieve({ searchText: "what rows do I have" })).toEqual(scored);

        gateway.mockImplementation(async () =>
            Response.json({
                results: [
                    null,
                    ...rows.slice(1).map((_, index) => {
                        return { index: index + 1, score: 1 };
                    }),
                ],
            }),
        );
        expect(await retrieve({ searchText: "what rows do I have" })).toEqual(scored);
        expect(gateway).toHaveBeenCalledTimes(6);
    });

    it("is not asked for a search, a question naming a time, a long prompt, a provider the rules exclude or 8 rows", async () => {
        await twelve();
        reranked(11);

        await retrieve({ search: true, searchText: "what rows do I have" });
        await retrieve({ searchText: "what rows did I have last week" });
        await retrieve({ searchText: `what rows do I have ${"and more ".repeat(40)}` });
        embeddingModelAllowed.mockReturnValue(false);
        await retrieve({ searchText: "what rows do I have" });
        expect(gateway).not.toHaveBeenCalled();

        embeddingModelAllowed.mockReturnValue(true);
        await retrieve({ searchText: "what rows do I have" });
        expect(gateway).toHaveBeenCalledTimes(1);
    });

    it("is not asked when no more rows than are injected clear the floor", async () => {
        const rows = Array.from({ length: 8 }, (_, i) => {
            return { embeddingId: `emb-${String(i)}`, memory: `row ${String(i)}` };
        });

        await seed(rows);
        hits(...rows.map((row, i): [string, number] => [row.embeddingId, 0.9 - i / 100]));
        reranked(7, 8);

        expect(await retrieve({ searchText: "what rows do I have" })).toEqual(rows.map((row) => row.memory));
        expect(gateway).not.toHaveBeenCalled();

        // A ninth relevant row: now there is something to choose, and the reranker is asked.
        await seed([{ embeddingId: "emb-8", memory: "row 8" }]);
        hits(...[...rows, { embeddingId: "emb-8" }].map((row, i): [string, number] => [row.embeddingId, 0.9 - i / 100]));
        await retrieve({ searchText: "what rows do I have" });
        expect(gateway).toHaveBeenCalledTimes(1);
    });
});

describe("an organization's model list", () => {
    const twelveRows = async (): Promise<void> => {
        const rows = Array.from({ length: 12 }, (_, i) => {
            return { embeddingId: `emb-${String(i)}`, memory: `row ${String(i)}` };
        });

        await seed(rows);
        hits(...rows.map((row, i): [string, number] => [row.embeddingId, 0.9 - i / 100]));
        gateway.mockImplementation(async () =>
            Response.json({
                results: Array.from({ length: 12 }, (_, index) => {
                    return { index, score: index === 11 ? 1 : -index };
                }),
            }),
        );
    };
    const part = "ordered replacement part KX-2291 for the dishwasher";
    const ask = async (organizationId?: string) => await retrieve({ searchText: "what rows do I have", ...(organizationId && { organizationId }) });

    it("reads no policy for a personal run, which embeds and reranks as before", async () => {
        await twelveRows();
        await ask();

        expect(organizationList).not.toHaveBeenCalled();
        expect(embedMany).toHaveBeenCalledTimes(1);
        expect(gateway).toHaveBeenCalledTimes(1);
    });

    it("sends neither the query nor the candidates to Workers AI when the providers do not name cloudflare", async () => {
        await twelveRows();
        organizationList.mockResolvedValue({ kind: "list", providers: ["openai"] });
        await ask("org-a");

        expect(embedMany).not.toHaveBeenCalled();
        expect(searchVectors).not.toHaveBeenCalled();
        expect(gateway).not.toHaveBeenCalled();
    });

    it("keeps finding a memory by keyword while the embedding model is refused", async () => {
        // Saved while the model was refused: no vector, so only the keyword search can reach it.
        await seed([{ lastConfirmedAt: 0, memory: part }, ...filler(CANDIDATE_WINDOW_SIZE + 5)]);
        organizationList.mockResolvedValue({ kind: "list", providers: ["openai"] });

        expect(await retrieve({ organizationId: "org-a", searchText: "did I already order KX-2291" })).toEqual([part]);
        expect(embedMany).not.toHaveBeenCalled();
    });

    it("applies the model list on its own: bge-m3 alone keeps the vectors and drops the rerank", async () => {
        await twelveRows();
        organizationList.mockResolvedValue({ allowed: ["bge-m3"], kind: "list", providers: ["cloudflare"] });
        await ask("org-a");

        expect(embedMany).toHaveBeenCalledTimes(1);
        expect(gateway).not.toHaveBeenCalled();
    });

    it("applies the model list on its own: bge-reranker-base alone keeps the rerank and drops the vectors", async () => {
        await twelveRows();
        organizationList.mockResolvedValue({ allowed: ["bge-reranker-base"], kind: "list" });
        await ask("org-a");

        expect(embedMany).not.toHaveBeenCalled();
        expect(gateway).not.toHaveBeenCalled();
    });

    it("drops both for a model list naming chat models only, and keeps both when it lists the two ids", async () => {
        await twelveRows();
        organizationList.mockResolvedValue({ allowed: ["openai/gpt-5"], kind: "list" });
        await ask("org-a");
        expect(embedMany).not.toHaveBeenCalled();
        expect(gateway).not.toHaveBeenCalled();

        organizationList.mockResolvedValue({ allowed: ["openai/gpt-5", "bge-m3", "bge-reranker-base"], kind: "list", providers: ["cloudflare"] });
        await ask("org-a");
        expect(embedMany).toHaveBeenCalledTimes(1);
        expect(gateway).toHaveBeenCalledTimes(1);
    });

    it("allows both for an organization with no list", async () => {
        await twelveRows();
        organizationList.mockResolvedValue({ kind: "none" });
        await ask("org-a");

        expect(embedMany).toHaveBeenCalledTimes(1);
        expect(gateway).toHaveBeenCalledTimes(1);
    });

    it("sends nothing to Workers AI for a chat that cannot be read, never reading it as a personal one", async () => {
        await twelveRows();
        const threadId = await harness.run(async (ctx: any) => {
            const id = await ctx.db.insert("threads", { status: "regular", title: "T", updatedAt: Date.now(), userId: USER });

            await ctx.db.delete("threads", id);

            return id;
        });

        await harness.action(async (ctx: any) => await ctx.runAction(retrieveRelevantMemories, { searchText: "what rows do I have", threadId, userId: USER }));

        expect(embedMany).not.toHaveBeenCalled();
        expect(gateway).not.toHaveBeenCalled();
    });

    it("sends nothing to Workers AI for a personal chat without reading a policy", async () => {
        await twelveRows();
        const threadId = await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { status: "regular", title: "T", updatedAt: Date.now(), userId: USER }),
        );

        await harness.action(async (ctx: any) => await ctx.runAction(retrieveRelevantMemories, { searchText: "what rows do I have", threadId, userId: USER }));

        expect(organizationList).not.toHaveBeenCalled();
        expect(embedMany).toHaveBeenCalledTimes(1);
    });

    it("fails closed when the policy cannot be read", async () => {
        await twelveRows();
        organizationList.mockRejectedValue(new Error("policy read failed"));
        await ask("org-a");

        expect(embedMany).not.toHaveBeenCalled();
        expect(gateway).not.toHaveBeenCalled();
    });
});

/**
 * Marks the shard's scope-key walk done, as `vector-scope.ts` does when it finishes (`done:<ms>`), and by default the index
 * verified against the rows (`verified:<ms>`, `verify-scope.ts`), which is what lets retrieval filter. `legacy` writes the
 * plain `done` an earlier deploy left; `verified: false` leaves the verification out.
 */
const markScopeWalkDone = async ({ legacy = false, verified = true } = {}): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("idempotencyClaims", {
            claimedAt: Date.now() - 1000,
            expiresAt: Date.now() + 86_400_000,
            key: USER,
            result: legacy ? "done" : `done:${String(Date.now() - 1000)}`,
            scope: SCOPE_CLAIM,
            userId: USER,
        });

        if (verified) {
            await ctx.db.insert("idempotencyClaims", {
                claimedAt: Date.now() - 500,
                expiresAt: Date.now() + 86_400_000,
                key: USER,
                result: `verified:${String(Date.now() - 500)}`,
                scope: VERIFIED_CLAIM,
                userId: USER,
            });
        }
    });
};

/** The `metadataFilter` of the vector query's last call, or `undefined` when it carried none. */
const lastMetadataFilter = (): unknown => (searchVectors.mock.lastCall?.[2] as { metadataFilter?: unknown }).metadataFilter;

describe("scope filter in the index", () => {
    it("filters the vector query by the user's own key once the shard's walk is done", async () => {
        await seed([{ embeddingId: "emb-trip", memory: "went to the coast in May", type: "activity" }]);
        await markScopeWalkDone();
        hits(["emb-trip", 0.9]);

        expect(await retrieve()).toEqual(["went to the coast in May"]);
        expect(searchVectors).toHaveBeenCalledTimes(1);
        expect(lastMetadataFilter()).toEqual({ memory_scope: { $in: ["u"] } });
        expect(searchVectors).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ limit: VECTOR_FETCH_K }));
    });

    it("passes a bot chat's key and the user's own", async () => {
        await seed([{ botId: "bot-a", embeddingId: "emb-bot", memory: "bot a fact" }]);
        await markScopeWalkDone();
        hits(["emb-bot", 0.9]);

        expect(await retrieve({ botId: "bot-a" })).toEqual(["bot a fact"]);
        expect(lastMetadataFilter()).toEqual({ memory_scope: { $in: ["b:bot-a", "u"] } });
    });

    it("asks again without the filter when the verification is dropped while the filtered query is in flight", async () => {
        await seed([{ embeddingId: "emb-trip", memory: "went to the coast in May", type: "activity" }]);
        await markScopeWalkDone();
        searchVectors.mockImplementation(async (_context: unknown, _vector: unknown, args: { metadataFilter?: unknown }) => {
            // An account merge restarts the walk: its claims are removed.
            await harness.run(async (ctx: any) => {
                const claims = await ctx.db.query("idempotencyClaims").collect();

                for (const claim of claims) {
                    await ctx.db.delete("idempotencyClaims", claim._id);
                }
            });

            return args.metadataFilter === undefined ? [{ _id: "emb-trip", _score: 0.9 }] : [];
        });

        expect(await retrieve()).toEqual(["went to the coast in May"]);
        expect(searchVectors).toHaveBeenCalledTimes(2);
        expect(lastMetadataFilter()).toBeUndefined();
    });

    it("sends no filter until the walk is done", async () => {
        await seed([{ embeddingId: "emb-trip", memory: "went to the coast in May", type: "activity" }]);
        hits(["emb-trip", 0.9]);

        expect(await retrieve()).toEqual(["went to the coast in May"]);
        expect(searchVectors).toHaveBeenCalledTimes(1);
        expect(lastMetadataFilter()).toBeUndefined();
    });

    it("sends no filter for a walk done long ago until the index is verified, and filters from then on", async () => {
        await seed([{ embeddingId: "emb-trip", memory: "went to the coast in May", type: "activity" }]);
        await markScopeWalkDone({ verified: false });
        await harness.run(async (ctx: any) => {
            const claim = await ctx.db.query("idempotencyClaims").first();

            // A week after the walk finished: time alone does not repair a vector whose upsert failed.
            await ctx.db.patch("idempotencyClaims", claim._id, { result: `done:${String(Date.now() - 7 * 24 * 60 * 60 * 1000)}` });
        });
        hits(["emb-trip", 0.9]);

        expect(await retrieve()).toEqual(["went to the coast in May"]);
        expect(lastMetadataFilter()).toBeUndefined();

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("idempotencyClaims", {
                claimedAt: Date.now(),
                expiresAt: Date.now() + 86_400_000,
                key: USER,
                result: `verified:${String(Date.now())}`,
                scope: VERIFIED_CLAIM,
                userId: USER,
            });
        });

        expect(await retrieve()).toEqual(["went to the coast in May"]);
        expect(lastMetadataFilter()).toEqual({ memory_scope: { $in: ["u"] } });
    });

    it("never filters on a plain done, however long ago its walk began: when it ended is unknown", async () => {
        await seed([{ embeddingId: "emb-trip", memory: "went to the coast in May", type: "activity" }]);
        await markScopeWalkDone({ legacy: true });
        hits(["emb-trip", 0.9]);

        await retrieve();

        expect(lastMetadataFilter()).toBeUndefined();
    });

    it("still drops a hit of another scope that a filtered query returns", async () => {
        await seed([{ botId: "bot-b", embeddingId: "emb-b", memory: "bot b fact" }]);
        await markScopeWalkDone();
        hits(["emb-b", 0.95]);

        expect(await retrieve()).toEqual([]);
    });

    it("searches no vectors when memory is off, though the walk is done", async () => {
        await harness.run(async (ctx: any) => {
            const settings = await ctx.db.query("userSettings").first();

            await ctx.db.patch("userSettings", settings._id, { memoryEnabled: false });
        });
        await markScopeWalkDone();

        expect(await retrieve()).toEqual([]);
        expect(searchVectors).not.toHaveBeenCalled();
    });
});

describe("injection log", () => {
    /** The run's `memory.inject` events, from an injection or a search. */
    const injectEvents = async (args: { search?: boolean; searchText?: string } = {}): Promise<unknown[]> => {
        const events: unknown[] = [];

        await harness.action(async (ctx: any) => {
            vi.spyOn(ctx.log, "event").mockImplementation((...call: unknown[]) => {
                if (call[0] === "memory.inject") {
                    events.push(call[1]);
                }
            });

            return await ctx.runAction(retrieveRelevantMemories, { searchText: "what did I do on my trip", userId: USER, ...args });
        });

        return events;
    };

    it("logs counts and the best cosine of each injection, rows past the 8 injected included, and no text", async () => {
        const rows = Array.from({ length: 12 }, (_, i) => {
            return { embeddingId: `emb-${String(i)}`, memory: `secret row ${String(i)}` };
        });

        await seed([...rows, { embeddingId: "emb-low", memory: "keeps a garden" }]);
        hits(...rows.map((row, i): [string, number] => [row.embeddingId, 0.904 - i / 100]), ["emb-low", 0.3]);

        expect(await injectEvents({ searchText: "what rows do I have" })).toStrictEqual([
            { abstained: false, cleared: 12, injected: 8, scopeFiltered: false, topCosine: 0.9, vectorFetched: 13, vectorHits: 13, vectorSearch: true },
        ]);
    });

    it("logs an abstaining run with its best cosine, and one without a vector search without any", async () => {
        await seed([{ embeddingId: "emb-loose", memory: "keeps a garden" }]);
        hits(["emb-loose", 0.4]);

        expect(await injectEvents()).toStrictEqual([
            { abstained: true, cleared: 0, injected: 0, scopeFiltered: false, topCosine: 0.4, vectorFetched: 1, vectorHits: 1, vectorSearch: true },
        ]);

        embeddingModelAllowed.mockReturnValue(false);

        expect(await injectEvents()).toStrictEqual([
            { abstained: true, cleared: 0, injected: 0, scopeFiltered: false, vectorFetched: 0, vectorHits: 0, vectorSearch: false },
        ]);
    });

    it("logs whether the scope filter ran, and how many hits the index returned against how many were kept", async () => {
        await seed([
            { botId: "bot-b", embeddingId: "emb-b", memory: "bot b fact" },
            { embeddingId: "emb-own", memory: "keeps a garden" },
        ]);
        await markScopeWalkDone();
        hits(["emb-b", 0.95], ["emb-own", 0.8]);

        expect(await injectEvents()).toStrictEqual([
            { abstained: false, cleared: 1, injected: 1, scopeFiltered: true, topCosine: 0.8, vectorFetched: 2, vectorHits: 1, vectorSearch: true },
        ]);
    });

    it("keeps only the best 30 in-scope hits of a filtered fetch that also holds other scopes' rows (the second guard)", async () => {
        const own = Array.from({ length: VECTOR_TOP_K }, (_, i) => {
            return { embeddingId: `emb-own-${String(i)}`, memory: `own fact ${String(i)}` };
        });
        const foreign = Array.from({ length: 40 }, (_, i) => {
            return { botId: "bot-b", embeddingId: `emb-b-${String(i)}`, memory: `bot b fact ${String(i)}` };
        });

        await seed([...own, ...foreign]);
        await markScopeWalkDone();
        hits(
            ...foreign.map((row, i): [string, number] => [row.embeddingId, 0.99 - i / 1000]),
            ...own.map((row, i): [string, number] => [row.embeddingId, 0.8 - i / 1000]),
        );

        // The index returned 70, the cut kept the 30 of the chat's own, so it is full (decisive) and none of bot b's scored.
        expect(await injectEvents({ searchText: "what facts do I have" })).toMatchObject([
            { scopeFiltered: true, topCosine: 0.8, vectorFetched: 70, vectorHits: VECTOR_TOP_K },
        ]);
        const injected = await retrieve({ searchText: "what facts do I have" });

        expect(injected.length).toBeGreaterThan(0);
        expect(injected.every((memory) => memory.startsWith("own fact"))).toBe(true);
    });

    /** A memory whose vector row exists, created `ageMs` ago; the memory's own last confirmation is `confirmedAgoMs` ago. */
    const seedWithVector = async (memory: string, { ageMs, confirmedAgoMs }: { ageMs: number; confirmedAgoMs: number }): Promise<void> => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() - ageMs);

        try {
            await harness.run(async (ctx: any) => {
                const vectorId = await ctx.db.insert("embeddings_1024", {
                    model: "bge-m3",
                    table: "memories",
                    userId: USER,
                    vector: Array.from({ length: 1024 }, (_, index) => (index === 0 ? 1 : 0)),
                });

                await ctx.db.insert("memories", {
                    embeddingId: vectorId,
                    lastConfirmedAt: Date.now() + ageMs - confirmedAgoMs,
                    memory,
                    source: "auto",
                    type: "preference",
                    updatedAt: Date.now(),
                    userId: USER,
                });
            });
        } finally {
            vi.useRealTimers();
        }
    };

    const emptyFilterNames = async (): Promise<string[]> => {
        const events = await emptyFilterEvents();

        return events.map(([name]) => name);
    };

    const emptyFilterEvents = async (): Promise<[string, unknown][]> => {
        const events: [string, unknown][] = [];

        await harness.action(async (ctx: any) => {
            vi.spyOn(ctx.log, "event").mockImplementation((...call: unknown[]) => {
                events.push([call[0] as string, call[1]]);
            });

            return await ctx.runAction(retrieveRelevantMemories, { searchText: "what did I do on my trip", userId: USER });
        });

        return events;
    };

    it("logs a count-only event when a filtered query returns nothing though the window holds a vector old enough to be searchable", async () => {
        await seedWithVector("secret garden text", { ageMs: 60 * 60 * 1000, confirmedAgoMs: 60 * 60 * 1000 });
        await seed([{ memory: "no vector here" }]);
        await markScopeWalkDone();

        const events = await emptyFilterEvents();

        expect(events.find(([name]) => name === "memory.scope_filter_empty")).toEqual(["memory.scope_filter_empty", { embeddedInWindow: 1, keys: 1 }]);
        expect(JSON.stringify(events)).not.toContain("secret garden text");
    });

    it("counts the vector's age, not the memory's last confirmation", async () => {
        await markScopeWalkDone();

        // Reworded long after it was first confirmed long ago: the new vector is a minute old, so indexing lag is no signal.
        await seedWithVector("reworded fact", { ageMs: 60 * 1000, confirmedAgoMs: 24 * 60 * 60 * 1000 });

        expect(await emptyFilterNames()).not.toContain("memory.scope_filter_empty");

        // Reconfirmed just now with an old vector that is missing from the index: that is the signal.
        await seedWithVector("old vector", { ageMs: 24 * 60 * 60 * 1000, confirmedAgoMs: 0 });

        const events = await emptyFilterEvents();

        expect(events.find(([name]) => name === "memory.scope_filter_empty")).toEqual(["memory.scope_filter_empty", { embeddedInWindow: 1, keys: 1 }]);
    });

    it("logs no empty-filter event for an unfiltered query, a window without vectors, or a vector row that is gone", async () => {
        await seed([{ embeddingId: "emb-gone", lastConfirmedAt: 0, memory: "keeps a garden" }]);

        expect(await emptyFilterNames()).not.toContain("memory.scope_filter_empty");

        await markScopeWalkDone();

        // The row names a vector that is not there: its age is unknown, not mature.
        expect(await emptyFilterNames()).not.toContain("memory.scope_filter_empty");

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.query("memories").first();

            await ctx.db.delete("memories", row._id);
        });
        await seed([{ memory: "no vector here" }]);

        expect(await emptyFilterNames()).not.toContain("memory.scope_filter_empty");
    });

    it("logs nothing for a search", async () => {
        await seed([{ embeddingId: "emb-loose", memory: "keeps a garden" }]);
        hits(["emb-loose", 0.4]);

        expect(await injectEvents({ search: true })).toStrictEqual([]);
    });
});
