/**
 * Offline retrieval eval: every labelled query runs through the production candidate window and `rankMemories`, with
 * the embedding model replaced by the fixture's deterministic topic vectors (`__fixtures__/README.md`). The floors
 * below are the current numbers; a change to retrieval that lowers one of them has to say why in its own pull request.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
    CANDIDATE_WINDOW_SIZE,
    fuseSearchHits,
    isUsableOn,
    KEYWORD_LOOKUP_LIMIT,
    keywordLookupOf,
    keywordLookupTerms,
    lookupSearchesOf,
    keywordSignalsFor,
    memoryScopeKey,
    rankMemories,
    RERANK_CANDIDATES,
    rerankMemories,
    rowScope,
    scopesOf,
    selectCandidateWindow,
    topKeywordHits,
    topScopedHits,
    VECTOR_FETCH_K,
    vectorCutIsFull,
    withSearchHits,
} from "./retrieve-ranking";
import type { RankedMemory } from "./retrieve-ranking";
import { searchTokensOf } from "../lib/search-tokens";
import { timeWindowOf } from "./time-window";

const DAY_MS = 86_400_000;

type Tags = Record<string, number>;

interface FixtureMemory {
    ageDays: number;
    botId?: string;
    confidence: number;
    createdDays: number;
    eventStart?: string;
    id: string;
    importance: number;
    noVector?: boolean;
    pinned?: boolean;
    /** A project's row (no bot): never the user's own, so no query of this fixture reads it. */
    projectId?: string;
    supersededBy?: string;
    tags: Tags;
    text: string;
    type: string;
    validUntil?: string;
}

interface FixtureQuery {
    asBot?: string;
    category: Category;
    expected: string[];
    id: string;
    persona: string;
    /**
     * `identifier`: a code of a format `exact` lacks, or one nobody has that shares its parts. `datedPhrases`: a `dated`
     * question in a phrasing added later. `german`: a `single` question asked in German of a fact stored in English.
     * `dilution`: a question of the seventh persona, whose vector fetch 20 projects' rows crowd. Each is reported on its own.
     */
    slice?: "datedPhrases" | "dilution" | "german" | "identifier";
    tags: Tags;
    text: string;
    /** The time a `dated` question asks about, as the generator wrote it (never read from the parser). */
    window?: { end: string; start: string };
}

interface Fixture {
    meta: { dimensions: number; now: number; today: string };
    personas: { botId: string; id: string; memories: FixtureMemory[]; userId: string }[];
    queries: FixtureQuery[];
}

type Category = "abstain" | "dated" | "exact" | "multi" | "single" | "temporal" | "update";
/**
 * A category, `datedAbstain` (the sixth persona's questions that name a time but ask about something nobody mentioned)
 * or a slice a query names (`FixtureQuery.slice`): `identifier`, and `datedPhrases` (`dated` questions in phrasings
 * added later: a short question, two ISO dates, part of a month, a range), so the first 25 `dated` keep their numbers.
 */
type Slice = Category | "datedAbstain" | "datedPhrases" | "dilution" | "german" | "identifier";
const CATEGORIES: Category[] = ["single", "multi", "temporal", "update", "exact", "abstain", "dated"];
const SLICES: Slice[] = [...CATEGORIES, "datedAbstain", "datedPhrases", "identifier", "german", "dilution"];
/** The 180 queries of the first five personas; the sixth's, the seventh's and the `identifier` ones are reported on their own, never in `overall`. */
const isOverall = (query: FixtureQuery): boolean => query.persona !== "p6" && query.slice === undefined;
const sliceOf = (query: FixtureQuery): Slice => query.slice ?? (query.persona === "p6" && query.category === "abstain" ? "datedAbstain" : query.category);

const fixture = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "__fixtures__/retrieval-eval.json"), "utf8")) as Fixture;
const { now, today } = fixture.meta;

const unitVector = (tags: Tags): number[] => {
    const vector = Array.from({ length: fixture.meta.dimensions }, (_, dimension) => tags[dimension] ?? 0);
    const norm = Math.hypot(...vector);

    return vector.map((x) => x / norm);
};

const cosine = (a: number[], b: number[]): number => a.reduce((sum, x, i) => sum + x * b[i]!, 0);

/**
 * A real model's vectors in place of the tags, for a measurement by hand (`__fixtures__/README.md`): `MEMORY_EVAL_VECTORS`
 * names a JSON file of `{ memories: { [id]: { text } }, queries: { [id]: number[] } }`, each vector normalised. Unset,
 * as in CI, the tags decide, and the floors below are theirs.
 */
const realVectors = process.env["MEMORY_EVAL_VECTORS"]
    ? (JSON.parse(readFileSync(process.env["MEMORY_EVAL_VECTORS"], "utf8")) as {
          memories: Record<string, { text: number[] }>;
          queries: Record<string, number[]>;
      })
    : undefined;

/**
 * The reranker's score for each question and each row it is sent, by question id, then by the text it scored
 * (`__fixtures__/score-reranker.mjs`); `MEMORY_EVAL_RERANK` names another file, for the vectors above. A question whose
 * text or rows changed since the file was written (a row it never scored, or one reworded) is answered as production
 * answers a failed reranker: in the scored order.
 */
const rerankScores = JSON.parse(
    readFileSync(process.env["MEMORY_EVAL_RERANK"] ?? join(dirname(fileURLToPath(import.meta.url)), "__fixtures__/retrieval-eval-rerank.json"), "utf8"),
) as Record<string, { query: string; scores: Record<string, number> } | undefined>;

/** A question as injection sends it to the reranker: `agent-run.ts` trims and lowercases it, its retrieval cache key. */
const rerankQueryOf = (query: { text: string }): string => query.text.trim().toLowerCase();

/** The rows each question sends the reranker, written to `MEMORY_EVAL_RERANK_DUMP` for `score-reranker.mjs`. */
const rerankDump: Record<string, { docs: { id: string; text: string }[]; query: string }> = {};

/**
 * What the search index answers one search with: every row holding each of its tokens (the last as a prefix), most
 * occurrences first, then newest, cut to what a lookup reads.
 */
const indexSearch = <T extends { _creationTime: number; _id: string; memory: string }>(rows: T[], search: string): T[] => {
    const asked = search.split(" ");
    const occurrences = (tokens: string[], wanted: string, index: number): number =>
        tokens.filter((token) => (index === asked.length - 1 ? token.startsWith(wanted) : token === wanted)).length;

    return rows
        .map((m) => {
            const tokens = searchTokensOf(m.memory);
            const counts = asked.map((wanted, index) => occurrences(tokens, wanted, index));

            return { m, tf: counts.every((count) => count > 0) ? counts.reduce((sum, count) => sum + count, 0) : 0 };
        })
        .filter(({ tf }) => tf > 0)
        .toSorted((a, b) => b.tf - a.tf || b.m._creationTime - a.m._creationTime || (a.m._id < b.m._id ? -1 : 1))
        .slice(0, KEYWORD_LOOKUP_LIMIT)
        .map(({ m }) => m);
};

/**
 * One query as retrieval runs it: the window, the vector hits (top K over the chat's scopes, or over all of the user's vectors unfiltered), the keyword hits
 * (one search-index lookup per salient term), the ranking. Without `vectors` no vector search ran (the model refused,
 * the index failed): the window and the keyword hits, ranked by keyword. Without `time` the asked time is not read. With
 * `rerank` the best `RERANK_CANDIDATES` go through `rerankMemories` with the stored scores, unless the question names a
 * time, as `retrieve.ts` decides. `projects` is a control: `scoped` (the default) keeps each project's rows as production does,
 * `absent` drops them, and `stripped` reads each as the user's own, as if scope were ignored. `scopeFiltered` (the default)
 * is the vector query of a shard whose key walk is done: the index keeps only rows whose `memory_scope` is one of the chat's
 * before its top-K cut. `false` is the query before the walk is done (the whole user's vectors, scope kept afterwards).
 */
const run = (
    query: FixtureQuery,
    vectors = true,
    time = true,
    rerank = true,
    projects: "absent" | "scoped" | "stripped" = "scoped",
    scopeFiltered = true,
): { fetched: string[]; ids: string[]; inWindow: Set<string>; keywordProjectRows: number; ranked: RankedMemory[] } => {
    const persona = fixture.personas.find((p) => p.id === query.persona)!;
    const rows = (projects === "absent" ? persona.memories.filter((m) => m.projectId === undefined) : persona.memories).map((m) => {
        return {
            ...m,
            ...(projects === "stripped" && { projectId: undefined }),
            _creationTime: now - m.createdDays * DAY_MS,
            _id: m.id,
            embeddingId: m.noVector ? undefined : m.id,
            lastConfirmedAt: now - m.ageDays * DAY_MS,
            memory: m.text,
        };
    });
    const queryVector = realVectors?.queries[query.id] ?? unitVector(query.tags);

    // The vector index holds every row of the user that has an embedding: other bots', expired and superseded ones too, unless
    // the query filters scope (`scopeFiltered`), which cuts to the chat's scopes before the top-K. The lookup then drops
    // a superseded row, so it uses up a hit slot and scores nothing.
    const scope = { botId: query.asBot, includeUserWide: query.asBot !== undefined };
    const scopeKeys = new Set(scopesOf(scope).flatMap((pair) => memoryScopeKey(pair) ?? []));
    const hits = rows
        .filter((m) => !m.noVector && (!scopeFiltered || scopeKeys.has(memoryScopeKey(rowScope(m)) ?? "")))
        .map((m) => {
            return { cosine: cosine(queryVector, realVectors?.memories[m.id]!.text ?? unitVector(m.tags)), id: m.id };
        })
        .toSorted((a, b) => b.cosine - a.cosine || (a.id < b.id ? -1 : 1))
        .slice(0, vectors ? VECTOR_FETCH_K : 0);
    const superseded = new Set(rows.filter((m) => m.supersededBy).map((m) => m.id));
    const active = rows.filter((m) => !m.supersededBy);
    // The lookup drops a superseded row and an expired one (not pinned), then production keeps the best VECTOR_TOP_K hits of the chat's own scopes.
    const byId = new Map(active.filter((m) => isUsableOn(m, today)).map((m) => [m._id, m]));
    const scoped = topScopedHits(
        hits
            .filter((h) => !superseded.has(h.id) && byId.has(h.id))
            .map((h) => {
                return { botId: byId.get(h.id)!.botId, projectId: byId.get(h.id)!.projectId, ...h };
            }),
        scope,
    );
    const vectorScores = new Map(scoped.map((h) => [h.id, h.cosine]));

    const window = selectCandidateWindow(active, { ...scope, limit: CANDIDATE_WINDOW_SIZE, today });

    // The search index, as it answers each term's lookup: every row of the user (other bots', superseded and expired
    // ones too) holding all of the term's tokens (the last as a prefix), most occurrences first, then newest, cut to what
    // a lookup reads; the lookup then keeps the whole-token, usable, in-scope rows (`keywordLookupOf`, as production).
    let keywordProjectRows = 0;
    const lookups = keywordLookupTerms(query.text).map((term) => {
        // What production asks the index for (`lookupSearchesOf`): one search per spelling, each read to the limit.
        const pages = lookupSearchesOf(term).map((search) => indexSearch(rows, search));

        keywordProjectRows += pages.flat().filter((row) => row.projectId !== undefined).length;

        return keywordLookupOf(term, pages, scope, today);
    });

    // Production adds the hits the window lacks (vector hits read by embedding id, best first, fused with the keyword
    // hits), kept only in scope and in effect.
    const candidates = withSearchHits(
        window,
        fuseSearchHits(
            scoped.map((h) => byId.get(h.id)!),
            topKeywordHits(lookups, window.length),
        ),
        { ...scope, today },
    );

    const pool = rankMemories({
        candidates,
        limit: RERANK_CANDIDATES,
        ...keywordSignalsFor(candidates, query.text, lookups),
        now,
        ...(time && { timeWindow: timeWindowOf(query.text, today) }),
        vectorScores,
        vectorSearched: vectorCutIsFull(scoped),
    });

    if (vectors && time) {
        rerankDump[query.id] = {
            docs: pool.map((m) => {
                return { id: m.memoryId, text: m.memory };
            }),
            query: rerankQueryOf(query),
        };
    }

    const stored = rerank && timeWindowOf(query.text, today) === undefined ? rerankScores[query.id] : undefined;
    const scores =
        stored?.query === rerankQueryOf(query) && pool.every((m) => stored.scores[m.memory] !== undefined)
            ? pool.map((m, index) => {
                  return { index, score: stored.scores[m.memory]! };
              })
            : null;
    const ranked = rerankMemories(pool, scores);

    return {
        fetched: hits.map((h) => h.id),
        ids: ranked.map((m) => m.memoryId),
        inWindow: new Set(candidates.map((m) => m._id)),
        keywordProjectRows,
        ranked,
    };
};

interface Totals {
    abstainEmpty: number;
    abstainQueries: number;
    emptyQueries: number;
    injected: number;
    inWindow: number;
    ndcg: number;
    offTopic: number;
    queries: number;
    recall: number;
}

const empty = (): Totals => {
    return { abstainEmpty: 0, abstainQueries: 0, emptyQueries: 0, injected: 0, inWindow: 0, ndcg: 0, offTopic: 0, queries: 0, recall: 0 };
};

const record = (totals: Totals, query: FixtureQuery, ids: string[], inWindow: Set<string>) => {
    const expected = new Set(query.expected);

    totals.injected += ids.length;
    totals.offTopic += ids.filter((id) => !expected.has(id)).length;
    totals.emptyQueries += ids.length === 0 ? 1 : 0;

    if (expected.size === 0) {
        totals.abstainQueries += 1;
        totals.abstainEmpty += ids.length === 0 ? 1 : 0;

        return;
    }

    totals.queries += 1;
    totals.inWindow += query.expected.filter((id) => inWindow.has(id)).length / expected.size;
    totals.recall += ids.filter((id) => expected.has(id)).length / expected.size;

    const gain = ids.reduce((sum, id, rank) => sum + (expected.has(id) ? 1 / Math.log2(rank + 2) : 0), 0);
    const ideal = [...expected].reduce((sum, _id, rank) => sum + 1 / Math.log2(rank + 2), 0);

    totals.ndcg += gain / ideal;
};

const summary = (totals: Totals) => {
    return {
        // Of the queries that inject nothing, the share labelled abstain; undefined when every query injects something.
        abstainPrecision: totals.emptyQueries === 0 ? undefined : totals.abstainEmpty / totals.emptyQueries,
        // Share of never-mentioned (abstain-labelled) queries that inject nothing.
        abstainRate: totals.abstainQueries === 0 ? undefined : totals.abstainEmpty / totals.abstainQueries,
        inWindow: totals.queries === 0 ? undefined : totals.inWindow / totals.queries,
        meanInjected: totals.injected / (totals.queries + totals.abstainQueries),
        ndcgAt8: totals.queries === 0 ? undefined : totals.ndcg / totals.queries,
        offTopicRate: totals.injected === 0 ? 0 : totals.offTopic / totals.injected,
        recallAt8: totals.queries === 0 ? undefined : totals.recall / totals.queries,
    };
};

/**
 * The numbers measured with the current retrieval, recorded in `__fixtures__/README.md`. A metric may move by `TOLERANCE`
 * before the test fails (the off-topic rate is a ceiling, the rest are floors). Raise a number after a retrieval
 * improvement; lowering one needs a reason.
 */
const TOLERANCE = 0.02;

interface Floor {
    inWindow?: number;
    ndcgAt8?: number;
    offTopicRate: number;
    recallAt8?: number;
}
const BASELINE: Record<"datedPhrases" | "german" | "overall" | Category, Floor> & {
    dilution: Required<Floor> & { abstainRate: number };
    identifier: Required<Floor> & { abstainRate: number };
    overall: Required<Floor> & { abstainPrecision: number; abstainRate: number };
} = {
    abstain: { offTopicRate: 1 },
    dated: { inWindow: 1, ndcgAt8: 0.956, offTopicRate: 0.699, recallAt8: 1 },
    // Recall@8 0.727 without the asked time. The eval ranks, so it skips no short question: that `tomorrow?` reaches
    // retrieval at all is `agent-run.load-context.test.ts`.
    datedPhrases: { inWindow: 1, ndcgAt8: 0.993, offTopicRate: 0.75, recallAt8: 1 },
    // Recall@8 1.000, NDCG@8 0.766, expected in window 1.000 and off-topic rate 0.846, the numbers of the control with the
    // project rows left out: the vector query filters `memory_scope` inside the index, so 20 projects' 1,000 rows no longer fill
    // the 90-hit fetch. Before the walk of a shard's keys is done the query is unfiltered and the slice measured 0.500 / 0.345 /
    // 0.625 / 0.778 (`run` with `scopeFiltered` false; the dilution test below holds that too).
    dilution: { abstainRate: 1, inWindow: 1, ndcgAt8: 0.766, offTopicRate: 0.846, recallAt8: 1 },
    exact: { inWindow: 1, ndcgAt8: 1, offTopicRate: 0.048, recallAt8: 1 },
    // 0.758 NDCG@8 without the reranker, which reads the German question beside the English row (0.520 from 0.497 with
    // real vectors).
    german: { inWindow: 1, ndcgAt8: 0.743, offTopicRate: 0.882, recallAt8: 0.9 },
    // 0.500 / 0.500 / 0.750 (Recall@8, NDCG@8, abstain rate) before these formats were identifiers.
    identifier: { abstainRate: 1, inWindow: 1, ndcgAt8: 1, offTopicRate: 0, recallAt8: 1 },
    // 0.725 / 0.883 (NDCG@8, Recall@8) without the reranker: it orders the two facts higher, and in one question puts a
    // third row of the topic above the second fact, out of the 8.
    multi: { inWindow: 1, ndcgAt8: 0.764, offTopicRate: 0.775, recallAt8: 0.867 },
    // Abstain rate 0.933: a bare number is no identifier, so "is parcel 52690 mine" is answered with the user's own
    // parcel note (ends in 77314) instead of nothing.
    // NDCG@8 0.853 and Recall@8 0.957 without the reranker (`rerankMemories`), which trades one `single` question's row and
    // one `multi` row out of the 8 for a better order: with real vectors (README) it gains in both.
    overall: { abstainPrecision: 1, abstainRate: 0.933, inWindow: 1, ndcgAt8: 0.885, offTopicRate: 0.838, recallAt8: 0.947 },
    // 0.822 / 0.940 without the reranker; "what was my last ride like" loses its row to a low-signal row of the topic.
    single: { inWindow: 1, ndcgAt8: 0.853, offTopicRate: 0.883, recallAt8: 0.92 },
    // NDCG@8 0.715 before the asked time was read: the month's event now ranks first.
    temporal: { inWindow: 1, ndcgAt8: 1, offTopicRate: 0.872, recallAt8: 1 },
    // 0.776 without the reranker: the newest statement now ranks above the older one more often.
    update: { inWindow: 1, ndcgAt8: 0.876, offTopicRate: 0.873, recallAt8: 1 },
};

// Each test walks every question once or more, ranking each in full: CPU work that outlasts the default 5 s on a shared CI runner.
describe("memory retrieval eval", { timeout: 20_000 }, () => {
    const overall = empty();
    const byCategory = new Map(SLICES.map((c) => [c, empty()]));
    /** Every question ranked as production ranks it, once, for the tests below to compare against. */
    const ranked = new Map<string, ReturnType<typeof run>>();
    /** The same question unfiltered and without a vector search, computed once for the isolation and equality tests that share it. */
    const memo = new Map<string, ReturnType<typeof run>>();
    const cached = (query: FixtureQuery, variant: "no-vector" | "unfiltered"): ReturnType<typeof run> => {
        const key = `${variant}:${query.id}`;

        if (!memo.has(key)) {
            memo.set(key, variant === "unfiltered" ? run(query, true, true, true, "scoped", false) : run(query, false));
        }

        return memo.get(key)!;
    };
    const projectRows = new Set(fixture.personas.flatMap((p) => p.memories.filter((m) => m.projectId !== undefined).map((m) => m.id)));

    for (const query of fixture.queries) {
        ranked.set(query.id, run(query));

        const { ids, inWindow } = ranked.get(query.id)!;

        if (isOverall(query)) {
            record(overall, query, ids, inWindow);
        }

        record(byCategory.get(sliceOf(query))!, query, ids, inWindow);
    }

    const results = { overall: summary(overall), ...Object.fromEntries(SLICES.map((c) => [c, summary(byCategory.get(c)!)])) } as Record<
        string,
        ReturnType<typeof summary>
    >;

    it("covers personas past the candidate window, every type and every category", () => {
        expect(fixture.personas).toHaveLength(7);
        expect(fixture.queries.filter((query) => isOverall(query))).toHaveLength(180);

        // The seventh persona (`dilution`) is checked on its own below; these hold for the six before it.
        for (const persona of fixture.personas.slice(0, 6)) {
            const own = persona.memories.filter((m) => !m.botId && !m.projectId && !m.supersededBy);

            expect(persona.memories.length).toBeGreaterThanOrEqual(150);
            expect(persona.memories.length).toBeLessThanOrEqual(400);
            expect(own.length).toBeGreaterThan(CANDIDATE_WINDOW_SIZE);
            expect(new Set(persona.memories.map((m) => m.type))).toEqual(new Set(["activity", "context", "experience", "identity", "preference"]));
            expect(persona.memories.some((m) => m.pinned)).toBe(true);
            expect(persona.memories.some((m) => m.supersededBy)).toBe(true);
            expect(persona.memories.some((m) => m.validUntil && m.validUntil < today)).toBe(true);
            expect(persona.memories.some((m) => m.eventStart)).toBe(true);
            expect(new Set(persona.memories.map((m) => m.botId).filter(Boolean))).toEqual(new Set(["bot-a", "bot-b"]));
        }

        const ids = new Set(fixture.personas.flatMap((p) => p.memories.map((m) => m.id)));

        expect(ids.size).toBe(fixture.personas.reduce((n, p) => n + p.memories.length, 0));

        for (const category of CATEGORIES) {
            expect(fixture.queries.filter((q) => q.category === category).length).toBeGreaterThanOrEqual(20);
        }

        for (const persona of fixture.personas) {
            for (const m of persona.memories) {
                // created <= last confirmed <= today (ages count back from `now`)
                expect(m.ageDays >= 0 && m.createdDays >= m.ageDays, `${m.id} created before it was last confirmed, and not in the future`).toBe(true);
            }
        }

        // A row lives in one scope: a bot's or a project's, never both. A project's row is never the answer to a question.
        expect(fixture.personas.flatMap((p) => p.memories).filter((m) => m.botId !== undefined && m.projectId !== undefined)).toEqual([]);
        expect(fixture.queries.filter((query) => query.expected.some((id) => projectRows.has(id)))).toEqual([]);

        for (const persona of fixture.personas.slice(0, 6)) {
            expect(new Set(persona.memories.map((m) => m.projectId).filter(Boolean)), persona.id).toEqual(new Set(["project-p1", "project-p2"]));
        }

        const dilution = fixture.personas[6]!;
        const crowd = dilution.memories.filter((m) => m.projectId !== undefined);
        const userWide = dilution.memories.filter((m) => m.projectId === undefined);

        expect(dilution.id).toBe("p7");
        expect(new Set(crowd.map((m) => m.projectId))).toEqual(new Set(Array.from({ length: 20 }, (_, i) => `project-d${String(i + 1).padStart(2, "0")}`)));

        const projects = new Set(crowd.map((m) => m.projectId));

        for (const project of projects) {
            expect(
                crowd.filter((m) => m.projectId === project),
                project,
            ).toHaveLength(50);
        }

        // Its own rows are an ordinary user-wide set, more than the candidate window holds, with no bot and no supersession.
        expect(userWide.length).toBeGreaterThan(CANDIDATE_WINDOW_SIZE);
        expect(userWide.filter((m) => m.botId !== undefined || m.supersededBy !== undefined)).toEqual([]);
        expect(crowd.filter((m) => m.noVector === true)).toEqual([]);
        expect(fixture.queries.filter((query) => query.persona === "p7").every((query) => query.slice === "dilution" && query.asBot === undefined)).toBe(true);
        expect(fixture.queries.filter((query) => query.persona === "p7")).toHaveLength(10);

        const eventStarts = new Map(fixture.personas.flatMap((p) => p.memories.map((m) => [m.id, m.eventStart] as const)));

        for (const query of fixture.queries) {
            // A past-tense question is only ever answered by an event that has happened.
            if (query.category === "temporal") {
                for (const id of query.expected) {
                    expect(eventStarts.get(id)! <= today, `${query.id} expects ${id}, an event after ${today}`).toBe(true);
                }
            }

            expect(query.expected.every((id) => ids.has(id))).toBe(true);
            expect(query.expected.length === 0).toBe(query.category === "abstain");
        }
    });

    it("holds the baseline", () => {
        const { overall: all, ...categories } = BASELINE;
        const pct = (x: number | undefined) => (x === undefined ? "-" : x.toFixed(3));

        // eslint-disable-next-line no-console -- the eval's report is its output: the person running it reads the console
        console.table(
            Object.fromEntries(
                Object.entries(results).map(([name, s]) => [
                    name,
                    {
                        "abstain precision": pct(s.abstainPrecision),
                        "abstain rate": pct(s.abstainRate),
                        "expected in window": pct(s.inWindow),
                        "mean injected": s.meanInjected.toFixed(2),
                        "NDCG@8": pct(s.ndcgAt8),
                        "off-topic rate": pct(s.offTopicRate),
                        "Recall@8": pct(s.recallAt8),
                    },
                ]),
            ),
        );

        expect(results.overall!.recallAt8!).toBeGreaterThanOrEqual(all.recallAt8 - TOLERANCE);
        expect(results.overall!.ndcgAt8!).toBeGreaterThanOrEqual(all.ndcgAt8 - TOLERANCE);
        expect(results.overall!.abstainRate!).toBeGreaterThanOrEqual(all.abstainRate - TOLERANCE);
        expect(results.overall!.abstainPrecision!).toBeGreaterThanOrEqual(all.abstainPrecision - TOLERANCE);
        expect(results.overall!.inWindow!).toBeGreaterThanOrEqual(all.inWindow - TOLERANCE);
        expect(results.overall!.offTopicRate).toBeLessThanOrEqual(all.offTopicRate + TOLERANCE);
        // The identifier slice's negatives are gated here, as `overall` gates the abstain queries.
        expect(results.identifier!.abstainRate!, "identifier abstain rate").toBeGreaterThanOrEqual(categories.identifier.abstainRate - TOLERANCE);
        expect(results.dilution!.abstainRate!, "dilution abstain rate").toBeGreaterThanOrEqual(categories.dilution.abstainRate - TOLERANCE);

        for (const [category, floor] of Object.entries(categories)) {
            const got = results[category]!;

            expect(got.offTopicRate, `${category} off-topic rate`).toBeLessThanOrEqual(floor.offTopicRate + TOLERANCE);

            if (floor.recallAt8 !== undefined) {
                expect(got.recallAt8!, `${category} Recall@8`).toBeGreaterThanOrEqual(floor.recallAt8 - TOLERANCE);
                expect(got.ndcgAt8!, `${category} NDCG@8`).toBeGreaterThanOrEqual(floor.ndcgAt8! - TOLERANCE);
                expect(got.inWindow!, `${category} expected in window`).toBeGreaterThanOrEqual(floor.inWindow! - TOLERANCE);
            }
        }
    });

    it("reads the asked time: dated and temporal questions gain, a question naming no time ranks as without it", () => {
        const without = new Map(SLICES.map((c) => [c, empty()]));
        const overallWithout = empty();
        const named: string[] = [];

        for (const query of fixture.queries) {
            const off = run(query, true, false);
            const window = timeWindowOf(query.text, today);

            record(without.get(sliceOf(query))!, query, off.ids, off.inWindow);

            if (isOverall(query)) {
                record(overallWithout, query, off.ids, off.inWindow);
            }

            // A question naming a time and a topic nobody mentioned never injects more with the step than without it, so one
            // that abstained without it still abstains.
            if (sliceOf(query) === "datedAbstain") {
                expect(ranked.get(query.id)!.ids.length, query.text).toBeLessThanOrEqual(off.ids.length);
            }

            if (window === undefined) {
                expect(ranked.get(query.id)!.ranked, query.id).toEqual(off.ranked);
            } else if (isOverall(query)) {
                named.push(query.text);
            }

            // Each month a temporal question names is the one its event is in; each dated question reads the generator's window.
            if (query.category === "temporal") {
                const eventStart = fixture.personas.flatMap((p) => p.memories).find((m) => m.id === query.expected[0])!.eventStart!;

                expect(
                    window?.spans.some(({ end, start }) => eventStart >= start && eventStart <= end),
                    query.id,
                ).toBe(true);
            }

            if (query.window) {
                expect(window?.spans, query.text).toEqual([query.window]);
            }
        }

        const before = { overall: summary(overallWithout), ...Object.fromEntries(SLICES.map((c) => [c, summary(without.get(c)!)])) } as Record<
            string,
            ReturnType<typeof summary>
        >;

        // eslint-disable-next-line no-console -- the eval's report is its output: the person running it reads the console
        console.table(
            Object.fromEntries(
                ["overall", ...SLICES].map((c) => [
                    c,
                    {
                        "abstain rate": `${before[c]!.abstainRate?.toFixed(3) ?? "-"} → ${results[c]!.abstainRate?.toFixed(3) ?? "-"}`,
                        "NDCG@8": `${before[c]!.ndcgAt8?.toFixed(3) ?? "-"} → ${results[c]!.ndcgAt8?.toFixed(3) ?? "-"}`,
                        "off-topic rate": `${before[c]!.offTopicRate.toFixed(3)} → ${results[c]!.offTopicRate.toFixed(3)}`,
                        "Recall@8": `${before[c]!.recallAt8?.toFixed(3) ?? "-"} → ${results[c]!.recallAt8?.toFixed(3) ?? "-"}`,
                    },
                ]),
            ),
        );
        // A question naming no time is ranked as without the step (above); of the first 180, only these name one.
        expect(named.filter((text) => fixture.queries.every((q) => q.text !== text || q.category !== "temporal"))).toEqual([
            "which instrument do I play and also what did I rehearse today",
            "what did I rehearse today",
        ]);
        expect(named).toHaveLength(32);
        // Measured 0.687 → 1.000 and 0.589 → 0.956 on this fixture. The `dated` floors gate the numbers; here the step
        // only has to do no worse than the run without it, so a better run without it never fails the eval.
        expect(results.dated!.recallAt8!).toBeGreaterThanOrEqual(before.dated!.recallAt8!);
        expect(results.dated!.ndcgAt8!).toBeGreaterThanOrEqual(before.dated!.ndcgAt8!);
        expect(results.datedPhrases!.recallAt8!).toBeGreaterThanOrEqual(before.datedPhrases!.recallAt8!);
        expect(results.datedPhrases!.ndcgAt8!).toBeGreaterThanOrEqual(before.datedPhrases!.ndcgAt8!);
    });

    it("reranks: the best rows reorder, a question naming a time and whether anything is injected stay as without it", () => {
        const without = new Map(SLICES.map((c) => [c, empty()]));
        const overallWithout = empty();

        for (const query of fixture.queries) {
            const off = run(query, true, true, false);
            const on = ranked.get(query.id)!;

            record(without.get(sliceOf(query))!, query, off.ids, off.inWindow);

            if (isOverall(query)) {
                record(overallWithout, query, off.ids, off.inWindow);
            }

            // The reranker only orders rows that cleared the floor: what is injected at all never depends on it.
            expect(on.ids.length, query.id).toBe(off.ids.length);

            if (timeWindowOf(query.text, today) !== undefined) {
                expect(on.ranked, query.id).toEqual(off.ranked);
            }
        }

        const before = { overall: summary(overallWithout), ...Object.fromEntries(SLICES.map((c) => [c, summary(without.get(c)!)])) } as Record<
            string,
            ReturnType<typeof summary>
        >;
        const arrow = (a: number | undefined, b: number | undefined) => `${a?.toFixed(3) ?? "-"} → ${b?.toFixed(3) ?? "-"}`;

        // eslint-disable-next-line no-console -- the eval's report is its output: the person running it reads the console
        console.table(
            Object.fromEntries(
                ["overall", ...SLICES].map((c) => [
                    c,
                    {
                        "abstain rate": arrow(before[c]!.abstainRate, results[c]!.abstainRate),
                        "NDCG@8": arrow(before[c]!.ndcgAt8, results[c]!.ndcgAt8),
                        "off-topic rate": arrow(before[c]!.offTopicRate, results[c]!.offTopicRate),
                        "Recall@8": arrow(before[c]!.recallAt8, results[c]!.recallAt8),
                    },
                ]),
            ),
        );

        if (process.env["MEMORY_EVAL_RERANK_DUMP"]) {
            writeFileSync(process.env["MEMORY_EVAL_RERANK_DUMP"], JSON.stringify(rerankDump));
        }

        // Measured 0.853 → 0.885 overall; the floors gate the numbers, here the step only has to order better than without it.
        expect(results.overall!.ndcgAt8!).toBeGreaterThan(before.overall!.ndcgAt8!);
    });

    it("still finds a memory by its words when no vector search ran", () => {
        const totals = empty();

        for (const query of fixture.queries) {
            if (!isOverall(query)) {
                continue;
            }

            const { ids, inWindow } = run(query, false);

            record(totals, query, ids, inWindow);
        }

        const { abstainRate, recallAt8 } = summary(totals);

        // The keyword search still runs. Before it, with word overlap over the window alone: Recall@8 0.160, abstain rate 0.433.
        expect(recallAt8!).toBeGreaterThanOrEqual(0.603 - TOLERANCE);
        // 0.667: an identifier the memory lacks weighs in the share instead of zeroing it, so three questions naming a code
        // nobody has get the sibling code's row through two or more shared words (`QZ-5508` → part, dishwasher;
        // `WTU-40126` → serial, bike; `HIST-318` → evening, course, up). With vectors, all three still abstain.
        expect(abstainRate!).toBeGreaterThanOrEqual(0.667 - TOLERANCE);
    });

    // Every question of this fixture runs with no project in scope, so a project's row is no user's own: it may take a slot of
    // a keyword page, and of the 90-hit fetch when the vector query is unfiltered (a shard whose keys are not settled), but
    // it is never a candidate, never injected. Filtered, the fetch holds none.
    it("never injects a project's row, and never lets one into the candidates, with or without a vector search", () => {
        expect(projectRows.size).toBeGreaterThan(1000);

        for (const query of fixture.queries) {
            for (const result of [ranked.get(query.id)!, cached(query, "unfiltered"), cached(query, "no-vector")]) {
                expect(
                    result.ids.filter((id) => projectRows.has(id)),
                    `${query.id} injects`,
                ).toEqual([]);
                expect(
                    [...result.inWindow].filter((id) => projectRows.has(id)),
                    `${query.id} candidates`,
                ).toEqual([]);
            }
        }
    });

    // The floors allow a little slack; this holds each question of the six personas to exactly what it injected before the
    // project rows were added, with and without a vector search.
    // Filtered and unfiltered alike, so the equality holds on a shard whose keys have not settled too: one test per path, each
    // within the suite's time limit.
    const unchanged = (same: (query: FixtureQuery) => boolean): string[] =>
        fixture.queries
            .filter((query) => query.persona !== "p7")
            .filter((query) => !same(query))
            .map((query) => query.id);
    const sameIds = (a: { ids: string[] }, b: { ids: string[] }): boolean => JSON.stringify(a.ids) === JSON.stringify(b.ids);

    it("injects, for every question of the first six personas, the same rows in the same order as without the projects' rows (filtered)", () => {
        expect(unchanged((query) => sameIds(ranked.get(query.id)!, run(query, true, true, true, "absent")))).toEqual([]);
    });

    it("injects, for every question of the first six personas, the same rows in the same order as without the projects' rows (unfiltered)", () => {
        expect(unchanged((query) => sameIds(cached(query, "unfiltered"), run(query, true, true, true, "absent", false)))).toEqual([]);
    });

    it("injects, for every question of the first six personas, the same rows in the same order as without the projects' rows (no vector search)", () => {
        expect(unchanged((query) => sameIds(cached(query, "no-vector"), run(query, false, true, true, "absent")))).toEqual([]);
    });

    it("would inject a project's rows if scope were ignored: the control that gives the test above its teeth", () => {
        const leaks = (persona: (id: string) => boolean) =>
            fixture.queries.filter((query) => persona(query.persona) && run(query, true, true, true, "stripped").ids.some((id) => projectRows.has(id)));
        const twins = leaks((id) => id !== "p7");
        const crowded = leaks((id) => id === "p7");

        // eslint-disable-next-line no-console -- the eval's report is its output: the person running it reads the console
        console.table({
            "p1 to p6": { questions: fixture.queries.filter((q) => q.persona !== "p7").length, "questions that inject a project row": twins.length },
            p7: { questions: 10, "questions that inject a project row": crowded.length },
        });

        // Measured 252 of 269 and 10 of 10; fewer would mean the project rows no longer sit close enough to win a slot.
        expect(twins.length).toBeGreaterThanOrEqual(240);
        expect(crowded).toHaveLength(10);
    });

    it("dilution: 1,000 project rows crowd an unfiltered vector fetch, and the scope filter in the index keeps them out of it", () => {
        const asked = fixture.queries.filter((query) => query.slice === "dilution");
        const control = empty();
        const unfiltered = empty();
        const table: Record<string, Record<string, number | string>> = {};
        /** Whether every expected row is among `ids`; `-` for a question with no answer. */
        const holds = (query: FixtureQuery, ids: Iterable<string>): string => {
            if (query.expected.length === 0) {
                return "-";
            }

            const held = new Set(ids);

            return query.expected.every((id) => held.has(id)) ? "yes" : "no";
        };

        for (const query of asked) {
            const off = run(query, true, true, true, "absent");
            const before = run(query, true, true, true, "scoped", false);
            const on = ranked.get(query.id)!;

            record(control, query, off.ids, off.inWindow);
            record(unfiltered, query, before.ids, before.inWindow);
            table[query.id] = {
                "answer in candidates": holds(query, on.inWindow),
                "answer injected": holds(query, on.ids),
                "answer in the 90": holds(query, on.fetched),
                injected: on.ids.length,
                "keyword rows of a project": on.keywordProjectRows,
                "project rows in the 90": on.fetched.filter((id) => projectRows.has(id)).length,
                "unfiltered: answer injected": holds(query, before.ids),
                "unfiltered: project rows in the 90": before.fetched.filter((id) => projectRows.has(id)).length,
                "without project rows: answer injected": holds(query, off.ids),
                "without project rows: injected": off.ids.length,
            };
        }

        // eslint-disable-next-line no-console -- the eval's report is its output: the person running it reads the console
        console.table(table);

        // Unfiltered (a shard whose walk is not done) the crowding is real and only the vector leg's: every question's fetch
        // holds at least 60 project rows (six of them nothing else), and their words never reach a keyword page.
        const crowdedFetches = asked.map((query) => run(query, true, true, true, "scoped", false).fetched.filter((id) => projectRows.has(id)).length);

        // None names a time, so the asked time never moves one of them.
        expect(asked.filter((query) => timeWindowOf(query.text, today) !== undefined)).toEqual([]);
        expect(Math.min(...crowdedFetches)).toBeGreaterThanOrEqual(60);
        expect(crowdedFetches.filter((n) => n === VECTOR_FETCH_K).length).toBeGreaterThanOrEqual(6);
        expect(asked.map((query) => ranked.get(query.id)!.keywordProjectRows)).toEqual(asked.map(() => 0));

        // Filtered, no project row is fetched at all, and every answer is found as it is without the projects' rows.
        expect(asked.map((query) => ranked.get(query.id)!.fetched.filter((id) => projectRows.has(id)).length)).toEqual(asked.map(() => 0));

        const without = summary(control);
        const before = summary(unfiltered);

        // The control: without the projects' rows every user-wide answer is found and injected; unfiltered, the crowding loses
        // some of them, and filtered, nothing is lost.
        expect(without.recallAt8).toBe(1);
        expect(without.inWindow).toBe(1);
        expect(before.recallAt8).toBeLessThan(1);
        expect(results.dilution!.recallAt8).toBe(without.recallAt8);
        expect(results.dilution!.inWindow).toBe(without.inWindow);
        expect(results.dilution!.ndcgAt8).toBeCloseTo(without.ndcgAt8!, 10);
        expect(results.dilution!.offTopicRate).toBeCloseTo(without.offTopicRate, 10);

        const arrow = (a: number | undefined, b: number | undefined) => `${a?.toFixed(3) ?? "-"} → ${b?.toFixed(3) ?? "-"}`;

        // eslint-disable-next-line no-console -- the eval's report is its output: the person running it reads the console
        console.table({
            "dilution, filtered": {
                "abstain rate": arrow(without.abstainRate, results.dilution!.abstainRate),
                "expected in window": arrow(without.inWindow, results.dilution!.inWindow),
                "NDCG@8": arrow(without.ndcgAt8, results.dilution!.ndcgAt8),
                "off-topic rate": arrow(without.offTopicRate, results.dilution!.offTopicRate),
                "Recall@8": arrow(without.recallAt8, results.dilution!.recallAt8),
            },
            "dilution, unfiltered": {
                "abstain rate": arrow(without.abstainRate, before.abstainRate),
                "expected in window": arrow(without.inWindow, before.inWindow),
                "NDCG@8": arrow(without.ndcgAt8, before.ndcgAt8),
                "off-topic rate": arrow(without.offTopicRate, before.offTopicRate),
                "Recall@8": arrow(without.recallAt8, before.recallAt8),
            },
        });
    });
});
