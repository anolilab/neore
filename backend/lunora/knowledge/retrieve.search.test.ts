/**
 * `search` embeds the query once, as the REQUESTER, and hands that vector to
 * every scope it searches — its own shard's files and each shared collection
 * on its owner's shard. It used to embed per owner, billed to the owner.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../_generated/internal";
import { searchKnowledgeBase } from "./retrieve";

const mocks = vi.hoisted(() => {
    return {
        callOnShard: vi.fn(async () => []),
        createGatewayEmbeddingModel: vi.fn((_gateway: unknown, { userId }: { userId: string }) => {
            return { billedTo: userId };
        }),
        embedMany: vi.fn(async () => {
            return { embeddings: [Array.from({ length: 768 }, (_unused, index) => index / 768)] };
        }),
        searchVectors: vi.fn(async () => []),
    };
});

vi.mock("../chat/lib/gateway-embedding-model", () => {
    return { createGatewayEmbeddingModel: mocks.createGatewayEmbeddingModel, embeddingModelAllowed: () => true };
});
vi.mock("../agent/client/search", () => {
    return { embedMany: mocks.embedMany };
});
vi.mock("../agent/vector/index", () => {
    return { searchVectors: mocks.searchVectors };
});
vi.mock("../lib/cross-shard", () => {
    return { callOnShard: mocks.callOnShard };
});

const REQUESTER = "user-member";

/** What the task of a run lets it search (`getTaskKnowledgeLimits`); `null` is no limit. */
let taskLimits: { collectionIds: string[]; fileIds: string[] } | null = null;

const makeCtx = (scope: { fileIds: string[]; foreign: { collectionIds: string[]; ownerId: string }[]; hasExplicitScope: boolean }, gated: string[] = []) => {
    const runQuery = vi.fn(async (reference: unknown) => {
        if (reference === internal.knowledge.collections.resolveRetrievalScope) {
            return scope;
        }

        if (reference === internal.knowledge.collections.gatedKnowledgeFileIds) {
            return gated;
        }

        if (reference === internal.tasks.scope.getTaskKnowledgeLimits) {
            return taskLimits;
        }

        if (reference === internal.knowledge.functions.getIndexedFileIds) {
            return ["own-1", "own-2"];
        }

        return [];
    });

    return { runMutation: vi.fn(async () => null), runQuery } as never;
};

beforeEach(() => {
    taskLimits = null;
    vi.clearAllMocks();
});

describe(searchKnowledgeBase, () => {
    it("embeds once under the requester and reuses the vector for every owner's shared collections", async () => {
        const ctx = makeCtx({
            fileIds: ["own-1"],
            foreign: [
                { collectionIds: ["c-a"], ownerId: "owner-a" },
                { collectionIds: ["c-b"], ownerId: "owner-b" },
            ],
            hasExplicitScope: true,
        });

        await searchKnowledgeBase(ctx, { query: "refund policy", threadId: "t1", userId: REQUESTER });

        expect(mocks.embedMany).toHaveBeenCalledOnce();
        // Over the action's gateway binding (`gatewayFetch(ctx)`), billed to the requester.
        expect(mocks.createGatewayEmbeddingModel).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
            modelFilterRules: expect.any(Object),
            userId: REQUESTER,
        });
        expect(mocks.callOnShard).toHaveBeenCalledTimes(2);

        for (const [, callArgs] of mocks.callOnShard.mock.calls as unknown as [unknown, { queryVector: number[]; requesterId: string }][]) {
            expect(callArgs.requesterId).toBe(REQUESTER);
            expect(callArgs.queryVector).toHaveLength(768);
        }
    });

    it("asks Vectorize for a wide top-K when the scope is a subset of the owner's index, a narrow one otherwise", async () => {
        await searchKnowledgeBase(makeCtx({ fileIds: ["own-1"], foreign: [], hasExplicitScope: true }), { query: "q", threadId: "t1", userId: REQUESTER });
        await searchKnowledgeBase(makeCtx({ fileIds: [], foreign: [], hasExplicitScope: false }), { query: "q", threadId: "t1", userId: REQUESTER });

        const limits = (mocks.searchVectors.mock.calls as unknown as [unknown, unknown, { limit: number; searchAllMessagesForUserId: string }][]).map(
            (call) => [call[2].limit, call[2].searchAllMessagesForUserId],
        );

        expect(limits).toStrictEqual([
            [100, REQUESTER],
            [15, REQUESTER],
        ]);
    });

    it("drops explicit file ids that sit on a locked chat the request does not open (negative)", async () => {
        const ctx = makeCtx({ fileIds: [], foreign: [], hasExplicitScope: false }, ["locked-1"]);

        await searchKnowledgeBase(ctx, { fileIds: ["own-1", "locked-1"], query: "q", userId: REQUESTER });

        expect((ctx as unknown as { runQuery: ReturnType<typeof vi.fn> }).runQuery).toHaveBeenCalledWith(
            internal.knowledge.functions.keywordSearchChunks,
            expect.objectContaining({ knowledgeFileIds: ["own-1"] }),
        );
    });

    it("searches nothing when every explicit id is on a locked chat (negative)", async () => {
        const ctx = makeCtx({ fileIds: [], foreign: [], hasExplicitScope: false }, ["locked-1"]);

        await expect(searchKnowledgeBase(ctx, { fileIds: ["locked-1"], query: "q", userId: REQUESTER })).resolves.toStrictEqual([]);
        expect(mocks.embedMany).not.toHaveBeenCalled();
        expect(mocks.searchVectors).not.toHaveBeenCalled();
    });

    it("keeps the general index from reaching a locked chat's file, but keeps unlocked files (negative and positive)", async () => {
        const ctx = makeCtx({ fileIds: [], foreign: [], hasExplicitScope: false }, ["own-2"]);

        await searchKnowledgeBase(ctx, { query: "q", userId: REQUESTER });

        expect((ctx as unknown as { runQuery: ReturnType<typeof vi.fn> }).runQuery).toHaveBeenCalledWith(
            internal.knowledge.functions.keywordSearchChunks,
            expect.objectContaining({ knowledgeFileIds: ["own-1"] }),
        );
    });

    it("drops a thread-scope file that also sits on another locked chat, and keeps the rest (negative and positive)", async () => {
        const ctx = makeCtx({ fileIds: ["own-1", "shared-with-locked"], foreign: [], hasExplicitScope: true }, ["shared-with-locked"]);

        await searchKnowledgeBase(ctx, { query: "q", threadId: "t1", userId: REQUESTER });

        expect((ctx as unknown as { runQuery: ReturnType<typeof vi.fn> }).runQuery).toHaveBeenCalledWith(
            internal.knowledge.functions.keywordSearchChunks,
            expect.objectContaining({ knowledgeFileIds: ["own-1"] }),
        );
    });

    it("searches nothing when every thread-scope file is on another locked chat (negative)", async () => {
        const ctx = makeCtx({ fileIds: ["locked-1"], foreign: [], hasExplicitScope: true }, ["locked-1"]);

        await expect(searchKnowledgeBase(ctx, { query: "q", threadId: "t1", userId: REQUESTER })).resolves.toStrictEqual([]);
        expect(mocks.embedMany).not.toHaveBeenCalled();
    });

    it("passes the admitted run and the proof to the gate, so the named chat opens (positive)", async () => {
        const ctx = makeCtx({ fileIds: [], foreign: [], hasExplicitScope: false }, []);

        await searchKnowledgeBase(ctx, { admittedRun: true, fileIds: ["own-1"], query: "q", threadId: "t1", userId: REQUESTER });

        expect((ctx as unknown as { runQuery: ReturnType<typeof vi.fn> }).runQuery).toHaveBeenCalledWith(
            internal.knowledge.collections.gatedKnowledgeFileIds,
            expect.objectContaining({ admittedRun: true, threadId: "t1", userId: REQUESTER }),
        );
    });

    it("still runs the keyword leg when the query cannot be embedded", async () => {
        mocks.createGatewayEmbeddingModel.mockImplementationOnce(() => {
            throw new Error("the gateway's service binding is not bound");
        });

        const ctx = makeCtx({ fileIds: ["own-1"], foreign: [{ collectionIds: ["c-a"], ownerId: "owner-a" }], hasExplicitScope: true });

        await expect(searchKnowledgeBase(ctx, { query: "q", threadId: "t1", userId: REQUESTER })).resolves.toStrictEqual([]);
        expect(mocks.searchVectors).not.toHaveBeenCalled();
        expect((mocks.callOnShard.mock.calls[0] as unknown as [unknown, { queryVector: unknown }])[1].queryVector).toBeNull();
        expect((ctx as unknown as { runQuery: ReturnType<typeof vi.fn> }).runQuery).toHaveBeenCalledWith(
            internal.knowledge.functions.keywordSearchChunks,
            expect.objectContaining({ knowledgeFileIds: ["own-1"] }),
        );
    });
});

describe("a hit from a collection another member shared", () => {
    const SHARED_HIT = { chunkId: "chunk-a", chunkIndex: 0, content: "Their words.", fileId: "file-a", fileName: "a.md", score: 1 };
    const sharedScope = { fileIds: ["own-1"], foreign: [{ collectionIds: ["c-a"], ownerId: "owner-a" }], hasExplicitScope: true };
    const marks = (ctx: never) => (ctx as unknown as { runMutation: ReturnType<typeof vi.fn> }).runMutation.mock.calls;

    it("marks the chat it is read for before the hit is returned", async () => {
        mocks.callOnShard.mockResolvedValueOnce([SHARED_HIT] as never);

        const ctx = makeCtx(sharedScope);
        const hits = await searchKnowledgeBase(ctx, { query: "q", threadId: "t1", userId: REQUESTER });

        expect(hits.map((hit) => hit.chunkId)).toStrictEqual(["chunk-a"]);
        expect(marks(ctx)).toStrictEqual([[internal.agent.others_words_mark.markOthersWordsOfRun, { threadId: "t1", userId: REQUESTER }]]);
    });

    it("returns no hit when the mark fails", async () => {
        mocks.callOnShard.mockResolvedValueOnce([SHARED_HIT] as never);

        const ctx = makeCtx(sharedScope);

        (ctx as unknown as { runMutation: ReturnType<typeof vi.fn> }).runMutation.mockRejectedValueOnce(new Error("the mark failed"));

        await expect(searchKnowledgeBase(ctx, { query: "q", threadId: "t1", userId: REQUESTER })).rejects.toThrow("the mark failed");
    });

    it("marks nothing when no hit is another member's", async () => {
        const quiet = makeCtx(sharedScope);

        await searchKnowledgeBase(quiet, { query: "q", threadId: "t1", userId: REQUESTER });
        expect(marks(quiet)).toStrictEqual([]);
    });
});

describe("a hit from a file added from a sign-in not the owner's own", () => {
    const OWN_HIT = { chunkId: "chunk-own", chunkIndex: 0, content: "My words.", fileId: "own-1", fileName: "own.md", score: 1 };
    const ownScope = { fileIds: ["own-1"], foreign: [], hasExplicitScope: true };
    const marks = (ctx: never) => (ctx as unknown as { runMutation: ReturnType<typeof vi.fn> }).runMutation.mock.calls;
    /** The keyword leg answers `hits` for this shard's files. */
    const withKeywordHits = (ctx: never, hits: unknown[]) => {
        const { runQuery } = ctx as unknown as { runQuery: ReturnType<typeof vi.fn> };
        const answer = runQuery.getMockImplementation() as (reference: unknown, args: unknown) => Promise<unknown>;

        runQuery.mockImplementation(async (reference: unknown, args: unknown) =>
            reference === internal.knowledge.functions.keywordSearchChunks ? hits : await answer(reference, args),
        );

        return ctx;
    };

    it("marks the chat it is read for before the hit is returned, and hands the flag on to no caller", async () => {
        const ctx = withKeywordHits(makeCtx(ownScope), [{ ...OWN_HIT, addedByOthers: true }]);
        const hits = await searchKnowledgeBase(ctx, { query: "q", threadId: "t1", userId: REQUESTER });

        expect(hits.map((hit) => hit.chunkId)).toStrictEqual(["chunk-own"]);
        expect(hits[0]).not.toHaveProperty("addedByOthers");
        expect(marks(ctx)).toStrictEqual([[internal.agent.others_words_mark.markOthersWordsOfRun, { threadId: "t1", userId: REQUESTER }]]);
    });

    it("returns no hit when the mark fails", async () => {
        const ctx = withKeywordHits(makeCtx(ownScope), [{ ...OWN_HIT, addedByOthers: true }]);

        (ctx as unknown as { runMutation: ReturnType<typeof vi.fn> }).runMutation.mockRejectedValueOnce(new Error("the mark failed"));

        await expect(searchKnowledgeBase(ctx, { query: "q", threadId: "t1", userId: REQUESTER })).rejects.toThrow("the mark failed");
    });

    it("marks nothing for a hit from the owner's own file", async () => {
        const ctx = withKeywordHits(makeCtx(ownScope), [OWN_HIT]);
        const hits = await searchKnowledgeBase(ctx, { query: "q", threadId: "t1", userId: REQUESTER });

        expect(hits.map((hit) => hit.chunkId)).toStrictEqual(["chunk-own"]);
        expect(marks(ctx)).toStrictEqual([]);
    });
});

describe("a search by a task limited to some files", () => {
    const NO_SCOPE = { fileIds: [], foreign: [], hasExplicitScope: false };
    const searched = (ctx: never): unknown => {
        const { calls } = (ctx as unknown as { runQuery: { mock: { calls: [unknown, { knowledgeFileIds?: string[] }][] } } }).runQuery.mock;

        return calls.find(([reference]) => reference === internal.knowledge.functions.keywordSearchChunks)?.[1].knowledgeFileIds;
    };
    const search = async (ctx: never, extra: Partial<Parameters<typeof searchKnowledgeBase>[1]> = {}) =>
        await searchKnowledgeBase(ctx, { chainSource: "task:t1", query: "q", threadId: "thread-1", userId: REQUESTER, ...extra });

    it("reads no other file: not through the whole index, not by an id the model names, not through what the chat holds", async () => {
        taskLimits = { collectionIds: [], fileIds: ["own-2"] };

        const whole = makeCtx(NO_SCOPE);
        const byId = makeCtx(NO_SCOPE);
        const attached = makeCtx({ fileIds: ["own-1", "own-2"], foreign: [], hasExplicitScope: true });

        await search(whole);
        await search(byId, { fileIds: ["own-1", "own-2"] });
        await search(attached);

        expect([searched(whole), searched(byId), searched(attached)]).toStrictEqual([["own-2"], ["own-2"], ["own-2"]]);
    });

    it("keeps only the shared collections it names, and searches nothing when none of its files is left", async () => {
        taskLimits = { collectionIds: ["c-a"], fileIds: [] };

        await search(
            makeCtx({
                fileIds: ["own-1"],
                foreign: [
                    { collectionIds: ["c-a", "c-x"], ownerId: "owner-a" },
                    { collectionIds: ["c-b"], ownerId: "owner-b" },
                ],
                hasExplicitScope: true,
            }),
        );

        const calls = mocks.callOnShard.mock.calls as unknown as [unknown, { collectionIds: string[] }][];

        expect(calls.map(([, args]) => args.collectionIds)).toStrictEqual([["c-a"]]);

        taskLimits = { collectionIds: [], fileIds: ["deleted"] };
        mocks.embedMany.mockClear();

        expect(await search(makeCtx(NO_SCOPE))).toStrictEqual([]);
        expect(mocks.embedMany).not.toHaveBeenCalled();
    });

    it("changes nothing for a run of no task", async () => {
        taskLimits = { collectionIds: [], fileIds: [] };

        const ctx = makeCtx(NO_SCOPE);

        await search(ctx, { chainSource: "trigger:t1" });
        expect(searched(ctx)).toStrictEqual(["own-1", "own-2"]);
    });
});
