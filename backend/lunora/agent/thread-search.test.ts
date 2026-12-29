/**
 * The sync and the meaning search, with the model replaced by a fake embedder.
 * The fake gives every text the same vector, so a match is decided by the mocked
 * index, not by a real model: these tests check the wiring, not the ranking.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import { internal } from "../_generated/internal";
import schema from "../schema";
import { addMessagesHandler, updateMessage } from "./messages";
import { MEANING_MIN_CHARS, MEANING_SEARCH_REFUSED } from "./thread-search-plan";
import { SYNC_RETRY } from "./thread-search-triggers";
import { runThreadSearchSync, searchThreadsByMeaningFor, threadIdsForVectors, visibleThreadsForSearch } from "./thread-search";
import type { MockRunContext } from "../../test/mock-run-context";

const mocks = vi.hoisted(() => {
    return {
        callOnShard: vi.fn(async (_ref: unknown, _args: unknown, _options?: { shardKey?: string }) => null),
        embeddingModelAllowed: vi.fn(() => true),
        embedMany: vi.fn(async (_ctx: unknown, { values }: { values: string[] }) => {
            return { embeddings: values.map(() => Array.from({ length: 1024 }, (_unused, index) => (index === 0 ? 1 : 0))) };
        }),
        loadModelFilterRules: vi.fn(async () => {
            return {};
        }),
        organizationList: vi.fn(),
        searchVectors: vi.fn(async (_ctx: unknown, _vector: number[], _args: { table: string }) => [] as { _id: string; _score: number }[]),
    };
});

vi.mock("../chat/lib/gateway-embedding-model", () => {
    return {
        createGatewayEmbeddingModel: () => {
            return {};
        },
        embeddingModelAllowed: mocks.embeddingModelAllowed,
    };
});
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: mocks.loadModelFilterRules,
        readOrganizationModelList: mocks.organizationList,
    };
});
vi.mock("../lib/cross-shard", () => {
    return { callOnShard: mocks.callOnShard };
});
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => async () => new Response(null) };
});
vi.mock("./client/search", () => {
    return { embedMany: mocks.embedMany };
});
vi.mock("./vector", () => {
    return { searchVectors: mocks.searchVectors };
});

const THREAD = "thread-pdf" as never;

interface Fixture {
    readThreadSearchState?: unknown;
    threadIdsForVectors?: { threadId: string | null; vectorId: string }[];
    visibleThreads?: { archived: boolean; threadId: string; title: string | null }[];
}

const makeCtx = (fixture: Fixture) => {
    const runQuery = vi.fn(async (reference: unknown) => {
        if (reference === internal.agent.thread_search.readThreadSearchState) {
            return fixture.readThreadSearchState ?? null;
        }

        if (reference === internal.agent.thread_search.threadIdsForVectors) {
            return fixture.threadIdsForVectors ?? [];
        }

        if (reference === internal.agent.thread_search.visibleThreadsForSearch) {
            return fixture.visibleThreads ?? [];
        }

        return null;
    });
    const runMutation = vi.fn(async (reference: unknown, args: { ids?: string[]; vectors?: unknown[] }) => {
        if (reference === internal.agent.vector.insertBatch) {
            return (args.vectors ?? []).map((_vector, index) => `vec-${String(index)}`);
        }

        if (reference === internal.agent.thread_search.claimThreadSearch) {
            return { claimed: true, heldUntil: null };
        }

        return null;
    });

    return { runMutation, runQuery } as never;
};

const readyThread = (overrides: Record<string, unknown> = {}) => {
    return {
        archived: false,
        eligible: true,
        enoughTurns: true,
        organizationId: null,
        summary: { text: null, vectorId: null },
        title: { text: "PDF totals off by one", vectorId: null },
        userId: "user-1",
        ...overrides,
    };
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.embeddingModelAllowed.mockReturnValue(true);
});

describe(runThreadSearchSync, () => {
    it("embeds the title of an eligible thread past the turn gate and commits it", async () => {
        const ctx = makeCtx({ readThreadSearchState: readyThread() });

        await runThreadSearchSync(ctx as never, { changed: ["title"], threadId: THREAD });

        expect(mocks.embedMany).toHaveBeenCalledOnce();
        expect(mocks.embedMany.mock.calls[0]?.[1]).toMatchObject({ userId: "user-1", values: ["PDF totals off by one"] });
    });

    it("writes the thread's archived flag on the vector it inserts", async () => {
        const ctx = makeCtx({ readThreadSearchState: readyThread({ archived: true }) }) as unknown as MockRunContext;

        await runThreadSearchSync(ctx as never, { changed: ["title"], threadId: THREAD });

        expect(ctx.runMutation).toHaveBeenCalledWith(internal.agent.vector.insertBatch, {
            vectorDimension: 1024,
            vectors: [expect.objectContaining({ archived: true, table: "threadTitle", userId: "user-1" })],
        });
    });

    it("embeds nothing for a locked thread, and clears the vectors it still holds", async () => {
        const ctx = makeCtx({
            readThreadSearchState: readyThread({ eligible: false, title: { text: "Secret", vectorId: "stored-title" } }),
        });

        await runThreadSearchSync(ctx as never, { changed: ["title", "summary"], threadId: THREAD });

        expect(mocks.embedMany).not.toHaveBeenCalled();
        expect((ctx as unknown as MockRunContext).runMutation).toHaveBeenCalledWith(internal.agent.thread_search.commitThreadSearch, {
            clear: [{ kind: "title", vectorId: "stored-title" }],
            embedded: [],
            organizationId: null,
            threadId: THREAD,
        });
    });

    it("embeds nothing for a thread with three user turns or fewer", async () => {
        const ctx = makeCtx({ readThreadSearchState: readyThread({ enoughTurns: false }) });

        await runThreadSearchSync(ctx as never, { changed: ["title"], threadId: THREAD });

        expect(mocks.embedMany).not.toHaveBeenCalled();
    });

    it("does not embed when the owner's model rules refuse the embedding model, and only records the refusal", async () => {
        mocks.embeddingModelAllowed.mockReturnValue(false);
        const ctx = makeCtx({ readThreadSearchState: readyThread() });

        await runThreadSearchSync(ctx as never, { changed: ["title"], threadId: THREAD });

        const { runMutation } = ctx as unknown as MockRunContext;

        expect(mocks.embedMany).not.toHaveBeenCalled();
        expect(runMutation).toHaveBeenCalledTimes(1);
        expect(runMutation).toHaveBeenCalledWith(internal.agent.thread_search.markThreadSearchRefused, { threadId: THREAD });
    });

    describe("under an organization's model list", () => {
        const sync = async (organizationId: string | null, overrides: Record<string, unknown> = {}) => {
            const ctx = makeCtx({ readThreadSearchState: readyThread({ organizationId, ...overrides }) });

            await runThreadSearchSync(ctx as never, { changed: ["title"], threadId: THREAD });

            return ctx as unknown as MockRunContext;
        };

        it("reads no policy for a personal chat", async () => {
            await sync(null);

            expect(mocks.organizationList).not.toHaveBeenCalled();
            expect(mocks.embedMany).toHaveBeenCalledOnce();
        });

        it("embeds nothing and records the refusal when the providers do not name cloudflare", async () => {
            mocks.organizationList.mockResolvedValue({ kind: "list", providers: ["openai"] });

            const { runMutation } = await sync("org-a");

            expect(mocks.embedMany).not.toHaveBeenCalled();
            expect(runMutation).toHaveBeenCalledWith(internal.agent.thread_search.markThreadSearchRefused, { threadId: THREAD });
        });

        it("embeds only when the model list names bge-m3, and a reranker alone does not open it", async () => {
            mocks.organizationList.mockResolvedValue({ allowed: ["bge-reranker-base"], kind: "list" });
            await sync("org-a");
            expect(mocks.embedMany).not.toHaveBeenCalled();

            mocks.organizationList.mockResolvedValue({ allowed: ["openai/gpt-5", "bge-m3"], kind: "list", providers: ["cloudflare"] });
            await sync("org-a");
            expect(mocks.embedMany).toHaveBeenCalledOnce();
        });

        it("sends nothing when the chat moved to another organization between the check and the send", async () => {
            mocks.organizationList.mockResolvedValue({ allowed: ["bge-m3"], kind: "list", providers: ["cloudflare"] });
            const runQuery = vi
                .fn()
                .mockResolvedValueOnce(readyThread({ organizationId: "org-a" }))
                .mockResolvedValueOnce(readyThread({ organizationId: "org-b" }));
            const runMutation = vi.fn(async () => null);

            await runThreadSearchSync({ runMutation, runQuery } as never, { changed: ["title"], threadId: THREAD });

            expect(mocks.embedMany).not.toHaveBeenCalled();
            expect(runMutation).not.toHaveBeenCalledWith(internal.agent.vector.insertBatch, expect.anything());
        });

        it("hands the organization its texts were judged under to the commit, which keeps no vector for a chat moved since", async () => {
            mocks.organizationList.mockResolvedValue({ kind: "none" });

            const { runMutation } = await sync("org-a");
            const commit = runMutation.mock.calls.find(([reference]) => reference === internal.agent.thread_search.commitThreadSearch);

            expect(commit?.[1]).toMatchObject({ organizationId: "org-a" });
        });

        describe("a chat moved to another organization", () => {
            const held = { summary: { text: null, vectorId: null }, title: { text: "PDF totals off by one", vectorId: "stored-title" } };
            const recheck = async (organization: object) => {
                mocks.organizationList.mockResolvedValue(organization);
                const ctx = makeCtx({ readThreadSearchState: readyThread({ ...held, organizationId: "org-b" }) });

                await runThreadSearchSync(ctx as never, { changed: [], recheck: true, threadId: THREAD });

                return ctx as unknown as MockRunContext;
            };

            it("keeps no vector the new organization's lists refuse", async () => {
                const { runMutation } = await recheck({ kind: "list", providers: ["openai"] });

                expect(runMutation).toHaveBeenCalledWith(internal.agent.thread_search.commitThreadSearch, {
                    clear: [{ kind: "title", vectorId: "stored-title" }],
                    embedded: [],
                    organizationId: "org-b",
                    threadId: THREAD,
                });
                expect(mocks.embedMany).not.toHaveBeenCalled();
            });

            it("keeps its vectors when the new organization lists the model", async () => {
                const { runMutation } = await recheck({ allowed: ["bge-m3"], kind: "list", providers: ["cloudflare"] });

                expect(runMutation).not.toHaveBeenCalledWith(internal.agent.thread_search.commitThreadSearch, expect.anything());
            });

            it("asks nothing of a sync that is no recheck, so an ordinary one reads no policy for held vectors", async () => {
                mocks.organizationList.mockResolvedValue({ kind: "list", providers: ["openai"] });
                const ctx = makeCtx({ readThreadSearchState: readyThread({ ...held, organizationId: "org-b" }) });

                await runThreadSearchSync(ctx as never, { changed: [], threadId: THREAD });

                expect(mocks.organizationList).not.toHaveBeenCalled();
            });

            it("drops the held vectors when the organization refuses the model even though the owner's own rules refuse it too", async () => {
                mocks.embeddingModelAllowed.mockReturnValue(false);
                mocks.organizationList.mockResolvedValue({ kind: "list", providers: ["openai"] });
                const ctx = makeCtx({ readThreadSearchState: readyThread({ ...held, organizationId: "org-b" }) });

                await runThreadSearchSync(ctx as never, { changed: ["title"], threadId: THREAD });

                expect((ctx as unknown as MockRunContext).runMutation).toHaveBeenCalledWith(internal.agent.thread_search.commitThreadSearch, {
                    clear: [{ kind: "title", vectorId: "stored-title" }],
                    embedded: [],
                    organizationId: "org-b",
                    threadId: THREAD,
                });

                mocks.embeddingModelAllowed.mockClear();
                const recheckCtx = makeCtx({ readThreadSearchState: readyThread({ ...held, organizationId: "org-b" }) });

                await runThreadSearchSync(recheckCtx as never, { changed: [], recheck: true, threadId: THREAD });

                expect((recheckCtx as unknown as MockRunContext).runMutation).toHaveBeenCalledWith(
                    internal.agent.thread_search.commitThreadSearch,
                    expect.objectContaining({ clear: [{ kind: "title", vectorId: "stored-title" }] }),
                );
            });

            it("also drops the vectors a title change would replace, when the organization refuses the model", async () => {
                mocks.organizationList.mockResolvedValue({ kind: "list", providers: ["openai"] });
                const ctx = makeCtx({ readThreadSearchState: readyThread({ ...held, organizationId: "org-b" }) });

                await runThreadSearchSync(ctx as never, { changed: ["title"], threadId: THREAD });

                expect((ctx as unknown as MockRunContext).runMutation).toHaveBeenCalledWith(internal.agent.thread_search.commitThreadSearch, {
                    clear: [{ kind: "title", vectorId: "stored-title" }],
                    embedded: [],
                    organizationId: "org-b",
                    threadId: THREAD,
                });
            });
        });

        it("fails the sync for the scheduler to retry when the policy cannot be read, and does not park the chat", async () => {
            mocks.organizationList.mockRejectedValue(new Error("policy read failed"));
            const ctx = makeCtx({ readThreadSearchState: readyThread({ organizationId: "org-a" }) });

            await expect(runThreadSearchSync(ctx as never, { changed: ["title"], threadId: THREAD })).rejects.toThrow("could not be read");

            expect(mocks.embedMany).not.toHaveBeenCalled();
            expect((ctx as unknown as MockRunContext).runMutation).not.toHaveBeenCalledWith(
                internal.agent.thread_search.markThreadSearchRefused,
                expect.anything(),
            );
        });

        it("still clears the vectors a thread holds when its organization refuses the model", async () => {
            mocks.organizationList.mockResolvedValue({ kind: "list", providers: ["openai"] });

            const { runMutation } = await sync("org-a", { eligible: false, title: { text: "Secret", vectorId: "stored-title" } });

            expect(mocks.embedMany).not.toHaveBeenCalled();
            expect(runMutation).toHaveBeenCalledWith(internal.agent.thread_search.commitThreadSearch, {
                clear: [{ kind: "title", vectorId: "stored-title" }],
                embedded: [],
                organizationId: "org-a",
                threadId: THREAD,
            });
        });
    });

    it("embeds the trimmed title and commits the vector under that same text", async () => {
        const ctx = makeCtx({ readThreadSearchState: readyThread({ title: { text: "  PDF totals off by one  ", vectorId: null } }) });

        await runThreadSearchSync(ctx as never, { changed: ["title"], threadId: THREAD });

        expect(mocks.embedMany.mock.calls[0]?.[1]).toMatchObject({ values: ["PDF totals off by one"] });

        const { runMutation } = ctx as unknown as MockRunContext;
        const commit = runMutation.mock.calls.find(([reference]) => reference === internal.agent.thread_search.commitThreadSearch);

        expect(commit?.[1]).toMatchObject({ embedded: [{ kind: "title", text: "PDF totals off by one" }] });
    });

    /** A claim mutation that finds these texts held by another job until `heldUntil`. */
    const heldClaim = (heldUntil: number) =>
        vi.fn(async (reference: unknown) => (reference === internal.agent.thread_search.claimThreadSearch ? { claimed: false, heldUntil } : null));

    it("sends nothing when another job's live claim already covers these texts, and syncs again once that claim lapses", async () => {
        vi.useFakeTimers({ now: 1_000_000 });

        try {
            const runQuery = vi.fn(async () => readyThread());
            const runMutation = heldClaim(1_000_000 + 240_000);
            const scheduler = { runAfter: vi.fn(async () => "job") };

            await runThreadSearchSync({ runMutation, runQuery, scheduler } as never, { changed: ["title"], threadId: THREAD });

            expect(mocks.embedMany).not.toHaveBeenCalled();
            expect(runMutation).toHaveBeenCalledTimes(1);
            // The holder may have died before committing: one sync after its claim lapses embeds what is still missing.
            expect(scheduler.runAfter).toHaveBeenCalledExactlyOnceWith(
                240_000 + 5000,
                internal.agent.thread_search.syncThreadSearch,
                { changed: [], threadId: THREAD },
                { retry: SYNC_RETRY, shardKey: "user-1" },
            );
        } finally {
            vi.useRealTimers();
        }
    });

    it("still clears a stale vector when another job's live claim covers the texts", async () => {
        const runQuery = vi.fn(async () => readyThread({ summary: { text: null, vectorId: "old-summary" } }));
        const runMutation = heldClaim(Date.now() + 60_000);
        const scheduler = { runAfter: vi.fn(async () => "job") };

        await runThreadSearchSync({ runMutation, runQuery, scheduler } as never, { changed: ["title", "summary"], threadId: THREAD });

        expect(runMutation).toHaveBeenCalledWith(internal.agent.thread_search.commitThreadSearch, {
            clear: [{ kind: "summary", vectorId: "old-summary" }],
            embedded: [],
            threadId: THREAD,
        });
    });

    it("releases its claim after the commit, whatever the outcome", async () => {
        const ctx = makeCtx({ readThreadSearchState: readyThread() });

        await runThreadSearchSync(ctx as never, { changed: ["title"], threadId: THREAD });

        const { runMutation } = ctx as unknown as MockRunContext;
        const claim = runMutation.mock.calls.find(([reference]) => reference === internal.agent.thread_search.claimThreadSearch);
        const release = runMutation.mock.calls.find(([reference]) => reference === internal.agent.thread_search.releaseThreadSearch);

        expect(release?.[1]).toMatchObject({ claimId: claim?.[1]?.claimId, threadId: THREAD });
    });

    it("deletes the vectors it already wrote when a later insert fails, and throws so the scheduler retries", async () => {
        let inserts = 0;
        const runMutation = vi.fn(async (reference: unknown) => {
            if (reference === internal.agent.vector.insertBatch) {
                inserts += 1;

                if (inserts === 2) {
                    throw new Error("insert down");
                }

                return ["vec-title"];
            }

            if (reference === internal.agent.thread_search.claimThreadSearch) {
                return { claimed: true, heldUntil: null };
            }

            return null;
        });
        const runQuery = vi.fn(async () => readyThread({ summary: { text: "A summary", vectorId: null } }));

        await expect(runThreadSearchSync({ runMutation, runQuery } as never, { changed: ["title", "summary"], threadId: THREAD })).rejects.toThrow(
            "insert down",
        );

        expect(runMutation).toHaveBeenCalledWith(internal.agent.vector.deleteBatch, { ids: ["vec-title"] });
        expect(runMutation).not.toHaveBeenCalledWith(internal.agent.thread_search.commitThreadSearch, expect.anything());
    });

    it("keeps the stored vectors, writes nothing, and throws so the scheduler retries when the embedder fails", async () => {
        mocks.embedMany.mockRejectedValueOnce(new Error("gateway down"));
        const ctx = makeCtx({ readThreadSearchState: readyThread({ title: { text: "Moved", vectorId: "old" } }) });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

        await expect(runThreadSearchSync(ctx as never, { changed: ["title"], threadId: THREAD })).rejects.toThrow("gateway down");

        const { runMutation } = ctx as unknown as MockRunContext;

        expect(runMutation).not.toHaveBeenCalledWith(internal.agent.vector.insertBatch, expect.anything());
        expect(runMutation).not.toHaveBeenCalledWith(internal.agent.thread_search.commitThreadSearch, expect.anything());
        warn.mockRestore();
    });

    it("sends no text to the gateway, and commits nothing, when a lock lands after the plan read the thread", async () => {
        const reads = [readyThread(), readyThread({ eligible: false })];
        const runQuery = vi.fn(async () => reads.shift() ?? null);
        const runMutation = vi.fn(async () => []);

        await runThreadSearchSync({ runMutation, runQuery } as never, { changed: ["title"], threadId: THREAD });

        expect(mocks.embedMany).not.toHaveBeenCalled();
        expect(runMutation).not.toHaveBeenCalled();
    });

    it("sends no text to the gateway when the title changed after the plan read the thread", async () => {
        const reads = [readyThread(), readyThread({ title: { text: "Edited title", vectorId: null } })];
        const runQuery = vi.fn(async () => reads.shift() ?? null);
        const runMutation = vi.fn(async () => []);

        await runThreadSearchSync({ runMutation, runQuery } as never, { changed: ["title"], threadId: THREAD });

        expect(mocks.embedMany).not.toHaveBeenCalled();
    });
});

describe(searchThreadsByMeaningFor, () => {
    it("starts the shard's archived-flag backfill, at most once per interval", async () => {
        mocks.searchVectors.mockResolvedValue([]);
        const ctx = makeCtx({});

        await searchThreadsByMeaningFor(ctx, { query: "the invoice bug", space: { organizationId: null }, userId: "user-returning" });
        await searchThreadsByMeaningFor(ctx, { query: "the invoice bug", space: { organizationId: null }, userId: "user-returning" });

        // Outside any shard the sweep is sent to the user's (`thread-vector-archived.test.ts` runs it there).
        expect(
            mocks.callOnShard.mock.calls.filter(([reference]) => reference === internal.agent.thread_vector_archived.sweepThreadVectorArchived),
        ).toStrictEqual([[internal.agent.thread_vector_archived.sweepThreadVectorArchived, {}, { shardKey: "user-returning" }]]);
    });

    it("embeds and searches while the backfill start is still on its way", async () => {
        let finishBackfill: () => void = () => {};

        mocks.callOnShard.mockImplementationOnce(
            async () =>
                await new Promise<null>((resolve) => {
                    finishBackfill = () => resolve(null);
                }),
        );
        mocks.searchVectors.mockResolvedValue([]);

        let settled = false;
        const search = searchThreadsByMeaningFor(makeCtx({}), { query: "the invoice bug", space: { organizationId: null }, userId: "user-slow-backfill" }).then(
            (result) => {
                settled = true;

                return result;
            },
        );

        await vi.waitFor(() => expect(mocks.searchVectors).toHaveBeenCalledTimes(2));
        expect(mocks.embedMany).toHaveBeenCalledOnce();
        expect(settled).toBe(false);

        finishBackfill();
        expect(await search).toStrictEqual([]);
    });

    it("finds 'PDF totals off by one' for 'the invoice bug' through its title vector", async () => {
        mocks.searchVectors.mockImplementation(async (_ctx, _vector, args) => (args.table === "threadTitle" ? [{ _id: "vec-title", _score: 0.82 }] : []));
        const ctx = makeCtx({
            threadIdsForVectors: [{ threadId: "thread-pdf", vectorId: "vec-title" }],
            visibleThreads: [{ archived: false, threadId: "thread-pdf", title: "PDF totals off by one" }],
        });

        const results = await searchThreadsByMeaningFor(ctx as never, { query: "the invoice bug", space: { organizationId: null }, userId: "user-1" });

        expect(results).toEqual([{ archived: false, score: 0.82, threadId: "thread-pdf", title: "PDF totals off by one" }]);
        expect(mocks.searchVectors).toHaveBeenCalledWith(
            expect.anything(),
            expect.any(Array),
            expect.objectContaining({ searchAllMessagesForUserId: "user-1" }),
        );
    });

    it("drops a match whose thread the owner may no longer see (locked, deleted, or someone else's)", async () => {
        mocks.searchVectors.mockImplementation(async (_ctx, _vector, args) => (args.table === "threadTitle" ? [{ _id: "vec-title", _score: 0.9 }] : []));
        const ctx = makeCtx({
            threadIdsForVectors: [{ threadId: "thread-locked", vectorId: "vec-title" }],
            visibleThreads: [],
        });

        expect(await searchThreadsByMeaningFor(ctx as never, { query: "the invoice bug", space: { organizationId: null }, userId: "user-1" })).toEqual([]);
    });

    it("finds the visible match past stale hits that would fill the first result slots", async () => {
        const stale = Array.from({ length: 12 }, (_, index) => {
            return { _id: `vec-stale-${String(index)}`, _score: 0.95 - index * 0.001 };
        });

        mocks.searchVectors.mockImplementation(async (_ctx, _vector, args) =>
            args.table === "threadTitle" ? [...stale, { _id: "vec-pdf", _score: 0.6 }] : [],
        );
        const ctx = makeCtx({
            threadIdsForVectors: [
                ...stale.map((hit, index) => {
                    return { threadId: `thread-locked-${String(index)}`, vectorId: hit._id };
                }),
                { threadId: "thread-pdf", vectorId: "vec-pdf" },
            ],
            visibleThreads: [{ archived: false, threadId: "thread-pdf", title: "PDF totals off by one" }],
        });

        expect(await searchThreadsByMeaningFor(ctx as never, { query: "the invoice bug", space: { organizationId: null }, userId: "user-1" })).toEqual([
            { archived: false, score: 0.6, threadId: "thread-pdf", title: "PDF totals off by one" },
        ]);
    });

    it("lists the person's own chats before the ones their sub-agents ran in, however close those are", async () => {
        const children = Array.from({ length: 12 }, (_, index) => {
            return { archived: false, isChildRun: true, threadId: `child-${String(index)}`, title: `Sub-agent: invoice ${String(index)}` };
        });

        mocks.searchVectors.mockImplementation(async (_ctx, _vector, args) =>
            args.table === "threadTitle"
                ? [
                      ...children.map((row) => {
                          return { _id: `vec-${row.threadId}`, _score: 0.9 };
                      }),
                      { _id: "vec-own", _score: 0.6 },
                  ]
                : [],
        );
        const ctx = makeCtx({
            threadIdsForVectors: [
                ...children.map((row) => {
                    return { threadId: row.threadId, vectorId: `vec-${row.threadId}` };
                }),
                { threadId: "own", vectorId: "vec-own" },
            ],
            visibleThreads: [...children, { archived: false, isChildRun: false, threadId: "own", title: "PDF totals off by one" }],
        });
        const found = await searchThreadsByMeaningFor(ctx as never, { query: "the invoice bug", space: { organizationId: null }, userId: "user-1" });

        expect(found[0]).toEqual({ archived: false, score: 0.6, threadId: "own", title: "PDF totals off by one" });
        expect(found).toHaveLength(10);
    });

    it("with archivedOnly, fills the results with archived matches ranked below more active ones than the limit", async () => {
        const active = Array.from({ length: 12 }, (_, index) => {
            return { archived: false, threadId: `thread-active-${String(index)}`, title: `Active ${String(index)}` };
        });
        const hits = [
            ...active.map((_row, index) => {
                return { _id: `vec-active-${String(index)}`, _score: 0.95 - index * 0.001 };
            }),
            { _id: "vec-archived", _score: 0.6 },
        ];

        mocks.searchVectors.mockImplementation(async (_ctx, _vector, args) => (args.table === "threadTitle" ? hits : []));
        const ctx = makeCtx({
            threadIdsForVectors: [
                ...active.map((row, index) => {
                    return { threadId: row.threadId, vectorId: `vec-active-${String(index)}` };
                }),
                { threadId: "thread-old", vectorId: "vec-archived" },
            ],
            visibleThreads: [...active, { archived: true, threadId: "thread-old", title: "Old invoice run" }],
        });

        expect(
            await searchThreadsByMeaningFor(ctx as never, { query: "the invoice bug", space: { organizationId: null }, userId: "user-1" }),
        ).not.toContainEqual(expect.objectContaining({ threadId: "thread-old" }));
        expect(
            await searchThreadsByMeaningFor(ctx as never, { archivedOnly: true, query: "the invoice bug", space: { organizationId: null }, userId: "user-1" }),
        ).toEqual([{ archived: true, score: 0.6, threadId: "thread-old", title: "Old invoice run" }]);
    });

    it("rejects when the query embedding fails, so the palette can say so", async () => {
        mocks.embedMany.mockRejectedValueOnce(new Error("gateway unavailable"));

        await expect(
            searchThreadsByMeaningFor(makeCtx({}) as never, { query: "the invoice bug", space: { organizationId: null }, userId: "user-1" }),
        ).rejects.toThrow("gateway unavailable");
        expect(mocks.searchVectors).not.toHaveBeenCalled();
    });

    it("throws FORBIDDEN with its own code when the model rules refuse the embedding model, not an empty list", async () => {
        mocks.embeddingModelAllowed.mockReturnValue(false);

        await expect(
            searchThreadsByMeaningFor(makeCtx({}) as never, { query: "the invoice bug", space: { organizationId: null }, userId: "user-1" }),
        ).rejects.toMatchObject({
            code: "FORBIDDEN",
            data: { code: MEANING_SEARCH_REFUSED },
        });
        expect(mocks.embedMany).not.toHaveBeenCalled();
        expect(mocks.searchVectors).not.toHaveBeenCalled();
    });

    describe("under the session's organization", () => {
        const search = async (space: { organizationId: string | null; organizationUnknown?: true }) =>
            await searchThreadsByMeaningFor(makeCtx({}) as never, { query: "the invoice bug", space, userId: "user-1" });
        const refused = { code: "FORBIDDEN", data: { code: MEANING_SEARCH_REFUSED } };

        it("reads no policy for a personal session", async () => {
            await search({ organizationId: null });

            expect(mocks.organizationList).not.toHaveBeenCalled();
            expect(mocks.embedMany).toHaveBeenCalledOnce();
        });

        it("is refused, with nothing embedded, when the organization lists no cloudflare provider or not bge-m3", async () => {
            mocks.organizationList.mockResolvedValue({ kind: "list", providers: ["openai"] });
            await expect(search({ organizationId: "org-a" })).rejects.toMatchObject(refused);

            mocks.organizationList.mockResolvedValue({ allowed: ["bge-reranker-base"], kind: "list" });
            await expect(search({ organizationId: "org-a" })).rejects.toMatchObject(refused);

            expect(mocks.embedMany).not.toHaveBeenCalled();
            expect(mocks.searchVectors).not.toHaveBeenCalled();
        });

        it("runs when the organization lists bge-m3 and cloudflare", async () => {
            mocks.searchVectors.mockResolvedValue([]);
            mocks.organizationList.mockResolvedValue({ allowed: ["bge-m3"], kind: "list", providers: ["cloudflare"] });

            await search({ organizationId: "org-a" });

            expect(mocks.embedMany).toHaveBeenCalledOnce();
        });

        it("is refused when the session could not be placed", async () => {
            await expect(search({ organizationId: null, organizationUnknown: true })).rejects.toMatchObject(refused);

            expect(mocks.organizationList).not.toHaveBeenCalled();
            expect(mocks.embedMany).not.toHaveBeenCalled();
        });

        it("fails as a failed search, not as a refusal, when the policy cannot be read", async () => {
            mocks.organizationList.mockRejectedValue(new Error("policy read failed"));

            await expect(search({ organizationId: "org-a" })).rejects.toThrow("could not be read");
            await expect(search({ organizationId: "org-a" })).rejects.not.toMatchObject(refused);
            expect(mocks.embedMany).not.toHaveBeenCalled();
        });
    });

    it("reads the person's model rules once per search", async () => {
        await searchThreadsByMeaningFor(makeCtx({}) as never, { query: "the invoice bug", space: { organizationId: null }, userId: "user-1" });

        expect(mocks.loadModelFilterRules).toHaveBeenCalledTimes(1);
        expect(mocks.embedMany).toHaveBeenCalledTimes(1);
    });

    it("answers nothing for a query too short to embed", async () => {
        const ctx = makeCtx({});

        expect(
            await searchThreadsByMeaningFor(ctx as never, { query: "a".repeat(MEANING_MIN_CHARS - 1), space: { organizationId: null }, userId: "user-1" }),
        ).toEqual([]);
        expect(mocks.embedMany).not.toHaveBeenCalled();
    });

    it("answers nothing below the minimum score", async () => {
        mocks.searchVectors.mockImplementation(async (_ctx, _vector, args) => (args.table === "threadTitle" ? [{ _id: "vec-title", _score: 0.1 }] : []));
        const ctx = makeCtx({ threadIdsForVectors: [{ threadId: "thread-pdf", vectorId: "vec-title" }] });

        expect(await searchThreadsByMeaningFor(ctx as never, { query: "the invoice bug", space: { organizationId: null }, userId: "user-1" })).toEqual([]);
    });
});

describe("visibleThreadsForSearch, with the messages triggers keeping the turn count", () => {
    const OWNER = "owner-visible";

    /** A thread with four user turns, written by the real message writer so the triggers count them. */
    const threadWithFourTurns = async () => {
        const harness = lunoraTest(schema as never);
        const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);
        const threadId = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "PDF totals off by one", userId: OWNER }));
        const messageIds: string[] = [];

        for (const text of ["one", "two", "three", "four"]) {
            const { messages } = await run(
                async (ctx) =>
                    await addMessagesHandler(ctx, {
                        messages: [{ message: { content: [{ text, type: "text" }], role: "user" }, status: "success" } as never],
                        threadId,
                        userId: OWNER,
                    }),
            );

            messageIds.push(String(messages[0]?._id));
        }

        const visible = async () => await run(async (ctx) => await ctx.runQuery(visibleThreadsForSearch, { threadIds: [threadId], userId: OWNER }));
        const turns = async () =>
            await run(async (ctx) => {
                const thread = await ctx.db.get("threads", threadId);

                return thread?.userTurnCount;
            });

        return { messageIds, run, turns, visible };
    };

    it("drops a thread a delete took back below the gate, while its vector cleanup is still queued", async () => {
        const { messageIds, run, turns, visible } = await threadWithFourTurns();

        expect(await visible()).toHaveLength(1);

        await run(async (ctx) => await ctx.db.delete("messages", messageIds[3]));

        expect(await turns()).toBe(3);
        expect(await visible()).toStrictEqual([]);
    });

    it("counts a user turn overwritten as the assistant's out of the gate", async () => {
        const { messageIds, run, turns } = await threadWithFourTurns();

        // A pending row overwritten as the assistant's (an abandoned reply, `updateMessage`) is no longer a user turn.
        await run(
            async (ctx) =>
                await ctx.runMutation(updateMessage, {
                    messageId: messageIds[3],
                    patch: { message: { content: [{ text: "stopped", type: "text" }], role: "assistant" } },
                }),
        );

        expect(await turns()).toBe(3);
    });
});

describe("the batched reads behind meaning search", () => {
    const OWNER = "owner-batched";
    const OTHER = "other-owner";
    const VECTOR = Array.from({ length: 1024 }, (_unused, index) => (index === 0 ? 1 : 0));
    const ROWS = 30;

    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await (harness.run(body as never) as Promise<T>);

    interface ThreadSeed {
        deleted?: boolean;
        deletingAt?: number;
        isTemporary?: boolean;
        lockedAt?: number;
        status: string;
        tags?: string[];
        title?: string;
        userId: string;
        userTurnCount?: number;
    }

    interface Spec {
        archived: boolean;
        id: string;
        isChildRun: boolean;
        keep: boolean;
        title: string | null;
    }

    it("maps more than 25 vectors to their threads in input order, with nulls for missing and unlinked rows and duplicates kept", async () => {
        const { ids, owners, unlinked } = await run(async (ctx) => {
            const created: string[] = [];

            for (let index = 0; index < ROWS; index += 1) {
                created.push(
                    await ctx.db.insert("embeddings_1024", {
                        model: "bge-m3",
                        table: "threadTitle",
                        threadId: `thread-${String(index)}`,
                        userId: OWNER,
                        vector: VECTOR,
                    }),
                );
            }

            const unlinkedId = await ctx.db.insert("embeddings_1024", { model: "bge-m3", table: "threadTitle", userId: OWNER, vector: VECTOR });
            const dupSeven = created[7] ?? "";
            const dupTwo = created[2] ?? "";
            const resolved = await ctx.runQuery(threadIdsForVectors, { vectorIds: [...created, "missing-vector", dupSeven, dupTwo, unlinkedId] });

            return { ids: created, owners: resolved, unlinked: unlinkedId };
        });

        expect(owners).toStrictEqual([
            ...ids.map((vectorId, index) => {
                return { threadId: `thread-${String(index)}`, vectorId };
            }),
            { threadId: null, vectorId: "missing-vector" },
            { threadId: "thread-7", vectorId: ids[7] },
            { threadId: "thread-2", vectorId: ids[2] },
            { threadId: null, vectorId: unlinked },
        ]);
    });

    it("keeps only eligible owner threads past 25 rows, in input order and with duplicates kept", async () => {
        const variants = [
            { archived: false, child: false, keep: true, label: "Active", row: { status: "active", title: "Active", userId: OWNER, userTurnCount: 4 } },
            {
                archived: true,
                child: false,
                keep: true,
                label: "Archived",
                row: { status: "archived", title: "Archived", userId: OWNER, userTurnCount: 4 },
            },
            {
                archived: false,
                child: true,
                keep: true,
                label: "Sub-agent",
                row: { status: "active", tags: ["sub-agent"], title: "Sub-agent", userId: OWNER, userTurnCount: 4 },
            },
            {
                archived: false,
                child: true,
                keep: true,
                label: "Worker",
                row: { status: "active", tags: ["worker"], title: "Worker", userId: OWNER, userTurnCount: 4 },
            },
            {
                archived: false,
                child: false,
                keep: false,
                label: "Locked",
                row: { lockedAt: 1, status: "active", title: "Locked", userId: OWNER, userTurnCount: 4 },
            },
            {
                archived: false,
                child: false,
                keep: false,
                label: "Deleted",
                row: { deleted: true, status: "active", title: "Deleted", userId: OWNER, userTurnCount: 4 },
            },
            {
                archived: false,
                child: false,
                keep: false,
                label: "Deleting",
                row: { deletingAt: 1, status: "active", title: "Deleting", userId: OWNER, userTurnCount: 4 },
            },
            {
                archived: false,
                child: false,
                keep: false,
                label: "Temporary",
                row: { isTemporary: true, status: "active", title: "Temporary", userId: OWNER, userTurnCount: 4 },
            },
            {
                archived: false,
                child: false,
                keep: false,
                label: "Foreign",
                row: { status: "active", title: "Foreign", userId: OTHER, userTurnCount: 4 },
            },
            {
                archived: false,
                child: false,
                keep: false,
                label: "Below",
                row: { status: "active", title: "Below", userId: OWNER, userTurnCount: 3 },
            },
            {
                archived: false,
                child: false,
                keep: false,
                label: "NoTurns",
                row: { status: "active", title: "No turns", userId: OWNER },
            },
            {
                archived: false,
                child: false,
                keep: true,
                label: "Untitled",
                row: { status: "active", userId: OWNER, userTurnCount: 4 },
            },
        ] satisfies { archived: boolean; child: boolean; keep: boolean; label: string; row: ThreadSeed }[];

        const specs = await run(async (ctx) => {
            const created: Spec[] = [];

            for (let index = 0; index < ROWS; index += 1) {
                const variant = variants[index % variants.length];

                if (variant === undefined) {
                    continue;
                }

                const id = (await ctx.db.insert("threads", variant.row)) as string;

                created.push({
                    archived: variant.archived,
                    id,
                    isChildRun: variant.child,
                    keep: variant.keep,
                    title: variant.row.title ?? null,
                });
            }

            return created;
        });

        const eligible = specs.find((spec) => spec.keep);
        const staled = specs.find((spec) => !spec.keep);

        expect(eligible).toBeDefined();
        expect(staled).toBeDefined();

        if (!eligible || !staled) {
            return;
        }

        const input = [
            ...specs
                .map((spec) => spec.id)
                .toReversed()
                .filter((_id, index) => index % 2 === 0),
            ...specs.map((spec) => spec.id).filter((_id, index) => index % 2 === 1),
            eligible.id,
            staled.id,
            "missing-thread",
        ];

        expect(input).toHaveLength(ROWS + 3);

        const rows: { archived: boolean; isChildRun: boolean; threadId: string; title: string | null }[] = await run(
            async (ctx) => await ctx.runQuery(visibleThreadsForSearch, { threadIds: input, userId: OWNER }),
        );
        const byId = new Map(specs.map((spec) => [spec.id, spec] as const));
        const expected = input.flatMap((threadId) => {
            const spec = byId.get(threadId);

            return spec?.keep ? [{ archived: spec.archived, isChildRun: spec.isChildRun, threadId, title: spec.title }] : [];
        });

        expect(rows).toStrictEqual(expected);
        // Both a child-run and an archived row are in the result, and every ineligible variant was dropped.
        expect(rows.some((row) => row.isChildRun)).toBe(true);
        expect(rows.some((row) => row.archived)).toBe(true);
        expect(rows.some((row) => row.title === null)).toBe(true);
    });

    it("reads 30 vectors and 30 threads in two statements, and no empty input in any", async () => {
        const { threadIds, vectorIds } = await run(async (ctx) => {
            const seededThreadIds: string[] = [];
            const seededVectorIds: string[] = [];

            for (let index = 0; index < ROWS; index += 1) {
                const threadId = await ctx.db.insert("threads", { status: "active", title: `Row ${String(index)}`, userId: OWNER, userTurnCount: 4 });

                seededThreadIds.push(threadId);
                seededVectorIds.push(
                    await ctx.db.insert("embeddings_1024", {
                        model: "bge-m3",
                        table: "threadTitle",
                        threadId,
                        userId: OWNER,
                        vector: VECTOR,
                    }),
                );
            }

            return { threadIds: seededThreadIds, vectorIds: seededVectorIds };
        });

        const { cost, result } = await measureDb(async () => {
            const owners = await run(async (ctx) => await ctx.runQuery(threadIdsForVectors, { vectorIds }));
            const threads = await run(async (ctx) => await ctx.runQuery(visibleThreadsForSearch, { threadIds, userId: OWNER }));

            return { owners, threads };
        });

        expect(cost.statements, JSON.stringify(cost.byTable)).toBe(2);
        expect(cost.byTable).toMatchObject({ embeddings_1024: 1, threads: 1 });
        expect(result.owners).toHaveLength(ROWS);
        expect(result.owners.every((owner: { threadId: string | null }) => owner.threadId !== null)).toBe(true);
        expect(result.threads).toHaveLength(ROWS);

        const { cost: emptyCost } = await measureDb(async () => {
            await run(async (ctx) => await ctx.runQuery(threadIdsForVectors, { vectorIds: [] }));
            await run(async (ctx) => await ctx.runQuery(visibleThreadsForSearch, { threadIds: [], userId: OWNER }));
        });

        expect(emptyCost.statements, JSON.stringify(emptyCost.byTable)).toBe(0);
    });
});
