/**
 * Memory Retrieval Pipeline
 *
 * Fetches relevant user memories before AI response generation.
 * Two searches find candidates beyond the newest rows: the vector index (cosine similarity) and the keyword index
 * (BM25 over one lookup per salient term), fused by rank. Scoring: relevance (cosine, else the IDF-weighted keyword share) +
 * confidence + importance + recency decay. For injection, a cross-encoder then reorders the best rows (`rerankMemories`).
 *
 * Implemented as an internalAction (not internalQuery) because ctx.vectorSearch()
 * requires an action context.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { type ActionCtx, internalAction } from "../_generated/server";
import { searchVectors } from "../agent/vector/index";
import { validateVectorDimension, type VectorDimension } from "../agent/vector/tables";
import { organizationModelAccess } from "../chat/lib/embedding-policy";
import { loadModelFilterRules } from "../chat/lib/model-filter-rules";
import { PERSONAL_SPACE } from "../chat/lib/policy-space";
import { assertOk, fetchWithDeadline, HttpError } from "../lib/fetch-timeout";
import { isSearchIndexBuilding } from "../lib/search-index";
import { gatewayFetch, SERVICE_ORIGIN } from "../lib/services";
import { getMemoryEmbeddingModel, MEMORY_EMBEDDING_MODEL_NAME } from "./dedup";
import { localDayOf } from "./reflection-logic";
import { withClaimDeadline } from "./remember-dispatch";
import { startMemoryVectorScope } from "./vector-scope";
import {
    CANDIDATE_WINDOW_SIZE,
    fuseSearchHits,
    injectionStatsOf,
    keywordLookupTerms,
    keywordSignalsFor,
    MAX_AUTO_INJECT,
    memoryScopeKey,
    rankMemories,
    RERANK_CANDIDATES,
    rerankMemories,
    scopesOf,
    SEARCH_HEADROOM_RESULTS,
    SEARCH_MAX_RESULTS,
    SEARCH_MIN_KEYWORD_RELEVANCE,
    SEARCH_MIN_RELEVANCE,
    SEARCH_THRESHOLD,
    topKeywordHits,
    topScopedHits,
    VECTOR_FETCH_K,
    VECTOR_SYNC_WINDOW_MS,
    vectorCutIsFull,
    withSearchHits,
} from "./retrieve-ranking";
import type { MemoryRerankScore, RankedMemory } from "./retrieve-ranking";
import { readTimePhrase, windowOf } from "./time-window";
import type { TimeWindow } from "./time-window";

// ============================================================================
// Retrieval Types
// ============================================================================

export type RetrievedMemory = RankedMemory;

/** How long injection waits for the reranker before keeping the scored order: it sits on the path to every reply. */
const RERANK_TIMEOUT_MS = 1000;

/**
 * Longest search text the reranker reads. The model reads about 512 tokens of query and memory together, so a long
 * prompt crowds the memory out: with 500 characters of unrelated text before a question, the right row's reciprocal
 * rank among the candidates fell from 0.64 to 0.44, and to 0.19 at 1,000. A longer prompt keeps the scored order.
 */
export const RERANK_MAX_QUERY_CHARS = 300;

/** What a failed rerank call logs: the status or the error's name, never its message, so no text reaches the log. */
const rerankFailureOf = (error: unknown): string => {
    if (error instanceof HttpError) {
        return `HTTP ${String(error.status)}`;
    }

    return error instanceof Error ? error.name : "unknown";
};

/**
 * The gateway reranker's scores for the rows, or `null` on every failure: an unbound reranker (503, the normal case in
 * local dev) is silent, anything else logs once, without the text. The scored order then stands.
 */
const rerankScoresFor = async (ctx: ActionCtx, searchText: string, rows: ReadonlyArray<RankedMemory>): Promise<MemoryRerankScore[] | null> => {
    try {
        const response = await fetchWithDeadline(`${SERVICE_ORIGIN.llmGateway}/internal/rerank`, {
            body: JSON.stringify({ documents: rows.map((m) => m.memory), query: searchText, topN: rows.length }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
            timeoutMs: RERANK_TIMEOUT_MS,
            via: gatewayFetch(ctx),
        });

        await assertOk(response, "Rerank gateway error");

        const { results } = (await response.json()) as { results?: MemoryRerankScore[] };

        // The gateway answers 200 with what is left after dropping malformed rows: an answer short of the rows sent is
        // no answer, and is logged (counts only) so a degrading model shows.
        if (!Array.isArray(results) || results.length !== rows.length) {
            console.warn(
                "[memory/retrieve] Rerank answered for",
                Array.isArray(results) ? results.length : 0,
                "of",
                rows.length,
                "rows, keeping the scored order",
            );

            return null;
        }

        return results;
    } catch (error) {
        if (!(error instanceof HttpError && error.status === 503)) {
            console.warn("[memory/retrieve] Rerank failed, keeping the scored order:", rerankFailureOf(error));
        }

        return null;
    }
};

// ============================================================================
// Main Retrieval Action
// ============================================================================

export const retrieveRelevantMemories = internalAction
    .input({
        /** The bot the chat runs as: its memories join the user's own. Unset = the user's own only. */
        botId: v.optional(v.string()),
        /**
         * When the chat's dispatch claim the caller holds lapses (`forget.ts`): the embedding call ends before it, and is not
         * made with no time left (`withClaimDeadline`), so the search is by keyword. Unset: no claim, no deadline.
         */
        dispatchExpiresAt: v.optional(v.number()),
        /** A `search` returns up to `SEARCH_HEADROOM_RESULTS`, for a caller that filters the hits again; `limit` is unused. */
        headroom: v.optional(v.boolean()),
        /** Most memories returned for a `search`: up to `SEARCH_MAX_RESULTS`. Unused for injection, which keeps its own cap. */
        limit: v.optional(v.number()),
        // The user's local day when the caller asked: part of the chat-side cache key, not read by the search.
        localDay: v.optional(v.string()),
        /** A `search` ordered by relevance alone before its `limit`, not by `score` (`forget.ts`). */
        orderByRelevance: v.optional(v.boolean()),
        /** The space the run is in (`policyOrganizationOf`): its organization's policy applies to the memory setting. Unset: personal. */
        organizationId: v.optional(v.string()),
        /** The `search_memory` tool: a lower relevance floor, no score threshold, and `limit` rows instead of the injection cap. */
        search: v.optional(v.boolean()),
        searchText: v.string(),
        /** The run's chat: its organization comes first (`policyOrganizationOf`), then `organizationId`. */
        threadId: v.optional(v.id("threads")),
        /**
         * The run's timezone, for a time the search names ("last week"); `null` = the user has none (UTC). Unset = the
         * user's stored one, read only then.
         */
        timeZone: v.optional(v.union(v.string(), v.null())),
        userId: v.string(),
    })
    .output(
        v.array(
            v.object({
                category: v.string(),
                confidence: v.number(),
                eventEnd: v.optional(v.string()),
                eventStart: v.optional(v.string()),
                lastConfirmedAt: v.number(),
                memory: v.string(),
                memoryId: v.string(),
                // A sign-in not the owner's own wrote it (`memories.othersWroteAt`): a caller that hands it to a chat's model marks the chat.
                othersWrote: v.optional(v.literal(true)),
                relevance: v.number(),
                score: v.number(),
                validUntil: v.optional(v.string()),
            }),
        ),
    )
    .action(async ({ args, ctx }) => {
        // 1. Gate check, which also says whether the vector query may filter on the scope key (this shard's walk is done and its
        // vectors are verified against the index, `vector-scope-verify.ts`). Beside it, the once-per-shard scope-key backfill is started for an idle shard (throttled,
        // never rejects; awaited, since an action ctx has no `waitUntil`): the first search of a throttle window waits for the
        // slower of the two, a round trip to the user's shard when the action runs elsewhere.
        const [gate] = await Promise.all([
            ctx.runQuery(internal.memory.functions.getMemoryRetrievalGate, {
                ...(args.organizationId && { organizationId: args.organizationId }),
                ...(args.threadId && { threadId: args.threadId }),
                userId: args.userId,
            }),
            startMemoryVectorScope(ctx, args.userId),
        ]);

        if (!gate.enabled) {
            return [];
        }

        // 2. Fetch the user's active memories still in effect today
        type ActiveMemory = {
            _id: string;
            botId?: string | null;
            confidence?: number | null;
            createdAt?: number;
            embeddingId?: string;
            eventEnd?: string;
            eventStart?: string;
            importance?: number | null;
            lastConfirmedAt: number;
            memory: string;
            organizationId?: string | null;
            othersWroteAt?: number;
            pinned?: boolean;
            type: string;
            validUntil?: string | null;
        };
        // The run's organization, when the person still belongs to it: its memories count beside their own. Any other run (a personal
        // one, a person who left, a chat that could not be read) reads their own alone, so an organization's memory never leaves it.
        const memoryOrganization = gate.memoryOrganizationId;
        const scope = { botId: args.botId, includeUserWide: true, organizationId: memoryOrganization };
        // What the shard-side queries take of it: the organization only when there is one.
        const queryScope = { botId: args.botId, includeUserWide: true, ...(memoryOrganization && { organizationId: memoryOrganization }) };
        const now = Date.now();
        // The keyword leg runs beside the window read and the vector search, and fails alone: without it, the vector hits
        // and the window still count.
        const terms = keywordLookupTerms(args.searchText);
        const keywordLookups =
            terms.length === 0
                ? Promise.resolve([])
                : ctx
                      .runQuery(internal.memory.functions.searchMemoriesByKeyword, { activeOn: now, ...queryScope, terms, userId: args.userId })
                      .catch((error: unknown) => {
                          // After a deploy that adds `search_memory_text`, Lunora refuses the index until its backfill covers
                          // the existing rows: not ready yet rather than a failure, so the vector hits and the window decide.
                          if (isSearchIndexBuilding(error)) {
                              ctx.log.event("memory.keyword_search", { preparing: true });
                          } else {
                              console.warn("[memory/retrieve] Keyword search failed, continuing without it:", error);
                          }

                          return [];
                      });
        // A fact past its end date in the user's timezone is never injected (`activeOn`). The window is the newest
        // rows, not the first by type: the vector hits below add the ones it leaves out.
        const windowMemories = (await ctx.runQuery(internal.memory.functions.getActiveMemoriesForUser, {
            activeOn: now,
            ...queryScope,
            limit: CANDIDATE_WINDOW_SIZE,
            newestFirst: true,
            userId: args.userId,
        })) as ActiveMemory[];

        // 3. Try vector search for semantic similarity. An empty window does not end it: the window is the newest rows
        // only, and the hits add the ones it left out (an old fact behind many newer, expired ones).
        const vectorScoreMap = new Map<string, number>(); // memoryId → cosine score
        let hitMemories: ActiveMemory[] = [];
        // Whether the search answered with a full in-scope cut: then an old embedded memory it lacks is not relevant.
        let vectorSearched = false;
        // Whether the search answered and its hits resolved, whatever it found: what the injection log reports.
        let vectorRan = false;
        // Whether the vector query filtered `memory_scope` inside the index, and how many hits it returned (in or out of scope).
        let scopeFiltered = false;
        let vectorFetched = 0;
        // Whether the query may go to the embedding model and the candidates to the reranker. Both are Workers AI: the user's
        // rules allow it or neither runs (the rerank route checks none of its own, so without this a memory would reach a
        // provider the user excluded), and the run's organization lists each model on its own (`organizationModelAccess`).
        let embeddingsAllowed = false;
        let rerankAllowed = false;

        try {
            const rules = await loadModelFilterRules(ctx, args.userId, PERSONAL_SPACE);
            const { embeddingModelAllowed } = await import("../chat/lib/gateway-embedding-model");

            // Rules that refuse the embedding model leave keyword scoring alone: the gateway would refuse the call. So does a
            // dispatch claim with no time left once the model is set up (`withClaimDeadline`).
            if (embeddingModelAllowed(rules)) {
                // A personal run reads no policy; a policy that cannot be read allows neither model.
                // The gate has placed the run already (the chat's organization, else the one it started in): no second read of the chat.
                const space = gate.organizationUnknown ? { organizationId: null, organizationUnknown: true as const } : { organizationId: gate.organizationId };

                ({ embeddings: embeddingsAllowed, rerank: rerankAllowed } = await organizationModelAccess(ctx, space, args.userId));
            }

            if (embeddingsAllowed) {
                const embeddingModel = await getMemoryEmbeddingModel(gatewayFetch(ctx), rules);
                const { embedMany } = await import("../agent/client/search");

                const embedded = await withClaimDeadline(
                    args.dispatchExpiresAt,
                    async (abortSignal) =>
                        await embedMany(ctx, {
                            abortSignal,
                            embeddingModel,
                            threadId: undefined,
                            userId: args.userId,
                            values: [args.searchText.slice(0, 2000)],
                        }),
                );

                const queryVector = embedded?.embeddings[0];

                if (queryVector && queryVector.length > 0) {
                    const dimension = queryVector.length;

                    validateVectorDimension(dimension);

                    // Once the walk has settled the index cuts to the chat's scopes before its top-K, so other scopes' rows cannot
                    // crowd the chat's own out of the fetch. Until then, the unfiltered query and `topScopedHits` below.
                    const scopeKeys = gate.scopeFilter ? scopesOf(scope).flatMap((pair) => memoryScopeKey(pair) ?? []) : [];

                    let filtering = scopeKeys.length > 0;

                    const search = async (filtered: boolean) =>
                        await searchVectors(ctx, queryVector, {
                            dimension: dimension as VectorDimension,
                            limit: VECTOR_FETCH_K,
                            ...(filtered && { metadataFilter: { memory_scope: { $in: scopeKeys } } }),
                            model: MEMORY_EMBEDDING_MODEL_NAME,
                            searchAllMessagesForUserId: args.userId,
                            table: "memories",
                        });

                    let vectorResults = await search(filtering);

                    // The gate was read before the candidates were loaded and the query embedded: a guest merge since then has
                    // reset the verification, so memories it imported may not be keyed in the index yet and a full filtered cut could
                    // crowd out their keyword matches. Asked again, and the unfiltered query used when the marker is gone.
                    if (filtering) {
                        const current = await ctx.runQuery(internal.memory.functions.getMemoryRetrievalGate, {
                            ...(args.organizationId && { organizationId: args.organizationId }),
                            ...(args.threadId && { threadId: args.threadId }),
                            userId: args.userId,
                        });

                        if (!current.scopeFilter) {
                            filtering = false;
                            vectorResults = await search(false);
                        }
                    }

                    // Only a search that answered counts as filtered: a throw leaves the keyword fallback's log unfiltered.
                    scopeFiltered = filtering;
                    vectorFetched = vectorResults.length;

                    // A filtered query with no hit, though the window holds rows whose vector is old enough to be searchable: the
                    // keys may be missing or wrong. The vector's own age counts, not the memory's last confirmation. Counts only.
                    if (scopeFiltered && vectorResults.length === 0) {
                        const embeddingIds = windowMemories.flatMap((row) => row.embeddingId ?? []);

                        // A diagnostic: its own failure never turns an answered search into a failed one.
                        try {
                            const embeddedInWindow =
                                embeddingIds.length === 0
                                    ? 0
                                    : await ctx.runQuery(internal.memory.functions.countOlderMemoryVectors, {
                                          embeddingIds,
                                          olderThanMs: VECTOR_SYNC_WINDOW_MS,
                                      });

                            if (embeddedInWindow > 0) {
                                ctx.log.event("memory.scope_filter_empty", { embeddedInWindow, keys: scopeKeys.length });
                            }
                        } catch (error) {
                            console.warn("[memory/retrieve] The empty-filter check failed:", error);
                        }
                    }

                    if (vectorResults.length > 0) {
                        // Bulk-lookup memory records for the vector hits
                        const embeddingIds = vectorResults.map((r) => r._id as string);
                        // Unfiltered, every scope of the user comes back (the index holds other bots' rows too), so more hits
                        // than `VECTOR_TOP_K` were asked for and the best in scope are kept: still done on a filtered query, as
                        // the second guard against a key that is wrong.
                        // An expired or superseded fact is already left out.
                        const matched = (await ctx.runQuery(internal.memory.functions.getMemoriesByEmbeddingIds, {
                            activeOn: now,
                            embeddingIds,
                            ...(memoryOrganization && { organizationId: memoryOrganization }),
                            userId: args.userId,
                        })) as (ActiveMemory & { embeddingId: string })[];
                        const embeddingScores = new Map(vectorResults.map((r) => [r._id as string, r._score]));
                        const scopedHits = topScopedHits(matched, scope);

                        // Only now, with every hit resolved, are the scores and hits taken: a lookup that threw above
                        // leaves them empty and the memories are found by keyword, as with no vector search.
                        for (const mem of scopedHits) {
                            vectorScoreMap.set(mem._id, embeddingScores.get(mem.embeddingId) ?? 0);
                        }

                        hitMemories = scopedHits;
                        vectorSearched = vectorCutIsFull(scopedHits);
                    }

                    vectorRan = true;
                }
            }
        } catch (error) {
            // Vector search failed — fall back to keyword scoring for all memories
            console.warn("[memory/retrieve] Vector search failed, falling back to keyword scoring:", error);
        }

        // 4. The window plus the hits it lacks, vector and keyword fused by rank, each only in scope (a hit on another
        // bot's row is never added). Both lookups already left out a fact past its end date, so no day is passed here.
        const lookups = await keywordLookups;
        const keywordHits = topKeywordHits(lookups, windowMemories.length);
        const candidates = withSearchHits(windowMemories, fuseSearchHits(hitMemories, keywordHits), scope);

        // 5. The time the search asks about ("last week", "im Dezember"), as days of the user's timezone; UTC without one,
        // or when it cannot be read.
        const phrase = readTimePhrase(args.searchText);
        let timeWindow: TimeWindow | undefined;

        // Only a search naming a time reads the zone, and only when the caller passed none (`null` is "none stored").
        if (phrase !== undefined) {
            const timeZone =
                args.timeZone === undefined
                    ? await ctx.runQuery(internal.memory.functions.getUserTimeZone, { userId: args.userId }).catch((error: unknown) => {
                          console.warn("[memory/retrieve] Timezone read failed, reading the asked time in UTC:", error);

                          return null;
                      })
                    : args.timeZone;

            timeWindow = windowOf(phrase, localDayOf(now, timeZone));
        }

        // 6. Score each memory (vector hit, else keyword) and keep the ones to inject, or for a search the ones to return.
        // Injection ranks twice what it injects for the reranker, unless the search names a time (the time signal
        // orders those: the reranker reads no dates, and on the eval it buried the asked month's event), is too long for
        // the model to read beside a memory, or the user's rules exclude its provider. A search keeps the scored order.
        // Injection ranks every row that clears the floor and cuts afterwards, so its log counts them all.
        const injection = args.search !== true;
        const reranks =
            injection && timeWindow === undefined && args.searchText.trim() !== "" && args.searchText.length <= RERANK_MAX_QUERY_CHARS && rerankAllowed;
        const ranked = rankMemories({
            candidates,
            // The whole search text: only the lookups and the embedding are bounded.
            ...keywordSignalsFor(candidates, args.searchText, lookups),
            ...(args.search === true && {
                limit: args.headroom ? SEARCH_HEADROOM_RESULTS : Math.min(Math.max(Math.trunc(args.limit ?? SEARCH_MAX_RESULTS), 1), SEARCH_MAX_RESULTS),
                minKeywordRelevance: SEARCH_MIN_KEYWORD_RELEVANCE,
                minRelevance: SEARCH_MIN_RELEVANCE,
                orderByRelevance: args.orderByRelevance === true,
                threshold: SEARCH_THRESHOLD,
            }),
            ...(injection && { limit: Infinity }),
            now,
            ...(timeWindow !== undefined && { timeWindow }),
            vectorScores: vectorScoreMap,
            vectorSearched,
        });

        if (!injection) {
            return ranked;
        }

        const pool = ranked.slice(0, reranks ? RERANK_CANDIDATES : MAX_AUTO_INJECT);
        const scores = reranks && pool.length > MAX_AUTO_INJECT ? await rerankScoresFor(ctx, args.searchText, pool) : null;
        // Without scores (no rerank, or a failed one) this is the scored order cut to what is injected.
        const injected = rerankMemories(pool, scores);

        ctx.log.event(
            "memory.inject",
            injectionStatsOf({
                cleared: ranked.length,
                injected: injected.length,
                scopeFiltered,
                vectorFetched,
                vectorScores: vectorScoreMap,
                vectorSearch: vectorRan,
            }),
        );

        return injected;
    });

export default retrieveRelevantMemories;
