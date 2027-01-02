/**
 * The row write rules of a file a document job reads (the table above `updateFileStatus` in `functions.ts`): the parser's writers, the
 * reaper, removal, collection delete, a move, erasure, the owner's Stop and Try again and every writer of the job's own. One test per cell.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { signedIn } from "../../test/signed-in";
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { RATE_LIMIT_CONFIGS } from "../lib/rate-limiter";
import schema from "../schema";
import { deleteCollection, listFilesInCollection, setFileCollection } from "./collections";
import {
    applyKnowledgeMessage,
    claimKnowledgeJobStart,
    claimKnowledgeStep,
    clearKnowledgeFile,
    commitKnowledgeBatch,
    completeKnowledgeIndex,
    failKnowledgeJob,
    knowledgeJobLiveness,
    NOT_A_JOB_FILE_MESSAGE,
    NOT_BEING_READ_MESSAGE,
    NOT_FAILED_MESSAGE,
    purgeFailedKnowledgeJob,
    retryKnowledgeFile,
    startKnowledgeIndexing,
    STOPPED_MESSAGE,
    stopKnowledgeFile,
} from "./extraction-jobs";
import { DELETING_STATUS } from "./file-removal";
import { claimFileIngest, clearFileChunks, removeFile, saveChunks, updateFileStatus } from "./functions";
import { eraseKnowledgeForUser } from "./gdpr";
import { drainDeletingFiles, STUCK_INGEST_MS, sweepKnowledgeFiles } from "./housekeeping";
import { INGEST_PARSER_VERSION } from "./ingest";
import { type KnowledgeJobState, knowledgeJobState } from "./job-state";

type Harness = ReturnType<typeof lunoraTest>;

const JOB = "job-1";
const RATE_LIMITED = /limit/iu;

type RowState = Exclude<KnowledgeJobState, "gone" | "none" | "other">;

const STATES: Record<RowState, Record<string, unknown>> = {
    born: { status: "pending" },
    clearing: { ingestProgress: { chunksDone: 0, pagesDone: 0, pagesTotal: 0, phase: "clearing" }, status: "processing" },
    deleting: { status: DELETING_STATUS },
    failed: { status: "failed" },
    indexed: { status: "indexed" },
    indexing: { ingestProgress: { chunksDone: 1, pagesDone: 2, pagesTotal: 2, phase: "indexing" }, status: "processing" },
    reading: { ingestProgress: { chunksDone: 0, pagesDone: 1, pagesTotal: 2, phase: "reading" }, status: "processing" },
};

const EVERY_STATE = Object.keys(STATES) as RowState[];

let harness: Harness;
let USER: string;

beforeEach(async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date"] });
    harness = lunoraTest(schema as never);
    USER = (await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "owner", updatedAt: 0 }),
    )) as string;
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

const jobRow = async (state: RowState, extra: Record<string, unknown> = {}): Promise<string> =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("knowledgeFiles", {
                createdAt: Date.now(),
                ingestFileRef: `knowledge:${USER}:row`,
                ingestJobId: JOB,
                mimeType: "application/pdf",
                name: "big.pdf",
                size: 10,
                storageKey: `knowledge/${USER}/upload`,
                updatedAt: Date.now(),
                userId: USER,
                ...STATES[state],
                ...extra,
            }),
    )) as string;

const rowOf = async (fileId: string): Promise<Record<string, any> | null> => await harness.run(async (ctx: any) => await ctx.db.get("knowledgeFiles", fileId));

const addChunks = async (fileId: string, count: number): Promise<void> => {
    await harness.run(async (ctx: any) => {
        for (let index = 0; index < count; index += 1) {
            await ctx.db.insert("knowledgeChunks", { chunkIndex: index, content: `c${String(index)}`, fileId, userId: USER });
        }
    });
};

const chunkCount = async (): Promise<number> =>
    await harness.run(async (ctx: any) => {
        const chunks = await ctx.db.query("knowledgeChunks").collect();

        return chunks.length;
    });

const scheduled = () =>
    harness.scheduler.list().map((job) => {
        return { args: job.args, path: job.functionPath };
    });

const refOf = (reference: unknown): string => (reference as { __lunoraRef: string }).__lunoraRef;

const stopJob = () => {
    return { args: { fileRef: `knowledge:${USER}:row`, jobId: JOB, purge: "file" }, path: refOf(internal.knowledge.extraction_jobs.stopKnowledgeJob) };
};

const drainJob = () => {
    return { args: {}, path: refOf(internal.knowledge.housekeeping.drainDeletingFiles) };
};

describe(knowledgeJobState, () => {
    it.each(EVERY_STATE)("reads a %s row as that, for its own job only", async (state) => {
        const row = await rowOf(await jobRow(state));

        expect(knowledgeJobState(row as never, JOB)).toBe(state);
        expect(knowledgeJobState(row as never, "job-2")).toBe("other");
    });

    it("reads a row with no job as none, and a missing one as gone", () => {
        expect(knowledgeJobState({ status: "processing" }, JOB)).toBe("none");
        expect(knowledgeJobState(null, JOB)).toBe("gone");
    });

    it.each([DELETING_STATUS, "failed", "indexed"])("looks at a %s status before the job's phase", (status) => {
        const row = { ingestJobId: JOB, ingestProgress: STATES.indexing.ingestProgress as never, status };

        expect(knowledgeJobState(row, JOB)).toBe(status);
    });
});

describe("the parser's writers, on a job's file", () => {
    it.each(EVERY_STATE)("claimFileIngest is refused on a %s row", async (state) => {
        const fileId = await jobRow(state, { updatedAt: Date.now() - STUCK_INGEST_MS - 1000 });
        const before = await rowOf(fileId);

        await expect(harness.run(async (ctx: any) => await ctx.runMutation(claimFileIngest, { fileId }))).resolves.toBe(false);
        expect(await rowOf(fileId)).toStrictEqual(before);
    });

    it.each(EVERY_STATE)("updateFileStatus is refused on a %s row", async (state) => {
        const fileId = await jobRow(state);
        const before = await rowOf(fileId);

        await expect(harness.run(async (ctx: any) => await ctx.runMutation(updateFileStatus, { chunkCount: 9, fileId, status: "indexed" }))).resolves.toBe(
            false,
        );
        expect(await rowOf(fileId)).toStrictEqual(before);
    });

    it.each(EVERY_STATE)("clearFileChunks deletes nothing of a %s row", async (state) => {
        const fileId = await jobRow(state, { chunkCount: 2 });

        await addChunks(fileId, 2);

        const before = await rowOf(fileId);

        await expect(harness.run(async (ctx: any) => await ctx.runMutation(clearFileChunks, { fileId }))).resolves.toStrictEqual({ done: true });
        expect(await rowOf(fileId)).toStrictEqual(before);
        expect(await chunkCount()).toBe(2);
    });

    it.each(EVERY_STATE)("saveChunks is refused on a %s row", async (state) => {
        const fileId = await jobRow(state);

        await expect(
            harness.run(async (ctx: any) => await ctx.runMutation(saveChunks, { chunks: [{ chunkIndex: 0, content: "x" }], fileId, userId: USER })),
        ).resolves.toBe(false);
        expect(await chunkCount()).toBe(0);
    });
});

describe("the reaper, on a job's file", () => {
    const sweep = async (state: RowState): Promise<string> => {
        const fileId = await jobRow(state, { updatedAt: Date.now() - STUCK_INGEST_MS - 1000 });

        await harness.run(async (ctx: any) => await ctx.runMutation(sweepKnowledgeFiles, {}));

        const row = await rowOf(fileId);

        return row!.status as string;
    };

    it.each(["born", "clearing", "reading", "indexing"] as const)("fails a quiet %s row", async (state) => {
        await expect(sweep(state)).resolves.toBe("failed");
    });

    it.each(["indexed", "failed", "deleting"] as const)("leaves a %s row", async (state) => {
        await expect(sweep(state)).resolves.toBe(STATES[state].status);
    });
});

describe("removing a job's file", () => {
    it.each(EVERY_STATE)("marks a %s row, stops its job and drains it, deleting nothing in the request", async (state) => {
        const fileId = await jobRow(state);

        await addChunks(fileId, 2);
        await signedIn(harness, USER).mutation(removeFile as never, { fileId } as never);

        await expect(rowOf(fileId)).resolves.toMatchObject({ status: DELETING_STATUS });
        expect(await chunkCount()).toBe(2);
        expect(scheduled()).toStrictEqual([stopJob(), drainJob()]);
    });

    it("is refused for a file that is gone", async () => {
        const fileId = await jobRow("indexed");

        await harness.run(async (ctx: any) => await ctx.db.delete("knowledgeFiles", fileId));

        await expect(signedIn(harness, USER).mutation(removeFile as never, { fileId } as never)).rejects.toThrow("Knowledge file not found");
    });

    it("drains its passages 500 a step, and stops the job again at the end", async () => {
        const fileId = await jobRow("indexing");

        await addChunks(fileId, 1200);
        await signedIn(harness, USER).mutation(removeFile as never, { fileId } as never);

        const steps: number[] = [];

        while ((await rowOf(fileId)) !== null) {
            const before = await chunkCount();

            await harness.run(async (ctx: any) => await ctx.runMutation(drainDeletingFiles, {}));
            steps.push(before - (await chunkCount()));
        }

        expect(steps).toStrictEqual([500, 500, 200]);
        expect(scheduled().filter((job) => job.path === stopJob().path)).toStrictEqual([stopJob(), stopJob()]);
    });
});

describe("a collection delete and a move, on a job's file", () => {
    const collection = async (): Promise<Id<"knowledgeCollections">> =>
        (await harness.run(
            async (ctx: any) => await ctx.db.insert("knowledgeCollections", { createdAt: 1, name: "Notes", updatedAt: 1, userId: USER }),
        )) as Id<"knowledgeCollections">;

    it.each(EVERY_STATE)("marks a %s row, and stops its job when the drain reaches it", async (state) => {
        const collectionId = await collection();
        const fileId = await jobRow(state, { collectionId });

        await signedIn(harness, USER).mutation(deleteCollection as never, { collectionId, deleteFiles: true } as never);

        await expect(rowOf(fileId)).resolves.toMatchObject({ status: DELETING_STATUS });
        expect(scheduled()).toStrictEqual([drainJob()]);

        await harness.run(async (ctx: any) => await ctx.runMutation(drainDeletingFiles, {}));

        await expect(rowOf(fileId)).resolves.toBeNull();
        expect(scheduled()).toContainEqual(stopJob());
    });

    it.each(EVERY_STATE)("moves a %s row without touching its job", async (state) => {
        const collectionId = await collection();
        const fileId = await jobRow(state);

        await signedIn(harness, USER).mutation(setFileCollection as never, { collectionId, fileIds: [fileId] } as never);

        await expect(rowOf(fileId)).resolves.toMatchObject({ collectionId, ingestJobId: JOB, status: STATES[state].status });
        expect(scheduled()).toStrictEqual([]);
    });
});

describe("erasing an account with a job's file", () => {
    it.each(EVERY_STATE)("removes a %s row and stops its job once", async (state) => {
        const fileId = await jobRow(state);

        await harness.run(async (ctx: any) => await eraseKnowledgeForUser(ctx, USER));

        await expect(rowOf(fileId)).resolves.toBeNull();
        expect(scheduled().filter((job) => job.path === stopJob().path)).toStrictEqual([stopJob()]);
    });

    it("marks a file with more passages than one pass takes, so nothing is added behind the walk, and stops its job at once", async () => {
        const fileId = await jobRow("indexing");

        // One pass takes 100 of the file's passages, and its sweep of loose passages another 100.
        await addChunks(fileId, 250);

        const first = await harness.run(async (ctx: any) => await eraseKnowledgeForUser(ctx, USER));

        expect(first).toStrictEqual({ hasMore: true });
        await expect(rowOf(fileId)).resolves.toMatchObject({ status: DELETING_STATUS });
        expect(await chunkCount()).toBe(50);
        expect(scheduled()).toStrictEqual([stopJob()]);

        await harness.run(async (ctx: any) => await eraseKnowledgeForUser(ctx, USER));

        await expect(rowOf(fileId)).resolves.toBeNull();
        expect(await chunkCount()).toBe(0);
    });
});

const stop = async (fileId: string, userId = USER): Promise<unknown> =>
    await signedIn(harness, userId).mutation(stopKnowledgeFile as never, { fileId } as never);
const retry = async (fileId: string, userId = USER): Promise<unknown> =>
    await signedIn(harness, userId).mutation(retryKnowledgeFile as never, { fileId } as never);

/** A row the parser reads: no job, whatever its status. */
const plainRow = async (status: string): Promise<string> =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("knowledgeFiles", {
                createdAt: Date.now(),
                error: status === "failed" ? "no" : undefined,
                mimeType: "application/pdf",
                name: "small.pdf",
                size: 10,
                status,
                storageKey: `knowledge/${USER}/upload`,
                updatedAt: 1,
                userId: USER,
            }),
    )) as string;

const stranger = async (): Promise<string> =>
    (await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "other@example.com", emailVerified: true, name: "other", updatedAt: 0 }),
    )) as string;

const stoppedJob = (jobId = JOB) => {
    return { args: { fileRef: `knowledge:${USER}:row`, jobId, purge: "job" }, path: refOf(internal.knowledge.extraction_jobs.stopKnowledgeJob) };
};

describe("stopping a job's file", () => {
    it.each(["reading", "indexing"] as const)("fails a %s row as stopped, keeps its passages and stops its job", async (state) => {
        const fileId = await jobRow(state);

        await addChunks(fileId, 2);

        await expect(stop(fileId)).resolves.toBeNull();
        await expect(rowOf(fileId)).resolves.toMatchObject({
            error: STOPPED_MESSAGE,
            ingestJobId: JOB,
            ingestProgress: { ...(STATES[state].ingestProgress as object), stopped: true },
            status: "failed",
            updatedAt: Date.now(),
        });
        expect(await chunkCount()).toBe(2);
        // `job`, not `file`: a late retry of this stop must not delete what a Try again's job writes.
        expect(scheduled()).toStrictEqual([stoppedJob()]);
    });

    it.each(["born", "clearing", "deleting", "failed", "indexed"] as const)("is refused on a %s row", async (state) => {
        const fileId = await jobRow(state);
        const before = await rowOf(fileId);

        await expect(stop(fileId)).rejects.toThrow(NOT_BEING_READ_MESSAGE);
        expect(await rowOf(fileId)).toStrictEqual(before);
        expect(scheduled()).toStrictEqual([]);
    });

    it.each(["pending", "processing", "indexed", "failed"])("is refused on a %s row with no job", async (status) => {
        const fileId = await plainRow(status);
        const before = await rowOf(fileId);

        await expect(stop(fileId)).rejects.toThrow(NOT_BEING_READ_MESSAGE);
        expect(await rowOf(fileId)).toStrictEqual(before);
        expect(scheduled()).toStrictEqual([]);
    });

    it("is refused for a file that is gone, and for someone else's", async () => {
        const gone = await jobRow("reading");

        await harness.run(async (ctx: any) => await ctx.db.delete("knowledgeFiles", gone));

        await expect(stop(gone)).rejects.toThrow("Knowledge file not found");

        const fileId = await jobRow("reading");
        const before = await rowOf(fileId);

        await expect(stop(fileId, await stranger())).rejects.toThrow("Knowledge file not found");
        expect(await rowOf(fileId)).toStrictEqual(before);
        expect(scheduled()).toStrictEqual([]);
    });
});

describe("trying a job's file again", () => {
    /** A failed row as a long run leaves it: indexed part way, stopped, and hours old. */
    const leftovers = () => {
        return {
            error: STOPPED_MESSAGE,
            ingestCursor: { chunkCount: 7, chunkInSlice: 7, slice: 1, sliceCount: 3, tablesBefore: 1 },
            ingestPinned: { headings: false, pages: false, parserVersion: 0 },
            ingestProgress: { chunksDone: 7, pagesDone: 5, pagesTotal: 9, phase: "indexing", stopped: true, submits: 2 },
            updatedAt: Date.now() - STUCK_INGEST_MS - 1000,
        };
    };

    it("gives a failed row a new job at the clear, stops the old one and schedules the clear and the check", async () => {
        const fileId = await jobRow("failed", leftovers());

        await expect(retry(fileId)).resolves.toBeNull();

        const row = (await rowOf(fileId))!;
        const jobId = row.ingestJobId as string;

        expect(jobId).not.toBe(JOB);
        expect(row).toMatchObject({
            error: "",
            ingestFileRef: `knowledge:${USER}:row`,
            ingestPinned: { headings: true, pages: true, parserVersion: INGEST_PARSER_VERSION },
            status: "processing",
            updatedAt: Date.now(),
        });
        expect(row.ingestProgress).toStrictEqual({ chunksDone: 0, pagesDone: 0, pagesTotal: 0, phase: "clearing" });
        expect(row.ingestCursor ?? null).toBeNull();
        expect(knowledgeJobState(row as never, jobId)).toBe("clearing");
        expect(scheduled()).toStrictEqual([
            stoppedJob(),
            { args: { fileId, jobId }, path: refOf(internal.knowledge.extraction_jobs.checkKnowledgeJob) },
            {
                args: {
                    message: {
                        args: { fileId, jobId },
                        functionPath: refOf(internal.knowledge.extraction_jobs.clearKnowledgeFile),
                        shardKey: USER,
                    },
                },
                path: refOf(internal.lib.job_after_commit.sendCommittedJob),
            },
        ]);

        // The reaper counts from the try, not from the failure.
        await harness.run(async (ctx: any) => await ctx.runMutation(sweepKnowledgeFiles, {}));

        await expect(rowOf(fileId)).resolves.toMatchObject({ status: "processing" });
    });

    it.each(["born", "clearing", "deleting", "indexed", "indexing", "reading"] as const)("is refused on a %s row", async (state) => {
        const fileId = await jobRow(state);
        const before = await rowOf(fileId);

        await expect(retry(fileId)).rejects.toThrow(NOT_FAILED_MESSAGE);
        expect(await rowOf(fileId)).toStrictEqual(before);
        expect(scheduled()).toStrictEqual([]);
    });

    it.each(["pending", "processing", "indexed", "failed"])("is refused on a %s row with no job", async (status) => {
        const fileId = await plainRow(status);
        const before = await rowOf(fileId);

        await expect(retry(fileId)).rejects.toThrow(NOT_A_JOB_FILE_MESSAGE);
        expect(await rowOf(fileId)).toStrictEqual(before);
        expect(scheduled()).toStrictEqual([]);
    });

    it("is refused for a file that is gone, and for someone else's", async () => {
        const gone = await jobRow("failed");

        await harness.run(async (ctx: any) => await ctx.db.delete("knowledgeFiles", gone));

        await expect(retry(gone)).rejects.toThrow("Knowledge file not found");

        const fileId = await jobRow("failed");
        const before = await rowOf(fileId);

        await expect(retry(fileId, await stranger())).rejects.toThrow("Knowledge file not found");
        expect(await rowOf(fileId)).toStrictEqual(before);
        expect(scheduled()).toStrictEqual([]);
    });

    it("is limited as an add is", async () => {
        const fileId = await jobRow("failed");
        const again = async (): Promise<unknown> => {
            await harness.run(async (ctx: any) => await ctx.db.patch("knowledgeFiles", fileId, { status: "failed" }));

            return await retry(fileId);
        };

        // The free tier's budget for the minute.
        for (let call = 0; call < RATE_LIMIT_CONFIGS["knowledge/add:free"].rate; call += 1) {
            await again();
        }

        await expect(again()).rejects.toThrow(RATE_LIMITED);
    });
});

/** Every column of the table: the job row states, a row with no job, one that names another job, and no row. */
const COLUMNS = [...EVERY_STATE, "none", "other", "gone"] as const;

type Column = (typeof COLUMNS)[number];

/** A row in `column`, every one of them with a cursor at `slice`, so that only the state decides what a writer does with it. */
const rowIn = async (column: Column, slice: number): Promise<string> => {
    if (column === "none") {
        return (await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("knowledgeFiles", {
                    createdAt: Date.now(),
                    mimeType: "application/pdf",
                    name: "small.pdf",
                    size: 10,
                    status: "processing",
                    storageKey: `knowledge/${USER}/upload`,
                    userId: USER,
                }),
        )) as string;
    }

    const cursor = { ingestCursor: { chunkCount: 1, chunkInSlice: 0, slice, sliceCount: 1, tablesBefore: 0 } };

    if (column === "other") {
        return await jobRow("reading", { ...cursor, ingestJobId: "job-2" });
    }

    if (column === "gone") {
        const fileId = await jobRow("reading", cursor);

        await harness.run(async (ctx: any) => await ctx.db.delete("knowledgeFiles", fileId));

        return fileId;
    }

    return await jobRow(column, cursor);
};

interface Writer {
    /** The columns in which the writer does something. */
    applies: ReadonlyArray<Column>;
    /** What it answers everywhere else. */
    refused: unknown;
    run: (ctx: any, fileId: string) => Promise<unknown>;
    /** The writer answers nothing either way. */
    silent?: boolean;
    /** The cursor's slice: past the only one for the finish. */
    slice?: number;
}

const message = (fileId: string, type: "done" | "failed" | "progress") => {
    return { fileId, fileRef: `knowledge:${USER}:row`, jobId: JOB, pagesDone: 2, pagesTotal: 2, type };
};

const WRITERS: Record<string, Writer> = {
    "batch claim": {
        applies: ["indexing"],
        refused: null,
        run: async (ctx, fileId) => await ctx.runMutation(claimKnowledgeStep, { chunkInSlice: 0, fileId, jobId: JOB, slice: 0 }),
    },
    "batch commit": {
        applies: ["indexing"],
        refused: false,
        run: async (ctx, fileId) =>
            await ctx.runMutation(commitKnowledgeBatch, {
                chunks: [{ content: "x" }],
                fileId,
                from: { chunkInSlice: 0, slice: 0 },
                jobId: JOB,
                next: { chunkInSlice: 0, slice: 1, tablesBefore: 0 },
            }),
    },
    check: {
        applies: ["born", "clearing", "failed", "indexing", "reading"],
        refused: null,
        run: async (ctx, fileId) => await ctx.runQuery(knowledgeJobLiveness, { fileId, jobId: JOB }),
    },
    "clear step": {
        applies: ["clearing"],
        refused: null,
        run: async (ctx, fileId) => await ctx.runMutation(clearKnowledgeFile, { fileId, jobId: JOB }),
        silent: true,
    },
    fail: {
        applies: ["indexing", "reading"],
        refused: false,
        run: async (ctx, fileId) => await ctx.runMutation(failKnowledgeJob, { error: "no", fileId, jobId: JOB }),
    },
    "failed output purge": {
        applies: ["failed"],
        refused: false,
        run: async (ctx, fileId) => await ctx.runMutation(purgeFailedKnowledgeJob, { fileId, jobId: JOB }),
    },
    finish: {
        applies: ["indexing"],
        refused: false,
        run: async (ctx, fileId) => await ctx.runMutation(completeKnowledgeIndex, { fileId, jobId: JOB }),
        slice: 1,
    },
    "indexing start": {
        applies: ["reading"],
        refused: false,
        run: async (ctx, fileId) => await ctx.runMutation(startKnowledgeIndexing, { fileId, jobId: JOB, sliceCount: 1 }),
    },
    // It takes no job id: the row's own is the one it starts.
    "job start": {
        applies: ["born", "reading", "other"],
        refused: null,
        run: async (ctx, fileId) => await ctx.runMutation(claimKnowledgeJobStart, { fileId }),
    },
};

describe("the job's writers, state by state", () => {
    it.each(Object.entries(WRITERS).flatMap(([name, writer]) => COLUMNS.map((column) => [name, column, writer] as const)))(
        "%s on a %s row",
        async (_name, column, writer) => {
            const fileId = await rowIn(column, writer.slice ?? 0);
            const before = await rowOf(fileId);
            const result = await harness.run(async (ctx: any) => await writer.run(ctx, fileId));

            if (writer.applies.includes(column)) {
                // A writer that answers nothing shows what it did on the row.
                const did = writer.silent ? await rowOf(fileId) : result;

                expect(did).not.toStrictEqual(writer.silent ? before : writer.refused);

                return;
            }

            expect(result).toStrictEqual(writer.refused);
            expect(await rowOf(fileId)).toStrictEqual(before);
            expect(await chunkCount()).toBe(0);
            expect(scheduled()).toStrictEqual([]);
        },
    );

    it.each(COLUMNS.flatMap((column) => (["progress", "failed", "done"] as const).map((type) => [type, column] as const)))(
        "a `%s` message on a %s row",
        async (type, column) => {
            const fileId = await rowIn(column, 0);
            const before = await rowOf(fileId);
            const result = (await harness.run(async (ctx: any) => await ctx.runMutation(applyKnowledgeMessage, message(fileId, type)))) as {
                outcome: string;
            };
            const read = { done: "done", failed: "applied", progress: "applied" }[type];

            if (column === "reading") {
                expect(result.outcome).toBe(read);
            } else {
                // The job's own message while its file is indexed is dropped; anywhere else nobody waits for it.
                expect(result.outcome).toBe(column === "indexing" ? "dropped" : "orphan");
            }

            if (column !== "reading" || type === "done") {
                expect(await rowOf(fileId)).toStrictEqual(before);
                expect(scheduled()).toStrictEqual([]);
            }
        },
    );
});

describe("a job's file in a collection's listing", () => {
    it("is listed while it is indexed in batches, with none of the job's fields", async () => {
        const collectionId = (await harness.run(
            async (ctx: any) => await ctx.db.insert("knowledgeCollections", { createdAt: 1, name: "Notes", updatedAt: 1, userId: USER }),
        )) as Id<"knowledgeCollections">;
        const fileId = await jobRow("indexing", { collectionId });
        const files = (await harness.run(async (ctx: any) => await ctx.runQuery(listFilesInCollection, { collectionId, requesterId: USER }))) as Record<
            string,
            unknown
        >[];

        expect(files).toStrictEqual([
            { _id: fileId, createdAt: 1_800_000_000_000, mimeType: "application/pdf", name: "big.pdf", size: 10, status: "processing" },
        ]);
    });
});
