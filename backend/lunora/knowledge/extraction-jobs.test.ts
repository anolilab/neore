/**
 * A knowledge file read by a document job, from its insert to `indexed`: the start, the Worker's messages, the batches, the finish, the
 * check and the owner's Stop and Try again, run through the real actions over the real mutations, with the Worker, the R2 output, the models
 * and the queue faked.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { signedIn } from "../../test/signed-in";
import { internal } from "../_generated/internal";
import { deleteBatch, insertVector } from "../agent/vector";
import { OrganizationPolicyUnreadableError } from "../chat/lib/embedding-policy";
import { ModelFilterRulesUnavailableError } from "../chat/lib/model-filter-rules";
import { releaseKey } from "../lib/claim-once";
import schema from "../schema";
import { deleteEmbeddingsBatch } from "./delete-embeddings";
import { insertJobDocument, isJobDocument } from "./documents";
import {
    applyKnowledgeMessage,
    CHECK_QUIET_MS,
    checkKnowledgeJob,
    claimKnowledgeJobStart,
    claimKnowledgeStep,
    clearKnowledgeFile,
    commitKnowledgeBatch,
    completeKnowledgeIndex,
    consumeKnowledgeExtractionMessage,
    failKnowledgeJob,
    finishKnowledgeIndex,
    indexKnowledgeBatch,
    knowledgeJobLiveness,
    MAX_CHUNKS_PER_JOB_DOCUMENT,
    PASSAGES_PER_BATCH,
    purgeFailedKnowledgeJob,
    READER_CHANGED_MESSAGE,
    READER_UNAVAILABLE_MESSAGE,
    retryKnowledgeFile,
    scheduleKnowledgeCheck,
    startKnowledgeIndexing,
    startKnowledgeJob,
    STEP_LEASE_MS,
    stopKnowledgeFile,
    stopKnowledgeJob,
    TOO_MANY_PASSAGES_MESSAGE,
} from "./extraction-jobs";
import { getCollectionOrganization, getFile } from "./functions";
import { STUCK_INGEST_MS, sweepKnowledgeFiles } from "./housekeeping";
import { INGEST_PARSER_VERSION } from "./ingest";
import { knowledgeJobState } from "./job-state";

const state = vi.hoisted(() => {
    return {
        /** The texts of every embedding call. */
        embedded: [] as string[][],
        embeddingsAllowed: true,
        /** What `enqueueJob` was asked to send from an action. */
        enqueued: [] as { args: Record<string, unknown>; path: string; shardKey?: string }[],
        failEmbedding: false,
        /** Thrown by the embedding policy read while set. */
        policyError: undefined as Error | undefined,
        /** Thrown by the read of the person's model rules while set. */
        rulesError: undefined as Error | undefined,
        summaryPrompts: [] as string[],
        worker: (_method: string, _path: string): Response | Promise<Response> => new Response(null, { status: 500 }),
        workerCalls: [] as { body?: Record<string, unknown>; method: string; path: string }[],
    };
});

vi.mock("../env", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../env")>()), DOCUMENT_JOBS_SECRET: "s3cret" };
});
vi.mock("../lib/services", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/services")>()),
        gatewayFetch: () => vi.fn(),
        isServiceBound: () => true,
        serviceFetch: () => async (url: string, init?: RequestInit) => {
            const call = {
                ...(typeof init?.body === "string" && { body: JSON.parse(init.body) as Record<string, unknown> }),
                method: init?.method ?? "GET",
                path: new URL(url).pathname,
            };

            state.workerCalls.push(call);

            return await state.worker(call.method, call.path);
        },
    };
});
vi.mock("../lib/job-queue", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/job-queue")>()),
        enqueueJob: async (reference: { __lunoraRef: string }, args: Record<string, unknown>, options?: { shardKey?: string }) => {
            state.enqueued.push({ args, path: reference.__lunoraRef, shardKey: options?.shardKey });
        },
    };
});
vi.mock("../chat/lib/model-filter-rules", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../chat/lib/model-filter-rules")>()),
        loadModelFilterRules: async () => {
            if (state.rulesError) {
                throw state.rulesError;
            }

            return {};
        },
    };
});
vi.mock("../chat/lib/embedding-policy", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../chat/lib/embedding-policy")>()),
        organizationAllowsEmbeddingsOrThrow: async () => {
            if (state.policyError) {
                throw state.policyError;
            }

            return state.embeddingsAllowed;
        },
    };
});
vi.mock("../chat/lib/gateway-embedding-model", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../chat/lib/gateway-embedding-model")>()),
        createGatewayEmbeddingModel: () => {
            return {};
        },
        embeddingModelAllowed: () => true,
    };
});
vi.mock("../agent/client/search", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../agent/client/search")>()),
        embedMany: async (_ctx: unknown, { values }: { values: string[] }) => {
            if (state.failEmbedding) {
                throw new Error("gateway away");
            }

            state.embedded.push(values);

            // Full-precision floats, as a model answers: what a vector row weighs.
            return { embeddings: values.map((_, row) => Array.from({ length: 1024 }, (__, index) => Math.sin(row * 1024 + index + 1) / 3)) };
        },
    };
});
vi.mock("ai", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("ai")>()),
        generateText: async (options: { prompt: string }) => {
            state.summaryPrompts.push(options.prompt);

            return { output: { summary: "A summary." }, usage: {} };
        },
    };
});
vi.mock("../lib/utility-model", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/utility-model")>()),
        getUtilityModel: async () => {
            return {};
        },
    };
});
vi.mock("../chat/lib/sensitive-terms-read", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../chat/lib/sensitive-terms-read")>()),
        withUserSensitiveTerms: async (_ctx: unknown, _userId: string, model: unknown) => model,
    };
});

type Harness = ReturnType<typeof lunoraTest>;

const TABLE_HEADING = /### Table \d+/u;

const refOf = (reference: unknown): string => (reference as { __lunoraRef: string }).__lunoraRef;
const jobs = internal.knowledge.extraction_jobs;

const FUNCTIONS: Record<string, unknown> = {
    [refOf(internal.agent.vector.deleteBatch)]: deleteBatch,
    [refOf(internal.knowledge.functions.getCollectionOrganization)]: getCollectionOrganization,
    [refOf(internal.knowledge.functions.getFile)]: getFile,
    [refOf(internal.lib.claim_once.releaseKey)]: releaseKey,
    [refOf(jobs.applyKnowledgeMessage)]: applyKnowledgeMessage,
    [refOf(jobs.checkKnowledgeJob)]: checkKnowledgeJob,
    [refOf(jobs.claimKnowledgeJobStart)]: claimKnowledgeJobStart,
    [refOf(jobs.claimKnowledgeStep)]: claimKnowledgeStep,
    [refOf(jobs.clearKnowledgeFile)]: clearKnowledgeFile,
    [refOf(jobs.commitKnowledgeBatch)]: commitKnowledgeBatch,
    [refOf(jobs.completeKnowledgeIndex)]: completeKnowledgeIndex,
    [refOf(jobs.consumeKnowledgeExtractionMessage)]: consumeKnowledgeExtractionMessage,
    [refOf(jobs.failKnowledgeJob)]: failKnowledgeJob,
    [refOf(jobs.finishKnowledgeIndex)]: finishKnowledgeIndex,
    [refOf(jobs.indexKnowledgeBatch)]: indexKnowledgeBatch,
    [refOf(jobs.knowledgeJobLiveness)]: knowledgeJobLiveness,
    [refOf(jobs.purgeFailedKnowledgeJob)]: purgeFailedKnowledgeJob,
    [refOf(jobs.scheduleKnowledgeCheck)]: scheduleKnowledgeCheck,
    [refOf(jobs.startKnowledgeIndexing)]: startKnowledgeIndexing,
    [refOf(jobs.startKnowledgeJob)]: startKnowledgeJob,
    [refOf(jobs.stopKnowledgeJob)]: stopKnowledgeJob,
};

let harness: Harness;
let objects: Map<string, string>;
let fileId: string;
/** A real account, so that the owner can sign in (Stop, Try again). */
let USER: string;
let STORAGE_KEY: string;

const storage = {
    delete: async (key: string) => {
        objects.delete(key);
    },
    download: async (key: string) => {
        const text = objects.get(key);

        return text === undefined ? null : { body: new Response(text).body, size: new TextEncoder().encode(text).byteLength };
    },
    list: async (prefix: string) => {
        return {
            objects: [...objects.keys()]
                .filter((key) => key.startsWith(prefix))
                .map((key) => {
                    return { key };
                }),
            truncated: false,
        };
    },
};

const actionCtx = (): any => {
    const run = (kind: "runMutation" | "runQuery") => async (reference: unknown, args: Record<string, unknown>) =>
        await harness.run(async (ctx: any) => await ctx[kind](FUNCTIONS[refOf(reference)], args));

    return {
        log: { event: vi.fn() },
        runMutation: run("runMutation"),
        runQuery: run("runQuery"),
        scheduler: {
            runAfter: async (delay: number, reference: unknown, args: Record<string, unknown>) => {
                await harness.run(async (ctx: any) => await ctx.scheduler.runAfter(delay, reference, args));
            },
        },
        storage,
    };
};

const act = async (procedure: unknown, args: Record<string, unknown>): Promise<unknown> =>
    await (procedure as { handler: (ctx: unknown, input: unknown) => Promise<unknown> }).handler(actionCtx(), args);

const row = async (): Promise<Record<string, any>> => await harness.run(async (ctx: any) => await ctx.db.get("knowledgeFiles", fileId));
const patchRow = async (patch: Record<string, unknown>): Promise<void> => {
    await harness.run(async (ctx: any) => await ctx.db.patch("knowledgeFiles", fileId, patch));
};
const all = async (table: string): Promise<Record<string, any>[]> => await harness.run(async (ctx: any) => await ctx.db.query(table).collect());
const chunks = async (): Promise<Record<string, any>[]> => {
    const rows = await all("knowledgeChunks");

    return rows.toSorted((a, b) => (a.chunkIndex as number) - (b.chunkIndex as number));
};

const scheduled = (reference: unknown) => harness.scheduler.list().filter((job) => job.functionPath === refOf(reference));

/** The jobs the mutations committed to the queue that no test has run yet, each with the shard it runs on. */
let delivered = 0;
const committed = (): { args: Record<string, unknown>; functionPath: string; shardKey?: string }[] =>
    scheduled(internal.lib.job_after_commit.sendCommittedJob)
        .slice(delivered)
        .map((job) => job.args.message as { args: Record<string, unknown>; functionPath: string; shardKey?: string });

/** Delivers the next queued job, as the queue consumer would, and answers which function it ran. */
const deliver = async (): Promise<string | undefined> => {
    const [message] = committed();

    if (!message) {
        return undefined;
    }

    delivered += 1;
    expect(message.shardKey).toBe(USER);

    const procedure = FUNCTIONS[message.functionPath];

    await (message.functionPath === refOf(jobs.clearKnowledgeFile)
        ? harness.run(async (ctx: any) => await ctx.runMutation(procedure, message.args))
        : act(procedure, message.args));

    return message.functionPath;
};

const drainQueue = async (): Promise<string[]> => {
    const ran: string[] = [];

    for (let path = await deliver(); path !== undefined; path = await deliver()) {
        ran.push(path);
    }

    return ran;
};

const jobStatus = (extra: Record<string, unknown> = {}, status = 202): Response =>
    Response.json({ fileId: "f", jobId: "j", pagesDone: 0, pagesTotal: 0, state: "queued", ...extra }, { status });

const fileRef = (): string => `knowledge:${USER}:${fileId}`;
const outputPrefix = async (): Promise<string> => {
    const file = await row();

    return `extracted/${fileRef()}/${String(file.ingestJobId)}/`;
};

/** What the Worker leaves for a finished job: one object a slice, and the manifest naming them. */
const writeOutput = async (slices: Record<string, unknown>[], totalChars = 1000): Promise<void> => {
    const prefix = await outputPrefix();
    const file = await row();
    const refs = slices.map((slice, index) => {
        const key = `${prefix}slices/${String(index)}.json`;

        objects.set(key, JSON.stringify(slice));

        return { chars: 1, from: index * 200 + 1, key, to: (index + 1) * 200 };
    });

    objects.set(`${prefix}manifest.json`, JSON.stringify({ fileId: fileRef(), jobId: file.ingestJobId, slices: refs, totalChars }));
};

const message = async (type: "done" | "failed" | "progress", extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const file = await row();

    return { fileId, fileRef: fileRef(), jobId: file.ingestJobId, pagesDone: 0, pagesTotal: 0, type, ...extra };
};

const consume = async (type: "done" | "failed" | "progress", extra: Record<string, unknown> = {}): Promise<void> => {
    await act(consumeKnowledgeExtractionMessage, await message(type, extra));
};

/** The start delivered, with the Worker taking the job. */
const start = async (): Promise<void> => {
    state.worker = () => jobStatus();
    await deliver();
};

/** A page whose paragraphs each make a passage of their own. */
const paragraphs = (count: number, label: string): string =>
    Array.from({ length: count }, (_, index) => `${label} paragraph ${String(index)}. ${"word ".repeat(380)}`).join("\n\n");

beforeEach(async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date"] });
    harness = lunoraTest(schema as never);
    USER = (await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "owner", updatedAt: 0 }),
    )) as string;
    STORAGE_KEY = `knowledge/${USER}/V1StGXR8_Z5jdHi6B-myT`;
    objects = new Map([[STORAGE_KEY, "%PDF"]]);
    delivered = 0;
    state.embeddingsAllowed = true;
    state.policyError = undefined;
    state.rulesError = undefined;
    state.embedded = [];
    state.enqueued = [];
    state.failEmbedding = false;
    state.summaryPrompts = [];
    state.workerCalls = [];
    state.worker = () => new Response(null, { status: 500 });
    fileId = (await harness.run(
        async (ctx: any) =>
            await insertJobDocument(
                ctx,
                { collectionId: undefined, userId: USER },
                { mimeType: "application/pdf", name: "big.pdf", size: 6 * 1024 * 1024, storageKey: STORAGE_KEY },
            ),
    )) as string;
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("insertJobDocument", () => {
    it("inserts a pending row with its job and file id, and queues the start on the owner's shard instead of an ingestion", async () => {
        const file = await row();

        expect(file).toMatchObject({ ingestFileRef: fileRef(), ingestJobId: expect.any(String), status: "pending", storageKey: STORAGE_KEY });
        expect(committed()).toStrictEqual([{ args: { fileId }, functionPath: refOf(jobs.startKnowledgeJob), shardKey: USER }]);
        expect(scheduled(internal.knowledge.ingest.ingestFile)).toStrictEqual([]);
    });

    it("takes only a key and type the Worker would", () => {
        expect(isJobDocument(USER, { mimeType: "application/pdf", storageKey: STORAGE_KEY })).toBe(true);
        expect(isJobDocument("someone-else", { mimeType: "application/pdf", storageKey: STORAGE_KEY })).toBe(false);
        expect(isJobDocument(USER, { mimeType: "not a type", storageKey: STORAGE_KEY })).toBe(false);
    });
});

describe("startKnowledgeJob", () => {
    it("pins the reader, schedules a check and hands the Worker the row's own key and file id", async () => {
        await start();

        const file = await row();

        expect(state.workerCalls).toStrictEqual([
            {
                body: { fileId: fileRef(), format: "markdown", jobId: file.ingestJobId, key: STORAGE_KEY, mime: "application/pdf", ocr: false },
                method: "POST",
                path: "/jobs",
            },
        ]);
        expect(file).toMatchObject({
            ingestPinned: { headings: true, pages: true, parserVersion: INGEST_PARSER_VERSION },
            ingestProgress: { phase: "reading", submits: 1 },
            status: "processing",
        });
        expect(scheduled(jobs.checkKnowledgeJob)).toHaveLength(1);
    });

    it("leaves a Worker that does not answer to the queue's retries, and fails the file after the last", async () => {
        const claim = async () => await act(startKnowledgeJob, { fileId });

        await expect(claim()).rejects.toThrow("the queue tries again");
        await expect(claim()).rejects.toThrow("the queue tries again");
        await expect(claim()).resolves.toBeNull();

        await expect(row()).resolves.toMatchObject({ error: READER_UNAVAILABLE_MESSAGE, status: "failed" });
        expect(scheduled(jobs.stopKnowledgeJob)).toHaveLength(1);
        // Still one chain of checks.
        expect(scheduled(jobs.checkKnowledgeJob)).toHaveLength(1);
    });

    it("fails the file at once when the Worker refuses it", async () => {
        state.worker = () => new Response(null, { status: 400 });
        await deliver();

        await expect(row()).resolves.toMatchObject({ error: READER_UNAVAILABLE_MESSAGE, status: "failed" });
    });

    it("stops the job of a file removed while the Worker was being called", async () => {
        state.worker = async () => {
            await patchRow({ status: "deleting" });

            return jobStatus();
        };
        await deliver();

        expect(scheduled(jobs.stopKnowledgeJob)).toHaveLength(1);
    });

    it("stops the job of a file failed while the Worker was being called, after the stop its failure already asked for", async () => {
        state.worker = async () => {
            const { ingestJobId } = await row();

            // The job does not exist yet, so the stop this asks for finds nothing; it takes the purge-once claim with it.
            await harness.run(async (ctx: any) => await ctx.runMutation(failKnowledgeJob, { error: "gone", fileId, jobId: ingestJobId }));

            return jobStatus();
        };
        await deliver();

        const { ingestJobId } = await row();
        const stop = { fileRef: fileRef(), jobId: ingestJobId, purge: "job" };

        expect(scheduled(jobs.stopKnowledgeJob).map((job) => job.args)).toStrictEqual([stop, stop]);
    });

    it("does nothing for a file no longer waiting", async () => {
        await patchRow({ status: "failed" });
        await deliver();

        expect(state.workerCalls).toStrictEqual([]);
        await expect(row()).resolves.toMatchObject({ status: "failed" });
    });
});

describe("the Worker's messages", () => {
    beforeEach(start);

    it("moves progress forward only, and counts it as a sign of life", async () => {
        await patchRow({ updatedAt: 1 });
        await consume("progress", { pagesDone: 40, pagesTotal: 400 });

        await expect(row()).resolves.toMatchObject({ ingestProgress: { pagesDone: 40, pagesTotal: 400 }, updatedAt: 1_800_000_000_000 });

        await patchRow({ updatedAt: 1 });
        await consume("progress", { pagesDone: 20, pagesTotal: 400 });

        await expect(row()).resolves.toMatchObject({ ingestProgress: { pagesDone: 40 }, updatedAt: 1 });
    });

    it("fails the file with the reason's message and empties the job's output", async () => {
        objects.set(`${await outputPrefix()}slices/0.json`, "{}");

        await consume("failed", { reason: "too_many_pages" });

        await expect(row()).resolves.toMatchObject({ error: expect.stringContaining("more than 20000 pages"), status: "failed" });

        const [stop] = scheduled(jobs.stopKnowledgeJob);

        await act(stopKnowledgeJob, stop!.args);

        expect([...objects.keys()]).toStrictEqual([STORAGE_KEY]);
    });

    it("fails a file whose manifest is not the job's", async () => {
        objects.set(`${await outputPrefix()}manifest.json`, JSON.stringify({ fileId: "other", jobId: "other", slices: [] }));

        await consume("done");

        await expect(row()).resolves.toMatchObject({ status: "failed" });
    });

    it("refuses a text too long for the passage cap before reading any slice", async () => {
        await writeOutput([{ content: "text" }], MAX_CHUNKS_PER_JOB_DOCUMENT * 2000 + 1);

        await consume("done");

        await expect(row()).resolves.toMatchObject({ error: TOO_MANY_PASSAGES_MESSAGE, status: "failed" });
        expect(state.embedded).toStrictEqual([]);
    });

    it("empties the output of a job nobody waits for, and tells the Worker to stop one still running, once", async () => {
        const slice = `${await outputPrefix()}slices/0.json`;

        objects.set(slice, "{}");
        await patchRow({ status: "failed" });
        await consume("progress", { pagesDone: 1 });
        await consume("progress", { pagesDone: 2 });

        expect(scheduled(jobs.stopKnowledgeJob)).toHaveLength(1);
        expect(objects.has(slice)).toBe(true);

        await consume("done");

        expect(objects.has(slice)).toBe(false);
    });

    it("treats a message naming another file id as an orphan's", async () => {
        const named = { ...(await message("done")), fileRef: "knowledge:x:y" };
        const result = (await harness.run(async (ctx: any) => await ctx.runMutation(applyKnowledgeMessage, named))) as { outcome: string };

        expect(result.outcome).toBe("orphan");
    });
});

describe("indexing in batches", () => {
    const FIRST = { content: "", pages: [{ content: `# Guide\n\n## Limits\n\n${paragraphs(PASSAGES_PER_BATCH + 2, "First")}`, pageNumber: 1 }] };
    const SECOND = {
        content: "",
        pages: [{ content: "Continued under the same heading.\n\n## Next\n\nAnother part.", pageNumber: 201 }],
        tables: [{ markdown: "| b |\n|---|\n| 2 |", pageNumber: 201 }],
    };

    beforeEach(async () => {
        await start();
        await writeOutput([{ ...FIRST, tables: [{ markdown: "| a |\n|---|\n| 1 |", pageNumber: 1 }] }, SECOND]);
    });

    it("reads every slice in bounded batches, numbers passages and tables across them, carries the heading, and marks the file indexed", async () => {
        await consume("done");

        await expect(row()).resolves.toMatchObject({
            ingestCursor: { chunkCount: 0, chunkInSlice: 0, slice: 0, sliceCount: 2 },
            ingestProgress: { phase: "indexing" },
        });

        await expect(drainQueue()).resolves.toStrictEqual([
            refOf(jobs.indexKnowledgeBatch),
            refOf(jobs.indexKnowledgeBatch),
            refOf(jobs.indexKnowledgeBatch),
            refOf(jobs.finishKnowledgeIndex),
        ]);

        const stored = await chunks();
        const file = await row();

        expect(state.embedded.map((batch) => batch.length)).toStrictEqual([PASSAGES_PER_BATCH, expect.any(Number), expect.any(Number)]);
        expect(stored.map((chunk) => chunk.chunkIndex)).toStrictEqual(Array.from(stored, (_, index) => index));
        expect(await all("embeddings_1024")).toHaveLength(stored.length);
        expect(file).toMatchObject({ chunkCount: stored.length, error: "", status: "indexed", summary: "A summary." });
        expect(state.summaryPrompts).toHaveLength(1);
        expect(state.summaryPrompts[0]).toContain("First paragraph 0.");

        const continued = stored.find((chunk) => (chunk.content as string).startsWith("Continued under"));
        const tables = stored.filter((chunk) => (chunk.content as string).includes("### Table"));

        // The second slice starts before any heading of its own: it is still under the first's.
        expect(continued!.metadata).toStrictEqual({ pageNumber: 201, sectionHeading: "Guide > Limits" });
        expect(tables.map((chunk) => TABLE_HEADING.exec(chunk.content as string)![0])).toStrictEqual(["### Table 1", "### Table 2"]);

        const [purge] = scheduled(jobs.stopKnowledgeJob);

        await act(stopKnowledgeJob, purge!.args);

        expect([...objects.keys()]).toStrictEqual([STORAGE_KEY]);
    });

    it("writes nothing for a batch delivered twice", async () => {
        await consume("done");

        const [first] = committed();

        await deliver();

        const written = await chunks();

        await act(indexKnowledgeBatch, first!.args);

        expect(await chunks()).toStrictEqual(written);
        expect(await all("embeddings_1024")).toHaveLength(written.length);
        expect(state.embedded).toHaveLength(1);
    });

    it("refuses a commit cut at a cursor the row has left", async () => {
        await consume("done");

        const file = await row();

        await deliver();

        const written = await chunks();

        await expect(
            harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(commitKnowledgeBatch, {
                        chunks: [{ content: "late" }],
                        fileId,
                        from: { chunkInSlice: 0, slice: 0 },
                        jobId: file.ingestJobId,
                        next: { chunkInSlice: 1, slice: 0, tablesBefore: 0 },
                    }),
            ),
        ).resolves.toBe(false);
        expect(await chunks()).toStrictEqual(written);
    });

    it("keeps the slices when `done` arrives again while they are being indexed", async () => {
        await consume("done");

        const before = [...objects.keys()];

        await consume("done");
        await consume("progress", { pagesDone: 400 });
        await consume("failed", { reason: "container_failed" });

        expect([...objects.keys()]).toStrictEqual(before);
        expect(scheduled(jobs.stopKnowledgeJob)).toStrictEqual([]);
        await expect(row()).resolves.toMatchObject({ ingestProgress: { phase: "indexing" }, status: "processing" });

        await drainQueue();

        await expect(row()).resolves.toMatchObject({ status: "indexed" });
    });

    it("gives the lease back when a batch throws, so the next delivery takes it", async () => {
        await consume("done");

        const [first] = committed();

        state.failEmbedding = true;
        await expect(act(indexKnowledgeBatch, first!.args)).rejects.toThrow("gateway away");
        state.failEmbedding = false;
        await drainQueue();

        await expect(row()).resolves.toMatchObject({ status: "indexed" });
    });

    it("saves passages without vectors when the organization refuses the embedding model, read again for each batch", async () => {
        await consume("done");
        await deliver();
        state.embeddingsAllowed = false;
        await drainQueue();

        const stored = await chunks();

        expect(stored.filter((chunk) => chunk.embeddingId !== undefined)).toHaveLength(PASSAGES_PER_BATCH);
        expect(stored.length).toBeGreaterThan(PASSAGES_PER_BATCH);
    });

    it("fails a file whose reader changed since it started", async () => {
        await consume("done");
        await patchRow({ ingestPinned: { headings: true, pages: true, parserVersion: INGEST_PARSER_VERSION - 1 } });
        await drainQueue();

        await expect(row()).resolves.toMatchObject({ error: READER_CHANGED_MESSAGE, status: "failed" });
        expect(await chunks()).toStrictEqual([]);
    });

    it("fails a file that passes the passage cap on the way", async () => {
        await consume("done");

        const file = await row();

        await patchRow({ ingestCursor: { ...file.ingestCursor, chunkCount: MAX_CHUNKS_PER_JOB_DOCUMENT - 10 } });
        await drainQueue();

        await expect(row()).resolves.toMatchObject({ error: TOO_MANY_PASSAGES_MESSAGE, status: "failed" });
        expect(await chunks()).toStrictEqual([]);
    });

    it("stops writing once the file is removed", async () => {
        await consume("done");
        await deliver();
        await patchRow({ status: "deleting" });

        const written = await chunks();

        await drainQueue();

        expect(await chunks()).toStrictEqual(written);
        await expect(row()).resolves.toMatchObject({ status: "deleting" });
    });

    it("fails a file with no text", async () => {
        await writeOutput([{ content: "" }]);
        await consume("done");
        await drainQueue();

        await expect(row()).resolves.toMatchObject({ error: "No text content could be extracted from the file", status: "failed" });
    });

    it("writes one batch well within a shard transaction's limits", async () => {
        await consume("done");
        await deliver();

        const written = [...(await chunks()), ...(await all("embeddings_1024"))];
        const bytes = written.reduce((total, entry) => total + JSON.stringify(entry).length, 0);

        expect(written).toHaveLength(PASSAGES_PER_BATCH * 2);
        // A transaction takes 32 MiB and 50,000 written rows. Indexes add rows, not a second copy of the vectors.
        expect(bytes).toBeLessThan(8 * 1024 * 1024);
    });
});

describe("checkKnowledgeJob", () => {
    const check = async (): Promise<void> => {
        const file = await row();

        await act(checkKnowledgeJob, { fileId, jobId: file.ingestJobId });
    };
    const quiet = async (ms: number): Promise<void> => {
        await patchRow({ updatedAt: Date.now() - ms - 1000 });
    };
    const checks = () => scheduled(jobs.checkKnowledgeJob).length;

    beforeEach(async () => {
        await start();
        state.workerCalls = [];
    });

    it("asks nothing while the file was heard of lately, and schedules the next", async () => {
        const before = checks();

        await check();

        expect(state.workerCalls).toStrictEqual([]);
        expect(checks()).toBe(before + 1);
    });

    it("hands a lost `done` to the consumer, on the owner's shard", async () => {
        await quiet(CHECK_QUIET_MS);
        state.worker = () => jobStatus({ state: "done" }, 200);

        await check();

        expect(state.enqueued).toStrictEqual([{ args: await message("done"), path: refOf(jobs.consumeKnowledgeExtractionMessage), shardKey: USER }]);
    });

    it("refreshes a file whose job still runs", async () => {
        await quiet(CHECK_QUIET_MS);
        state.worker = () => jobStatus({ state: "running" }, 200);

        await check();

        await expect(row()).resolves.toMatchObject({ updatedAt: 1_800_000_000_000 });
    });

    it.each([
        ["a job the Worker does not know", () => new Response(null, { status: 404 })],
        ["a job that was cancelled", () => jobStatus({ state: "cancelled" }, 200)],
    ])("fails the file of %s", async (_, answer) => {
        await quiet(CHECK_QUIET_MS);
        state.worker = answer;

        await check();

        await expect(row()).resolves.toMatchObject({ status: "failed" });
    });

    it("queues the step at the cursor again when none committed for the length of a lease", async () => {
        await writeOutput([{ content: "text" }]);
        await consume("done");
        await quiet(STEP_LEASE_MS);

        await check();

        const file = await row();

        expect(state.enqueued).toStrictEqual([
            { args: { chunkInSlice: 0, fileId, jobId: file.ingestJobId, slice: 0 }, path: refOf(jobs.indexKnowledgeBatch), shardKey: USER },
        ]);
    });

    it("queues the finish again past the last slice", async () => {
        await writeOutput([{ content: "text" }]);
        await consume("done");
        await deliver();
        await quiet(STEP_LEASE_MS);

        await check();

        const file = await row();

        expect(state.enqueued).toStrictEqual([{ args: { fileId, jobId: file.ingestJobId, slice: 1 }, path: refOf(jobs.finishKnowledgeIndex), shardKey: USER }]);
    });

    it("stops once the file is settled", async () => {
        await patchRow({ status: "indexed" });

        const before = checks();

        await check();

        expect(checks()).toBe(before);
        expect(scheduled(jobs.stopKnowledgeJob)).toStrictEqual([]);
    });
});

describe("a job file the reaper fails", () => {
    const reap = async (): Promise<void> => {
        await patchRow({ updatedAt: Date.now() - STUCK_INGEST_MS - 1000 });
        await harness.run(async (ctx: any) => await ctx.runMutation(sweepKnowledgeFiles, {}));
    };

    it("while it is indexed has its job's output deleted by the next check, once", async () => {
        await start();
        await writeOutput([{ content: "text" }]);
        await consume("done");
        await reap();

        const file = await row();
        const args = { fileId, jobId: file.ingestJobId };
        const before = scheduled(jobs.checkKnowledgeJob).length;

        expect(file.status).toBe("failed");

        await act(checkKnowledgeJob, args);
        await act(checkKnowledgeJob, args);

        const purges = scheduled(jobs.stopKnowledgeJob);

        expect(purges.map((job) => job.args)).toStrictEqual([{ fileRef: fileRef(), jobId: file.ingestJobId, purge: "job" }]);
        expect(scheduled(jobs.checkKnowledgeJob)).toHaveLength(before);

        await act(stopKnowledgeJob, purges[0]!.args);

        expect([...objects.keys()]).toStrictEqual([STORAGE_KEY]);
    });

    it("before its start ran has no job at the Worker, no check and nothing to delete", async () => {
        await reap();
        await drainQueue();

        await expect(row()).resolves.toMatchObject({ status: "failed" });
        expect(state.workerCalls).toStrictEqual([]);
        expect(scheduled(jobs.checkKnowledgeJob)).toStrictEqual([]);
        expect(scheduled(jobs.stopKnowledgeJob)).toStrictEqual([]);
    });
});

describe("a job file the Worker fails", () => {
    it("is stopped once, whatever the check finds afterwards", async () => {
        await start();
        await consume("failed", { reason: "unreadable" });

        const file = await row();

        await act(checkKnowledgeJob, { fileId, jobId: file.ingestJobId });

        expect(scheduled(jobs.stopKnowledgeJob)).toHaveLength(1);
    });
});

describe("a policy that cannot be read", () => {
    beforeEach(async () => {
        await start();
        await writeOutput([{ content: "text" }]);
        await consume("done");
    });

    it.each([
        ["the organization's policy", "policyError", new OrganizationPolicyUnreadableError()],
        ["the person's own rules", "rulesError", new ModelFilterRulesUnavailableError()],
    ] as const)("fails the file at once with that message: %s", async (_, read, error) => {
        state[read] = error;
        await drainQueue();

        await expect(row()).resolves.toMatchObject({ error: error.message, status: "failed" });
        expect(await chunks()).toStrictEqual([]);
        expect(state.embedded).toStrictEqual([]);
    });
});

describe("the heading a slice hands to the next", () => {
    const table = { markdown: "| a |\n|---|\n| 1 |", pageNumber: 1 };

    it.each([
        ["nothing was appended", { content: "# Guide\n\n## Limits\n\nText." }],
        ["a table was appended under a heading of its own", { content: "# Guide\n\n## Limits\n\nText.", tables: [table] }],
    ])("is its content's last one when %s", async (_, first) => {
        await start();
        await writeOutput([first, { content: "Continued." }]);
        await consume("done");
        await drainQueue();

        const stored = await chunks();

        expect(stored.find((chunk) => chunk.content === "Continued.")?.metadata).toStrictEqual({ sectionHeading: "Guide > Limits" });
    });
});

describe("clearKnowledgeFile", () => {
    it("deletes a clearing file's passages a step at a time, then puts it back to start", async () => {
        await start();

        const file = await row();

        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 600; index += 1) {
                await ctx.db.insert("knowledgeChunks", { chunkIndex: index, content: "x", fileId, userId: USER });
            }
        });
        await patchRow({ ingestProgress: { ...file.ingestProgress, phase: "clearing" } });
        delivered = committed().length + delivered;

        await harness.run(async (ctx: any) => await ctx.runMutation(clearKnowledgeFile, { fileId, jobId: file.ingestJobId }));

        expect(await chunks()).toHaveLength(100);
        expect(committed().map((job) => job.functionPath)).toStrictEqual([refOf(jobs.clearKnowledgeFile)]);

        await deliver();

        expect(await chunks()).toStrictEqual([]);
        await expect(row()).resolves.toMatchObject({ status: "pending" });
        expect(committed().map((job) => job.functionPath)).toStrictEqual([refOf(jobs.startKnowledgeJob)]);
    });
});

describe("the owner's Stop and Try again", () => {
    const LONG = { content: "", pages: [{ content: `# Guide\n\n${paragraphs(PASSAGES_PER_BATCH + 2, "Long")}`, pageNumber: 1 }] };

    beforeEach(start);

    const stop = async (): Promise<unknown> => await signedIn(harness, USER).mutation(stopKnowledgeFile as never, { fileId } as never);
    const retry = async (): Promise<unknown> => await signedIn(harness, USER).mutation(retryKnowledgeFile as never, { fileId } as never);
    const jobId = async (): Promise<string> => {
        const file = await row();

        return file.ingestJobId as string;
    };
    const checksFor = (job: string) => scheduled(jobs.checkKnowledgeJob).filter((entry) => entry.args.jobId === job);
    const deleteScheduledEmbeddings = async (): Promise<void> => {
        for (const entry of scheduled(internal.knowledge.delete_embeddings.deleteEmbeddingsBatch)) {
            await act(deleteEmbeddingsBatch, entry.args);
        }
    };

    /** A long file stopped with its first batch written, and tried again: answers the job it had. The clear is still queued. */
    const stoppedAndRetried = async (): Promise<string> => {
        const old = await jobId();

        await writeOutput([LONG]);
        await consume("done");
        await deliver();
        await stop();
        await retry();

        return old;
    };

    it("clears the passages and their vectors, then reads the file again from nothing", async () => {
        await writeOutput([LONG]);
        await consume("done");
        await deliver();

        expect(await chunks()).toHaveLength(PASSAGES_PER_BATCH);
        expect(await all("embeddings_1024")).toHaveLength(PASSAGES_PER_BATCH);

        await stop();
        await retry();
        await drainQueue();
        await deleteScheduledEmbeddings();

        expect(await chunks()).toStrictEqual([]);
        expect(await all("embeddings_1024")).toStrictEqual([]);
        await expect(row()).resolves.toMatchObject({ ingestProgress: { phase: "reading", submits: 1 }, status: "processing" });
        await expect(row()).resolves.not.toHaveProperty("ingestProgress.stopped");

        await writeOutput([LONG]);
        await consume("done");
        await drainQueue();

        const stored = await chunks();

        await expect(row()).resolves.toMatchObject({ chunkCount: stored.length, error: "", status: "indexed" });
        expect(stored.map((chunk) => chunk.chunkIndex)).toStrictEqual(Array.from(stored, (_, index) => index));
        expect(await all("embeddings_1024")).toHaveLength(stored.length);
    });

    it("clears 500 passages and their vectors a step, each transaction an estimated fit for a shard's limits", async () => {
        await stop();
        await retry();
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 501; index += 1) {
                const vector = Array.from({ length: 1024 }, (_, at) => Math.sin(index * 1024 + at + 1) / 3);
                const embeddingId = await insertVector(ctx, 1024, { model: "m", table: "knowledgeChunks", userId: USER, vector });

                await ctx.db.insert("knowledgeChunks", { chunkIndex: index, content: "word ".repeat(400), embeddingId, fileId, userId: USER });
            }
        });

        // JSON lengths are an estimate of what a transaction is charged. The harness enforces Lunora's budgets a `run`, not a Durable Object's.
        const bytesOf = (rows: Record<string, any>[]): number => rows.reduce((total, entry) => total + JSON.stringify(entry).length, 0);
        const passages = bytesOf(await chunks());
        const vectors = bytesOf(await all("embeddings_1024"));

        await deliver();

        expect(await chunks()).toHaveLength(1);
        await expect(row()).resolves.toMatchObject({ ingestProgress: { phase: "clearing" }, status: "processing" });

        await deleteScheduledEmbeddings();

        expect(await all("embeddings_1024")).toHaveLength(1);
        // The step's mutation reads and deletes the passages; the vectors go in a second one. A transaction takes 32 MiB.
        expect(passages).toBeLessThan(2 * 1024 * 1024);
        expect(vectors).toBeLessThan(32 * 1024 * 1024);
    });

    it("keeps one chain of checks for the new job, from the clear through its start", async () => {
        await stop();
        await retry();

        const next = await jobId();

        expect(checksFor(next)).toHaveLength(1);

        await expect(drainQueue()).resolves.toStrictEqual([refOf(jobs.clearKnowledgeFile), refOf(jobs.startKnowledgeJob)]);

        await expect(row()).resolves.toMatchObject({ ingestProgress: { phase: "reading" } });
        expect(checksFor(next)).toHaveLength(1);

        await act(checkKnowledgeJob, { fileId, jobId: next });

        // The one that ran and the one it scheduled.
        expect(checksFor(next)).toHaveLength(2);
    });

    it("queues a clear again when none committed for the length of a lease, and keeps checking", async () => {
        await stop();
        await retry();

        const next = await jobId();

        state.workerCalls = [];
        await patchRow({ updatedAt: Date.now() - STEP_LEASE_MS + 60_000 });
        await act(checkKnowledgeJob, { fileId, jobId: next });

        expect(state.enqueued).toStrictEqual([]);
        expect(checksFor(next)).toHaveLength(2);

        await patchRow({ updatedAt: Date.now() - STEP_LEASE_MS - 1000 });
        await act(checkKnowledgeJob, { fileId, jobId: next });

        expect(state.enqueued).toStrictEqual([{ args: { fileId, jobId: next }, path: refOf(jobs.clearKnowledgeFile), shardKey: USER }]);
        expect(state.workerCalls).toStrictEqual([]);
        expect(checksFor(next)).toHaveLength(3);
    });

    it("purges the old job's output only, however late", async () => {
        await writeOutput([{ content: "old" }]);

        const oldPrefix = await outputPrefix();

        await stop();
        await retry();
        await drainQueue();
        await writeOutput([{ content: "new" }]);

        const newPrefix = await outputPrefix();

        for (const entry of scheduled(jobs.stopKnowledgeJob)) {
            await act(stopKnowledgeJob, entry.args);
        }

        expect([...objects.keys()].filter((key) => key.startsWith(oldPrefix))).toStrictEqual([]);
        expect([...objects.keys()].filter((key) => key.startsWith(newPrefix))).toHaveLength(2);
    });

    it("stops and purges the new job when it fails in its turn", async () => {
        await stop();
        await retry();
        await drainQueue();

        const next = await jobId();

        await consume("failed", { reason: "unreadable" });

        expect(scheduled(jobs.stopKnowledgeJob).map((entry) => entry.args)).toContainEqual({ fileRef: fileRef(), jobId: next, purge: "job" });
        await expect(row()).resolves.toMatchObject({ status: "failed" });
    });

    describe("the old job, once the new one reads", () => {
        let old: string;

        beforeEach(async () => {
            old = await stoppedAndRetried();
            // The old job's queued batch drops, the clear runs and the new job starts.
            await drainQueue();
        });

        it.each(["progress", "failed", "done"] as const)("has its `%s` message dropped", async (type) => {
            const before = await row();

            await consume(type, { jobId: old, pagesDone: 9, pagesTotal: 9, reason: "unreadable" });

            expect(await row()).toStrictEqual(before);
            expect(knowledgeJobState(before as never, old)).toBe("other");
        });

        it("has its check stop: no question to the Worker, no write and no next check", async () => {
            await patchRow({ updatedAt: Date.now() - CHECK_QUIET_MS - 1000 });
            state.workerCalls = [];

            const before = await row();
            const checks = scheduled(jobs.checkKnowledgeJob).length;

            await act(checkKnowledgeJob, { fileId, jobId: old });

            expect(await row()).toStrictEqual(before);
            expect(state.workerCalls).toStrictEqual([]);
            expect(state.enqueued).toStrictEqual([]);
            expect(scheduled(jobs.checkKnowledgeJob)).toHaveLength(checks);
        });
    });

    describe("the old job, once the new one is indexed", () => {
        let old: string;

        /** The new job at the same cursor the old one could name: only the job id tells them apart. */
        const indexing = async (slice: Record<string, unknown>): Promise<void> => {
            await drainQueue();
            await writeOutput([slice]);
            await consume("done");
        };

        beforeEach(async () => {
            old = await stoppedAndRetried();
        });

        it("has its batch claim dropped", async () => {
            await indexing(LONG);

            const before = await row();
            const embedded = state.embedded.length;

            await expect(
                harness.run(async (ctx: any) => await ctx.runMutation(claimKnowledgeStep, { chunkInSlice: 0, fileId, jobId: old, slice: 0 })),
            ).resolves.toBeNull();
            await act(indexKnowledgeBatch, { chunkInSlice: 0, fileId, jobId: old, slice: 0 });

            expect(await row()).toStrictEqual(before);
            expect(state.embedded).toHaveLength(embedded);
        });

        it("has its batch commit dropped", async () => {
            await indexing(LONG);

            const before = await row();

            await expect(
                harness.run(
                    async (ctx: any) =>
                        await ctx.runMutation(commitKnowledgeBatch, {
                            chunks: [{ content: "late" }],
                            fileId,
                            from: { chunkInSlice: 0, slice: 0 },
                            jobId: old,
                            next: { chunkInSlice: 1, slice: 0, tablesBefore: 0 },
                        }),
                ),
            ).resolves.toBe(false);
            expect(await row()).toStrictEqual(before);
            expect(await chunks()).toStrictEqual([]);
        });

        it("has its finish dropped", async () => {
            await indexing({ content: "text" });
            await deliver();

            const before = await row();

            expect(before.ingestCursor).toMatchObject({ slice: 1, sliceCount: 1 });

            await act(finishKnowledgeIndex, { fileId, jobId: old, slice: 1 });
            await expect(harness.run(async (ctx: any) => await ctx.runMutation(completeKnowledgeIndex, { fileId, jobId: old }))).resolves.toBe(false);

            expect(await row()).toStrictEqual(before);
            expect(state.summaryPrompts).toStrictEqual([]);
        });
    });
});
