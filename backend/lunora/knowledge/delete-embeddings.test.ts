/**
 * A vector delete that fails is tried again later, a bounded number of times, over real rows and the real delete. Only the failure of the
 * delete is made up.
 */
import { lunoraTest } from "@lunora/testing";
import { LunoraError } from "lunorash/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../_generated/internal";
import { deleteBatch, insertVector } from "../agent/vector";
import schema from "../schema";
import { deleteEmbeddingsBatch, EMBEDDING_DELETE_RETRY_DELAYS_MS } from "./delete-embeddings";

type Harness = ReturnType<typeof lunoraTest>;

const refOf = (reference: unknown): string => (reference as { __lunoraRef: string }).__lunoraRef;

let harness: Harness;
let embeddingIds: string[];
/** How many of the next deletes fail. */
let failures = 0;
/** What a failing delete throws. */
let failure: Error;
/** What scheduling a retry throws, when it does. */
let scheduleFailure: Error | undefined;
/** The wait asked for by each retry. */
let delays: number[];

beforeEach(async () => {
    delays = [];
    failures = 0;
    failure = new Error("the shard is busy");
    scheduleFailure = undefined;
    harness = lunoraTest(schema as never);
    embeddingIds = (await harness.run(
        async (ctx: any) =>
            await Promise.all(
                ["a", "b"].map(
                    async () =>
                        await insertVector(ctx, 1024, {
                            model: "bge-m3",
                            table: "knowledgeChunks",
                            userId: "owner",
                            vector: [...new Float32Array(1024)],
                        }),
                ),
            ),
    )) as string[];
});

afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
});

const actionCtx = (): any => {
    return {
        runMutation: async (reference: unknown, args: Record<string, unknown>) => {
            expect(refOf(reference)).toBe(refOf(internal.agent.vector.deleteBatch));

            if (failures > 0) {
                failures -= 1;

                throw failure;
            }

            return await harness.run(async (ctx: any) => await ctx.runMutation(deleteBatch, args));
        },
        scheduler: {
            runAfter: async (delay: number, reference: unknown, args: Record<string, unknown>) => {
                if (scheduleFailure) {
                    throw scheduleFailure;
                }

                delays.push(delay);

                await harness.run(async (ctx: any) => await ctx.scheduler.runAfter(delay, reference, args));
            },
        },
    };
};

const act = async (args: Record<string, unknown>): Promise<void> => {
    await (deleteEmbeddingsBatch as unknown as { handler: (ctx: unknown, input: unknown) => Promise<void> }).handler(actionCtx(), args);
};

const rows = async (): Promise<unknown[]> => await harness.run(async (ctx: any) => await ctx.db.query("embeddings_1024").collect());

/** Runs the first delete and then each retry it leaves behind, until none is queued. */
const drain = async (): Promise<void> => {
    await act({ embeddingIds });

    // `list()` keeps a job this test ran by hand, so the next one is read by its position.
    for (let ran = 0; ran < harness.scheduler.list().length; ran += 1) {
        await act(harness.scheduler.list()[ran]!.args as Record<string, unknown>);
    }
};

describe("deleteEmbeddingsBatch", () => {
    it("schedules nothing when the delete works", async () => {
        await act({ embeddingIds });

        expect(await rows()).toStrictEqual([]);
        expect(harness.scheduler.list()).toStrictEqual([]);
    });

    it("treats ids that are already gone as deleted", async () => {
        await act({ embeddingIds: embeddingIds.slice(0, 1) });

        await act({ embeddingIds });
        await act({ embeddingIds });

        expect(await rows()).toStrictEqual([]);
        expect(harness.scheduler.list()).toStrictEqual([]);
    });

    it("does not retry a delete that refuses the ids", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        failures = 1;
        failure = new LunoraError("BATCH_LIMIT_EXCEEDED", "too many rows for one mutation");

        await act({ embeddingIds });

        expect(harness.scheduler.list()).toStrictEqual([]);
        expect(error).toHaveBeenCalledExactlyOnceWith("[knowledge/deleteEmbeddings] Giving up, up to 2 embeddings are left:", failure);
    });

    it("logs both errors when the retry cannot be scheduled", async () => {
        failures = 1;
        scheduleFailure = new Error("the scheduler is down");
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await act({ embeddingIds });

        expect(error).toHaveBeenCalledExactlyOnceWith("[knowledge/deleteEmbeddings] Giving up, up to 2 embeddings are left:", {
            cause: scheduleFailure,
            error: failure,
        });
    });

    it("tries the same batch again after a failure, then stops", async () => {
        failures = 1;
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await drain();

        expect(harness.scheduler.list().map((job) => [job.functionPath, job.args])).toStrictEqual([
            [refOf(internal.knowledge.delete_embeddings.deleteEmbeddingsBatch), { attempt: 1, embeddingIds }],
        ]);
        expect(await rows()).toStrictEqual([]);
        expect(error).not.toHaveBeenCalled();
    });

    it("gives up after the last retry and logs once how many are left", async () => {
        failures = Infinity;
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await drain();

        expect(delays).toStrictEqual([...EMBEDDING_DELETE_RETRY_DELAYS_MS]);
        expect(harness.scheduler.list()).toHaveLength(EMBEDDING_DELETE_RETRY_DELAYS_MS.length);
        expect(await rows()).toHaveLength(2);
        expect(error).toHaveBeenCalledExactlyOnceWith("[knowledge/deleteEmbeddings] Giving up, up to 2 embeddings are left:", expect.any(Error));
    });
});
