/**
 * Palette search by meaning (plan C6): the sync that keeps a thread's title and
 * summary vectors current, and the query the palette calls. The rules live in
 * `thread-search-plan.ts`; the triggers that start a sync are in
 * `thread-search-triggers.ts`.
 *
 * The sync is an action because embedding is an external call: it reads the
 * thread, embeds through the gateway, inserts the vectors, then commits them in a
 * mutation. A commit that finds its text already changed deletes its own vectors.
 */
import type { ModelFilterRules } from "@neore/ai/models";
import { type Infer, LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { type ActionCtx, internalAction, internalMutation, internalQuery } from "../_generated/server";
import { organizationAllowsEmbeddingsOrThrow, sessionEmbeddingSpace } from "../chat/lib/embedding-policy";
import { loadModelFilterRules } from "../chat/lib/model-filter-rules";
import type { PolicySpace } from "../chat/lib/policy-space";
import { PERSONAL_SPACE } from "../chat/lib/policy-space";
import { isChildRunThread, ownChatsFirst } from "../chat/lib/typed-chat-kind";
import { authAction, rateLimit } from "../lib/crpc";
import { callOnShard } from "../lib/cross-shard";
import { patchRow } from "../lib/patch";
import { gatewayFetch } from "../lib/services";
import { currentUserShard } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";
import { deleteVectorRow } from "./table-writes";
import {
    bestMeaningThreadIds,
    claimHolds,
    decideCommit,
    type EmbeddedVector,
    embedInput,
    hasEnoughTurns,
    isSearchEligible,
    MEANING_MIN_CHARS,
    MEANING_MIN_SCORE,
    MEANING_RESULT_LIMIT,
    searchOrganizationOf,
    MEANING_SEARCH_REFUSED,
    MEANING_TOP_K,
    planThreadSearch,
    SEARCH_CLAIM_MS,
    SEARCH_DIMENSION,
    SEARCH_KINDS,
    SEARCH_MODEL,
    SEARCH_TABLE,
    SEARCH_VECTOR_FIELD,
    type SearchKind,
    type SearchPlan,
} from "./thread-search-plan";
import { SYNC_RETRY } from "./thread-search-triggers";
import { alignVectorArchived, isThreadArchived } from "./thread-vector-archived";
import type { VectorDimension, VectorTableName } from "./vector/tables";
import { searchVectors } from "./vector";

// Validators shared by the sync and the palette query.
const vSearchKind = v.union(v.literal("title"), v.literal("summary"));
const vSlot = v.object({ text: v.union(v.string(), v.null()), vectorId: v.union(v.string(), v.null()) });

/** What a sync reads: the thread's eligibility, its stored texts and vectors, and whether it has enough turns. */
const vSearchState = v.union(
    v.null(),
    v.object({
        archived: v.boolean(),
        eligible: v.boolean(),
        enoughTurns: v.boolean(),
        /** The chat's own organization (`policyOrganizationOf`): its model list decides whether its title and summary are embedded. */
        organizationId: v.union(v.string(), v.null()),
        summary: vSlot,
        title: vSlot,
        userId: v.string(),
    }),
);

/** Past a dead holder's claim expiry, so the follow-up sync never meets that claim still live. */
const CLAIM_LAPSE_MARGIN_MS = 5000;

const nullable = <T>(value: T | undefined): T | null => value ?? null;
const defined = (value: string | null): string | undefined => value ?? undefined;

export const readThreadSearchState = internalQuery
    .input({ threadId: v.id("threads") })
    .output(vSearchState)
    .query(async ({ args, ctx }) => {
        const thread = (await ctx.db.get("threads", args.threadId)) as Doc<"threads"> | null;

        if (!thread || thread.userId === undefined) {
            return null;
        }

        return {
            archived: isThreadArchived(thread),
            eligible: isSearchEligible(thread),
            // The count the messages triggers keep on the thread (`agent/thread-search-triggers.ts`): no message scan.
            enoughTurns: hasEnoughTurns(thread.userTurnCount ?? 0),
            organizationId: searchOrganizationOf(thread),
            summary: { text: nullable(thread.summary), vectorId: nullable(thread.summaryVectorId) },
            title: { text: nullable(thread.title), vectorId: nullable(thread.titleVectorId) },
            userId: thread.userId,
        };
    });

/**
 * The space the owner's OWN rules are read in: the embedding model is judged by their data-handling rules alone
 * (`dataHandlingRules`), never by their chat-model lists. The organization's lists are judged apart: per chat for the
 * sync (`embeddingAllowedFor`), and by the session's own organization for the meaning search (`sessionEmbeddingSpace`).
 */
const EMBEDDING_SPACE = PERSONAL_SPACE;

/**
 * Why the embedding model may not see a chat's text: the owner's own rules refuse it, or the chat's organization (`null`: none, no
 * policy read) does not list it. `null` when it may.
 */
const embeddingRefusal = async (
    ctx: ActionCtx,
    userId: string,
    organizationId: string | null,
    /** The chat holds vectors: the organization's refusal is asked first, so the owner's own rules refusing too never hides it (those vectors must go). */
    holdsVectors = false,
): Promise<"organization" | "rules" | null> => {
    const { embeddingModelAllowed } = await import("../chat/lib/gateway-embedding-model");
    const organizationAllows = async (): Promise<boolean> => await organizationAllowsEmbeddingsOrThrow(ctx, { organizationId, policyUserId: userId }, userId);

    if (holdsVectors && organizationId !== null && !(await organizationAllows())) {
        return "organization";
    }

    if (!embeddingModelAllowed(await loadModelFilterRules(ctx, userId, EMBEDDING_SPACE))) {
        return "rules";
    }

    return (await organizationAllows()) ? null : "organization";
};

/**
 * Embeds the texts through the gateway, billed to the thread's owner. `[]` when the owner's model rules refuse the model.
 * A caller that already read those rules passes them, so one request reads them once.
 */
const embedTexts = async (ctx: ActionCtx, userId: string, texts: string[], loadedRules?: ModelFilterRules): Promise<number[][]> => {
    const { createGatewayEmbeddingModel, embeddingModelAllowed } = await import("../chat/lib/gateway-embedding-model");
    const modelFilterRules = loadedRules ?? (await loadModelFilterRules(ctx, userId, EMBEDDING_SPACE));

    if (!embeddingModelAllowed(modelFilterRules)) {
        return [];
    }

    const { embedMany } = await import("./client/search");
    const { embeddings } = await embedMany(ctx, {
        embeddingModel: createGatewayEmbeddingModel(gatewayFetch(ctx), { modelFilterRules, userId }),
        threadId: undefined,
        userId,
        values: texts,
    });

    return embeddings;
};

/**
 * The texts still worth sending to the gateway. The plan was made from a read that a lock
 * or an edit may have overtaken, so this reads again right before the send: a thread no
 * longer wanted, or text that has moved, sends nothing. The window that remains is this
 * read's latency; the commit still decides what is kept.
 */
const textsStillWanted = async <T extends { kind: SearchKind; text: string }>(
    ctx: ActionCtx,
    threadId: Id<"threads">,
    state: NonNullable<Infer<typeof vSearchState>>,
    texts: T[],
): Promise<T[]> => {
    const fresh = await ctx.runQuery(internal.agent.thread_search.readThreadSearchState, { threadId });

    // A thread moved to another organization since the check was made is not sent under the old one's permission: the move queues its own sync.
    if (fresh === null || !fresh.eligible || !fresh.enoughTurns || fresh.organizationId !== state.organizationId) {
        return [];
    }

    return texts.filter((entry) => fresh[entry.kind].text === state[entry.kind].text);
};

/**
 * Embeds the planned texts, inserts their vectors and commits them. A failed embed leaves the
 * stored vectors as they are and throws. A failure after a vector was written removes the
 * vectors written so far: the thread row does not point at them yet.
 */
const embedAndCommit = async (
    ctx: ActionCtx,
    threadId: Id<"threads">,
    { archived, organizationId, userId }: { archived: boolean; organizationId: string | null; userId: string },
    plan: SearchPlan,
    texts: { kind: SearchKind; text: string }[],
): Promise<void> => {
    let vectors: number[][] = [];

    if (texts.length > 0) {
        try {
            vectors = await embedTexts(
                ctx,
                userId,
                texts.map((entry) => entry.text),
            );
        } catch (error) {
            console.warn("[agent/thread-search] Embedding failed; the scheduler retries the sync:", error);

            throw error;
        }
    }

    const embedded: EmbeddedVector[] = [];

    try {
        for (const [index, entry] of texts.entries()) {
            const vector = vectors[index];

            if (!vector) {
                continue;
            }

            if (vector.length !== SEARCH_DIMENSION) {
                console.warn(`[agent/thread-search] Expected ${String(SEARCH_DIMENSION)} dimensions, got ${String(vector.length)}; skipped`);

                continue;
            }

            const ids = await ctx.runMutation(internal.agent.vector.insertBatch, {
                vectorDimension: SEARCH_DIMENSION as VectorDimension,
                vectors: [
                    {
                        // As read before the embed; the commit corrects it if an archive or restore landed since.
                        archived,
                        messageId: undefined,
                        model: SEARCH_MODEL,
                        table: SEARCH_TABLE[entry.kind],
                        threadId,
                        userId,
                        vector,
                    },
                ],
            });

            for (const vectorId of ids) {
                embedded.push({ kind: entry.kind, text: entry.text, vectorId: vectorId as string });
            }
        }

        if (embedded.length === 0 && plan.clear.length === 0) {
            return;
        }

        await ctx.runMutation(internal.agent.thread_search.commitThreadSearch, {
            clear: plan.clear,
            embedded,
            organizationId,
            threadId,
        });
    } catch (error) {
        if (embedded.length > 0) {
            await ctx.runMutation(internal.agent.vector.deleteBatch, { ids: embedded.map((vector) => vector.vectorId) });
        }

        throw error;
    }
};

/**
 * One sync of a thread's vectors: plan from the state, embed what is wanted,
 * commit. A failed embed leaves the stored vectors as they are and throws, so the
 * scheduler retries the sync (`SYNC_RETRY` in `thread-search-triggers.ts`).
 */
export const runThreadSearchSync = async (ctx: ActionCtx, args: { changed: SearchKind[]; recheck?: boolean; threadId: Id<"threads"> }): Promise<void> => {
    const state = await ctx.runQuery(internal.agent.thread_search.readThreadSearchState, { threadId: args.threadId });

    if (!state) {
        return;
    }

    const slots = {
        summary: { text: embedInput(state.summary.text), vectorId: defined(state.summary.vectorId) },
        title: { text: embedInput(state.title.text), vectorId: defined(state.title.vectorId) },
    };
    const plan: SearchPlan = planThreadSearch({ eligible: state.eligible, slots }, args.changed, state.enoughTurns);
    const held = SEARCH_KINDS.flatMap((kind) => {
        const { vectorId } = slots[kind];

        return vectorId === undefined ? [] : [{ kind, vectorId }];
    });

    const dropHeldVectors = async (): Promise<void> => {
        await ctx.runMutation(internal.agent.thread_search.commitThreadSearch, {
            clear: held,
            embedded: [],
            organizationId: state.organizationId,
            threadId: args.threadId,
        });
    };

    // A chat moved into an organization (`recheck`) keeps no vector its lists refuse, whatever the plan would change.
    if (
        args.recheck === true &&
        held.length > 0 &&
        state.organizationId !== null &&
        (await embeddingRefusal(ctx, state.userId, state.organizationId, true)) === "organization"
    ) {
        await dropHeldVectors();

        return;
    }

    if (plan.embed.length === 0 && plan.clear.length === 0) {
        return;
    }

    let texts = plan.embed.flatMap((kind) => {
        const { text } = slots[kind];

        return text === undefined ? [] : [{ kind, text }];
    });

    // A model the owner's rules refuse embeds nothing. Checked here, before the gateway and the
    // commit, and recorded on the thread so the replies re-sync it at most daily (`searchKindsChanged`).
    const refusal = texts.length > 0 ? await embeddingRefusal(ctx, state.userId, state.organizationId, held.length > 0) : null;

    if (refusal !== null) {
        await ctx.runMutation(internal.agent.thread_search.markThreadSearchRefused, { threadId: args.threadId });

        // The organization's refusal also takes the vectors the chat still holds: they were embedded under another one's permission.
        if (refusal === "organization" && held.length > 0) {
            await dropHeldVectors();
        }

        texts = [];
    }

    if (texts.length > 0) {
        texts = await textsStillWanted(ctx, args.threadId, state, texts);
    }

    // One job embeds a thread's texts at a time. A job that finds them already claimed leaves them to the holder.
    const claimId = texts.length > 0 ? crypto.randomUUID() : undefined;
    const claim =
        claimId === undefined ? undefined : await ctx.runMutation(internal.agent.thread_search.claimThreadSearch, { claimId, texts, threadId: args.threadId });

    if (claim !== undefined && !claim.claimed) {
        // The holder embeds these texts and commits them. Its plan may not clear what this one does, so clear that here too.
        if (plan.clear.length > 0) {
            await ctx.runMutation(internal.agent.thread_search.commitThreadSearch, { clear: plan.clear, embedded: [], threadId: args.threadId });
        }

        // The holder may have died without committing or releasing, and this job's retries would all meet its claim. One sync
        // once the claim has lapsed embeds whatever is still missing; `changed: []` keeps a vector the holder did commit.
        if (claim.heldUntil !== null) {
            await runAfterOnShard(
                ctx.scheduler,
                Math.max(0, claim.heldUntil - Date.now()) + CLAIM_LAPSE_MARGIN_MS,
                internal.agent.thread_search.syncThreadSearch,
                { changed: [], threadId: args.threadId },
                state.userId,
                SYNC_RETRY,
            );
        }

        return;
    }

    try {
        await embedAndCommit(ctx, args.threadId, { archived: state.archived, organizationId: state.organizationId, userId: state.userId }, plan, texts);
    } finally {
        if (claimId !== undefined) {
            await ctx.runMutation(internal.agent.thread_search.releaseThreadSearch, { claimId, threadId: args.threadId });
        }
    }
};

export const syncThreadSearch = internalAction
    .input({
        changed: v.array(vSearchKind),
        /** The chat was moved to another organization: its vectors are judged again under the new one's lists. */
        recheck: v.optional(v.boolean()),
        threadId: v.id("threads"),
    })
    .action(async ({ args, ctx }) => {
        await runThreadSearchSync(ctx, { changed: args.changed, ...(args.recheck && { recheck: true }), threadId: args.threadId });
    });

/** Records that the owner's model rules refused the embedding model for this thread, for the replies' daily recheck. */
export const markThreadSearchRefused = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const thread = (await ctx.db.get("threads", args.threadId)) as Doc<"threads"> | null;

        if (thread) {
            await patchRow(ctx.db, "threads", thread, { searchRefusedAt: Date.now() });
        }

        return null;
    });

const vClaimTexts = v.array(v.object({ kind: vSearchKind, text: v.string() }));

/**
 * Takes the claim on a thread's texts before the gateway call. Not claimed when a live claim already
 * covers these texts (another job embeds them now; `heldUntil` is when that claim lapses), or when
 * the thread is gone (`heldUntil: null`).
 */
export const claimThreadSearch = internalMutation
    .input({ claimId: v.string(), texts: vClaimTexts, threadId: v.id("threads") })
    .output(v.object({ claimed: v.boolean(), heldUntil: v.union(v.number(), v.null()) }))
    .mutation(async ({ args, ctx }) => {
        const thread = (await ctx.db.get("threads", args.threadId)) as Doc<"threads"> | null;

        if (!thread) {
            return { claimed: false, heldUntil: null };
        }

        const now = Date.now();

        if (thread.searchClaim !== undefined && claimHolds(thread.searchClaim, args.texts, now)) {
            return { claimed: false, heldUntil: thread.searchClaim.expiresAt };
        }

        await patchRow(ctx.db, "threads", thread, { searchClaim: { expiresAt: now + SEARCH_CLAIM_MS, id: args.claimId, texts: args.texts } });

        return { claimed: true, heldUntil: null };
    });

/** Releases the claim this job took, if it still holds it. Another job's claim is left as it is. */
export const releaseThreadSearch = internalMutation
    .input({ claimId: v.string(), threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const thread = (await ctx.db.get("threads", args.threadId)) as Doc<"threads"> | null;

        if (thread?.searchClaim?.id === args.claimId) {
            // Removed, not kept as expired: a kept claim would hold a copy of the thread's text on the row.
            await patchRow(ctx.db, "threads", thread, { searchClaim: undefined });
        }

        return null;
    });

export const commitThreadSearch = internalMutation
    .input({
        clear: v.array(v.object({ kind: vSearchKind, vectorId: v.string() })),
        embedded: v.array(v.object({ kind: vSearchKind, text: v.string(), vectorId: v.string() })),
        /** The organization the embedded texts were judged under: a chat moved since keeps none of them, as its new one's lists were not asked. */
        organizationId: v.optional(v.union(v.string(), v.null())),
        threadId: v.id("threads"),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const thread = (await ctx.db.get("threads", args.threadId)) as Doc<"threads"> | null;
        const movedSince = thread !== null && args.organizationId !== undefined && searchOrganizationOf(thread) !== args.organizationId;
        // A thread that is gone, no longer eligible, or below the turn gate keeps none of what was embedded for it. The gate is read
        // here, in the commit, so a job that finished embedding before a turn was deleted cannot restore vectors after that delete's check.
        const keep = thread && !movedSince && isSearchEligible(thread) && hasEnoughTurns(thread.userTurnCount ?? 0) ? args.embedded : [];
        const decision = decideCommit(
            {
                summary: { text: thread?.summary, vectorId: thread?.summaryVectorId },
                title: { text: thread?.title, vectorId: thread?.titleVectorId },
            },
            keep,
            args.clear,
        );

        if (thread) {
            const changes: Record<string, string | undefined> = {};

            for (const kind of SEARCH_KINDS) {
                if (kind in decision.set) {
                    changes[SEARCH_VECTOR_FIELD[kind]] = decision.set[kind];
                }
            }

            if (Object.keys(changes).length > 0) {
                await patchRow(ctx.db, "threads", thread, changes);
            }

            // The flag was read before the embed: an archive or restore since then set nothing on these rows yet.
            for (const vectorId of decision.accepted) {
                await alignVectorArchived(ctx.db, thread, vectorId);
            }
        }

        const rejected = args.embedded.map((vector) => vector.vectorId).filter((id) => !decision.accepted.includes(id));

        for (const id of [...decision.replaced, ...rejected]) {
            await deleteVectorRow(ctx.db, id as Id<VectorTableName>);
        }

        return null;
    });

/** Deletes vectors whose thread is gone (scheduled by the threads' delete trigger). */
export const deleteThreadVectors = internalMutation
    .input({ vectorIds: v.array(v.string()) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        for (const id of args.vectorIds) {
            await deleteVectorRow(ctx.db, id as Id<VectorTableName>);
        }

        return null;
    });

/**
 * The thread each vector belongs to, for the vector ids a search returned. A vector row gone since is `null`.
 * One batched read, not a probe per id: the caller's vectors live in `embeddings_1024` (meaning search embeds at
 * `SEARCH_DIMENSION`); a caller with vectors in another dimension's table must adapt the table it reads.
 */
export const threadIdsForVectors = internalQuery
    .input({ vectorIds: v.array(v.string()) })
    .output(v.array(v.object({ threadId: v.union(v.string(), v.null()), vectorId: v.string() })))
    .query(async ({ args, ctx }) => {
        const unique = [...new Set(args.vectorIds)];

        if (unique.length === 0) {
            return [];
        }

        const { page } = await ctx.db.embeddings_1024.findMany({
            limit: unique.length,
            select: ["_id", "threadId"],
            where: { _id: { in: unique as Id<"embeddings_1024">[] } },
        });
        // The selection's own type keeps one of several columns at a time.
        const found = page as unknown as Pick<Doc<"embeddings_1024">, "_id" | "threadId">[];
        const rowById = new Map(found.map((row) => [String(row._id), row] as const));

        return args.vectorIds.map((vectorId) => {
            const row = rowById.get(vectorId);

            return { threadId: typeof row?.threadId === "string" ? row.threadId : null, vectorId };
        });
    });

/** The thread fields the visibility check reads: `isSearchEligible`, the turn gate and the returned row. */
const VISIBLE_THREAD_FIELDS = ["deleted", "deletingAt", "isTemporary", "lockedAt", "status", "tags", "title", "userId", "userTurnCount"] as const;

/**
 * The visible rows of the given threads, for the owner. A thread that is deleted,
 * temporary, locked, not theirs or back below the turn gate is dropped, whatever a
 * stale vector says: its cleanup may still be queued.
 */
export const visibleThreadsForSearch = internalQuery
    .input({ threadIds: v.array(v.string()), userId: v.string() })
    .output(v.array(v.object({ archived: v.boolean(), isChildRun: v.boolean(), threadId: v.string(), title: v.union(v.string(), v.null()) })))
    .query(async ({ args, ctx }) => {
        const unique = [...new Set(args.threadIds)];

        if (unique.length === 0) {
            return [];
        }

        const { page } = await ctx.db.threads.findMany({
            limit: unique.length,
            select: VISIBLE_THREAD_FIELDS,
            where: { _id: { in: unique as Id<"threads">[] } },
        });
        // The selection's own type keeps one of several columns at a time.
        const found = page as unknown as Pick<Doc<"threads">, "_id" | (typeof VISIBLE_THREAD_FIELDS)[number]>[];
        const rowById = new Map(found.map((row) => [String(row._id), row] as const));
        const rows: { archived: boolean; isChildRun: boolean; threadId: string; title: string | null }[] = [];

        for (const threadId of args.threadIds) {
            const thread = rowById.get(threadId);

            if (!thread || thread.userId !== args.userId || !isSearchEligible(thread) || !hasEnoughTurns(thread.userTurnCount ?? 0)) {
                continue;
            }

            rows.push({ archived: thread.status === "archived", isChildRun: isChildRunThread(thread), threadId, title: nullable(thread.title) });
        }

        return rows;
    });

export interface MeaningThread {
    archived: boolean;
    score: number;
    threadId: string;
    title: string | null;
}

/** When each shard last asked for its vector backfill from this isolate (`startArchivedBackfill`), oldest first. */
const backfillAskedAt = new Map<string, number>();

export const BACKFILL_ASK_INTERVAL_MS = 10 * 60 * 1000;
/** Shards {@link backfillAskedAt} remembers at most; past it, the oldest ask is forgotten (it may ask again sooner). */
export const BACKFILL_ASKED_MAX = 1000;

/** Records `userId`'s ask at `now`: drops asks past the interval and, over the cap, the oldest, so the map stays bounded. */
const rememberBackfillAsk = (userId: string, now: number): void => {
    // Delete first, so the re-inserted key moves to the end and the map stays in ask order.
    backfillAskedAt.delete(userId);

    for (const [key, askedAt] of backfillAskedAt) {
        if (now - askedAt < BACKFILL_ASK_INTERVAL_MS && backfillAskedAt.size < BACKFILL_ASKED_MAX) {
            break;
        }

        backfillAskedAt.delete(key);
    }

    backfillAskedAt.set(userId, now);
};

/** How many shards the throttle remembers (for tests). */
export const backfillAsksRemembered = (): number => backfillAskedAt.size;

/**
 * Starts the shard's archived-flag backfill (`thread-vector-archived.ts`) if it never ran or its chain died. Housekeeping
 * skips a shard idle past its horizon, and an RPC records no activity, so a returning user's search is what reaches it.
 * At most once per shard per isolate per interval; best effort, a search never fails on it.
 */
const startArchivedBackfill = async (ctx: ActionCtx, userId: string): Promise<void> => {
    const now = Date.now();

    if (now - (backfillAskedAt.get(userId) ?? 0) < BACKFILL_ASK_INTERVAL_MS) {
        return;
    }

    rememberBackfillAsk(userId, now);

    try {
        // The sweep keys its walk on the shard it runs on, so it must run on `userId`'s: a call naming another shard
        // (a shared thread's owner) or none at all would start nothing for this user.
        await (currentUserShard() === userId
            ? ctx.runMutation(internal.agent.thread_vector_archived.sweepThreadVectorArchived, {})
            : callOnShard(internal.agent.thread_vector_archived.sweepThreadVectorArchived, {}, { shardKey: userId }));
    } catch (error) {
        console.warn("[agent/thread-search] Could not start the archived-flag backfill:", error);
    }
};

/** The meaning search itself: {@link searchThreadsByMeaningFor} runs it beside the backfill start. */
const searchByMeaning = async (
    ctx: ActionCtx,
    args: { archivedOnly?: boolean; query: string; space: PolicySpace; userId: string },
): Promise<MeaningThread[]> => {
    const query = args.query.trim();

    if (query.length < MEANING_MIN_CHARS) {
        return [];
    }

    // A refused model is said as such, not answered with an empty list the palette would show as "nothing related". Any
    // other failure rejects too, so the palette says the search failed; its title matches do not depend on this call.
    const { embeddingModelAllowed } = await import("../chat/lib/gateway-embedding-model");
    const modelFilterRules = await loadModelFilterRules(ctx, args.userId, EMBEDDING_SPACE);

    if (!embeddingModelAllowed(modelFilterRules) || !(await organizationAllowsEmbeddingsOrThrow(ctx, args.space, args.userId))) {
        throw new LunoraError("FORBIDDEN", "Search by meaning is not available under your model rules", { data: { code: MEANING_SEARCH_REFUSED } });
    }

    const [queryVector] = await embedTexts(ctx, args.userId, [query.slice(0, 2000)], modelFilterRules);

    if (!queryVector || queryVector.length !== SEARCH_DIMENSION) {
        return [];
    }

    const hits: { _id: string; _score: number }[] = [];

    for (const kind of SEARCH_KINDS) {
        const matches = await searchVectors(ctx, queryVector, {
            dimension: SEARCH_DIMENSION as VectorDimension,
            limit: MEANING_TOP_K,
            model: SEARCH_MODEL,
            searchAllMessagesForUserId: args.userId,
            table: SEARCH_TABLE[kind],
        });

        hits.push(
            ...matches.map((match) => {
                return { _id: match._id as string, _score: match._score };
            }),
        );
    }

    if (hits.length === 0) {
        return [];
    }

    const owners = await ctx.runQuery(internal.agent.thread_search.threadIdsForVectors, { vectorIds: hits.map((hit) => hit._id) });
    const threadByVector = new Map(owners.flatMap((owner) => (owner.threadId === null ? [] : [[owner.vectorId, owner.threadId] as const])));
    // Every candidate is kept until visibility is checked: a stale hit (a locked or deleted thread) must not take a result slot.
    const ranked = bestMeaningThreadIds(
        hits.flatMap((hit) => {
            const threadId = threadByVector.get(hit._id);

            return threadId === undefined ? [] : [{ score: hit._score, threadId }];
        }),
        MEANING_MIN_SCORE,
        MEANING_TOP_K * SEARCH_KINDS.length,
    );

    if (ranked.length === 0) {
        return [];
    }

    const rows = await ctx.runQuery(internal.agent.thread_search.visibleThreadsForSearch, {
        threadIds: ranked.map((entry) => entry.threadId),
        userId: args.userId,
    });
    const scoreOf = new Map(ranked.map((entry) => [entry.threadId, entry.score] as const));

    const wanted = rows
        .filter((row) => args.archivedOnly !== true || row.archived)
        .toSorted((a, b) => (scoreOf.get(b.threadId) ?? 0) - (scoreOf.get(a.threadId) ?? 0));

    return ownChatsFirst(wanted, (row) => row.isChildRun)
        .slice(0, MEANING_RESULT_LIMIT)
        .map((row) => {
            return { archived: row.archived, score: scoreOf.get(row.threadId) ?? 0, threadId: row.threadId, title: row.title };
        });
};

/**
 * The palette's meaning search for one person: embed the query, read the nearest
 * title and summary vectors among their own, map each to its thread and keep the
 * best ones. With `archivedOnly`, active threads are dropped before the result
 * limit, so archived candidates ranked below them still fill it. The candidates are
 * still the closest vectors overall: the search does not filter on the vectors'
 * archived flag in the index yet, so an archived thread ranked below every candidate is not found.
 * Returns `[]` for a query too short to embed. Throws `FORBIDDEN` with `data.code` {@link MEANING_SEARCH_REFUSED}
 * when the person's model rules refuse the embedding model, so the palette tells that apart from "nothing related";
 * rejects when the embedding fails.
 */
export const searchThreadsByMeaningFor = async (
    ctx: ActionCtx,
    args: { archivedOnly?: boolean; query: string; space: PolicySpace; userId: string },
): Promise<MeaningThread[]> => {
    // Runs beside the search, not ahead of it: the embed and vector reads do not queue behind a shard round-trip. An
    // action ctx has no `waitUntil`, so it is awaited before returning; it never rejects.
    const backfill = startArchivedBackfill(ctx, args.userId);

    try {
        return await searchByMeaning(ctx, args);
    } finally {
        await backfill;
    }
};

export const searchThreadsByMeaning = authAction
    .use(rateLimit("threads/meaning"))
    .input({ archivedOnly: v.optional(v.boolean()), query: v.string().max(MAX_LENGTH.long) })
    .output(v.array(v.object({ archived: v.boolean(), score: v.number(), threadId: v.string(), title: v.union(v.string(), v.null()) })))
    .action(async ({ args, ctx }) => {
        if (args.query.trim().length > 2000) {
            throw new LunoraError("BAD_REQUEST", "Query must be at most 2000 characters");
        }

        // The query is typed in a session: the request's own sign-in decides which organization's lists apply to it.
        const space = await sessionEmbeddingSpace(ctx, ctx.user.userId);

        return await searchThreadsByMeaningFor(ctx, { archivedOnly: args.archivedOnly, query: args.query, space, userId: ctx.user.userId });
    });
