/**
 * The row write rules of a file a document job reads (the table above `updateFileStatus` in `functions.ts`), for the writers that are not
 * the job's own: the parser's, the reaper, removal, collection delete, a move and erasure. One test per cell.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { signedIn } from "../../test/signed-in";
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import schema from "../schema";
import { deleteCollection, setFileCollection } from "./collections";
import { DELETING_STATUS } from "./file-removal";
import { claimFileIngest, clearFileChunks, removeFile, saveChunks, updateFileStatus } from "./functions";
import { eraseKnowledgeForUser } from "./gdpr";
import { drainDeletingFiles, STUCK_INGEST_MS, sweepKnowledgeFiles } from "./housekeeping";
import { type KnowledgeJobState, knowledgeJobState } from "./job-state";

type Harness = ReturnType<typeof lunoraTest>;

const JOB = "job-1";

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
    harness = lunoraTest(schema as never);
    USER = (await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "owner", updatedAt: 0 }),
    )) as string;
});

afterEach(() => {
    harness.close();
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
    it.each(EVERY_STATE)("removes a %s row and stops its job", async (state) => {
        const fileId = await jobRow(state);

        await harness.run(async (ctx: any) => await eraseKnowledgeForUser(ctx, USER));

        await expect(rowOf(fileId)).resolves.toBeNull();
        expect(scheduled()).toContainEqual(stopJob());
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
