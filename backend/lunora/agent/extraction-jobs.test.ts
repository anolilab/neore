/**
 * Reading a chat document through the container-backed jobs Worker: the gate that keeps it dark, a job stored in the row before the Worker is
 * called, the queue messages applied in one mutation (a foreign job, a late message, a falling progress and a redelivery change nothing), the text
 * assembled from R2 into the shape every reader expects, the check that settles a lost message, and the erasure of what a job wrote.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { hasLiveDocumentJob } from "../lib/document-job-id";
import { DOCUMENT_JOBS_FLAG } from "../lib/document-limits";
import { extractedPrefixFor, readDocumentTexts } from "../lib/extracted-text";
import { STALE_JOB_MS, isStalePending } from "../lib/extraction-reason";
import { parseDocumentExtractionMessage } from "../queues";
import schema from "../schema";
import { deleteStoredObjects } from "./client/object-deletes";
import { extractDocumentText } from "./extraction";
import { jobManifestKey, jobTextKey, MAX_SLICES } from "./extraction-assemble";
import {
    DONE_LEASE_MS,
    JOB_MAX_AGE_MS,
    RECONCILE_FIRST_MS,
    RECONCILE_INTERVAL_MS,
    RECONCILE_QUIET_MS,
    abandonDocumentJob,
    applyExtractionMessage,
    cancelDocumentJob,
    consumeExtractionMessage,
    finishDocumentJob,
    reconcileDocumentJob,
    startDocumentJob,
} from "./extraction-jobs";
import { addFile, deleteFiles, markExtractionFailed, markExtractionProcessing, markExtractionUnsupported, saveExtractedText } from "./files";

const registry = vi.hoisted(() => new Map<string, unknown>());
const mocks = vi.hoisted(() => {
    return {
        bound: { jobs: true },
        enqueued: [] as { args: Record<string, unknown>; options: unknown }[],
        enqueueError: undefined as Error | undefined,
        extractDocument: vi.fn(),
        flag: vi.fn(),
        secret: { value: "s3cret" },
        worker: vi.fn(),
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("@neore/service-sdk/document-parser", () => {
    return {
        createDocumentParserClient: () => {
            return {};
        },
        extractDocument: mocks.extractDocument,
    };
});
vi.mock("../env", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../env")>()),
        get DOCUMENT_JOBS_SECRET() {
            return mocks.secret.value;
        },
    };
});
vi.mock("../lib/feature-flag", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/feature-flag")>()), isFeatureFlagEnabled: mocks.flag };
});
vi.mock("../lib/job-queue", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/job-queue")>()),
        enqueueJob: async (_ref: unknown, args: Record<string, unknown>, options: unknown) => {
            if (mocks.enqueueError !== undefined) {
                throw mocks.enqueueError;
            }

            mocks.enqueued.push({ args, options });
        },
    };
});
vi.mock("../lib/services", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/services")>()),
        isServiceBound: (_ctx: unknown, key: string) => key !== "documentJobs" || mocks.bound.jobs,
        serviceFetch: () => mocks.worker,
    };
});

const OWNER = "user-owner";
const HASH = "a".repeat(64);
const SOURCE_KEY = `agent-files/${HASH}`;
const OTHER_KEY = `agent-files/${"b".repeat(64)}`;
const PDF = "application/pdf";
const JOB_ID = /^[\w-]{1,64}$/u;
const byName = (a: string, b: string): number => a.localeCompare(b);

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let objects: Map<string, Uint8Array>;
let fileId: string;
let bucket: ReturnType<typeof storage>;
/** What the Worker was asked, in order, with the row as it stood at the moment of each call. */
let workerCalls: { body?: Record<string, unknown>; method: string; path: string; row: Record<string, any> | null }[];
let workerAnswer: (method: string, path: string) => Response | Promise<Response>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const row = async () => (await harness.run(async (ctx: any) => await ctx.db.chatFiles.findFirst({ where: { _id: fileId } }))) as Record<string, any> | null;
const patchRow = async (patch: Record<string, unknown>) => {
    await harness.run(async (ctx: any) => await ctx.db.patch("chatFiles", fileId, patch));
};

const storage = () => {
    return {
        createMultipartUpload: vi.fn(async (key: string) => {
            const chunks: Uint8Array[] = [];

            return {
                abort: async () => undefined,
                complete: async () => {
                    const whole = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
                    let offset = 0;

                    for (const chunk of chunks) {
                        whole.set(chunk, offset);
                        offset += chunk.byteLength;
                    }

                    objects.set(key, whole);
                },
                uploadPart: async (partNumber: number, bytes: Uint8Array) => {
                    chunks.push(new Uint8Array(bytes));

                    return { etag: "e", partNumber };
                },
            };
        }),
        delete: vi.fn(async (key: string) => {
            objects.delete(key);
        }),
        download: vi.fn(async (key: string) => {
            const bytes = objects.get(key);

            return bytes ? { body: new Response(bytes).body, size: bytes.byteLength } : null;
        }),
        list: vi.fn(async (prefix: string) => {
            return {
                objects: [...objects.keys()]
                    .filter((key) => key.startsWith(prefix))
                    .map((key) => {
                        return { key };
                    }),
                truncated: false,
            };
        }),
        store: vi.fn(async (key: string, value: Uint8Array) => {
            objects.set(key, new Uint8Array(value));
        }),
    };
};

const actionContext = () => {
    return {
        runMutation: async (reference: unknown, args: unknown) => await harness.run(async (ctx: any) => await ctx.runMutation(reference, args)),
        runQuery: async (reference: unknown, args: unknown) => await harness.run(async (ctx: any) => await ctx.runQuery(reference, args)),
        storage: bucket,
    };
};

const call = async (procedure: unknown, args: unknown) => await harness.run(async (ctx: any) => await ctx.runMutation(procedure, args));
const apply = async (message: Record<string, unknown>) => await call(applyExtractionMessage, { fileId, pagesDone: 0, pagesTotal: 0, ...message });
const consume = async (message: Record<string, unknown>) =>
    await (consumeExtractionMessage as any).handler(actionContext(), { fileId, pagesDone: 0, pagesTotal: 0, ...message });
const extract = async (mediaType = PDF) =>
    await (extractDocumentText as any).handler(actionContext(), { fileId, mediaType, storageId: SOURCE_KEY, userId: OWNER });

/** Starts a job as `extractDocumentText` does, without the Worker: the row names `jobId` and is `processing`. */
const startJob = async (jobId = "job1") => {
    const started = await call(startDocumentJob, { fileId, jobId });

    expect(started).toMatchObject({ key: SOURCE_KEY, started: true });
};

/** What the Worker leaves in R2 for a finished job: a manifest and one slice per entry. */
const leaveOutput = (jobId: string, slices: { content?: string; tables?: { markdown: string }[] }[]) => {
    const entries = slices.map((slice, index) => {
        const key = `extracted/${fileId}/${jobId}/slices/${String(index * 10 + 1)}-${String(index * 10 + 10)}.json`;

        objects.set(key, encoder.encode(JSON.stringify({ from: index * 10 + 1, to: index * 10 + 10, type: "slice", ...slice })));

        return { chars: 0, from: index * 10 + 1, key, to: index * 10 + 10 };
    });

    objects.set(jobManifestKey(fileId, jobId), encoder.encode(JSON.stringify({ fileId, jobId, slices: entries })));

    return entries.map((entry) => entry.key);
};

/** The stops (and purges) of a job the code scheduled: each a `cancelDocumentJob` call. */
const cancels = () =>
    harness.scheduler
        .list()
        .filter((job) => "purge" in job.args)
        .map((job) => job.args);

/** What was scheduled to delete stored objects (`deleteStoredObjectsJob`), run now. */
const runScheduledDeletes = async () => {
    for (const job of harness.scheduler.list()) {
        if ("deleteIds" in job.args) {
            await deleteStoredObjects(actionContext() as never, job.args.deleteIds as never);
        }
    }
};

const status = (jobId: string, patch: Record<string, unknown> = {}) => {
    return { fileId, jobId, pagesDone: 0, pagesTotal: 0, state: "running", ...patch };
};

beforeAll(async () => {
    registerModule(registry, "agent_files", await import("./files"));
    registerModule(registry, "agent_extraction_jobs", await import("./extraction-jobs"));
    registerModule(registry, "lib_claim_once", await import("../lib/claim-once"));
    registerModule(registry, "lib_storage_cleanup", await import("../lib/storage-cleanup"));
});

beforeEach(async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date", "setTimeout"] });
    mocks.extractDocument
        .mockReset()
        .mockResolvedValue({ data: { content: "text from the parser", tables: [] }, error: undefined, response: { ok: true, status: 200 } });
    mocks.flag.mockReset().mockResolvedValue(true);
    mocks.enqueued.length = 0;
    mocks.enqueueError = undefined;
    mocks.secret.value = "s3cret";
    mocks.bound.jobs = true;
    workerCalls = [];
    workerAnswer = (method) => Response.json(status("x"), { status: method === "POST" ? 202 : 200 });
    mocks.worker.mockReset().mockImplementation(async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;

        workerCalls.push({
            body: init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : undefined,
            method: init.method ?? "GET",
            path,
            row: await row(),
        });

        return await workerAnswer(init.method ?? "GET", path);
    });
    harness = lunoraTest(schema as never);
    objects = new Map([[SOURCE_KEY, new Uint8Array([1, 2, 3])]]);
    bucket = storage();
    fileId = (
        (await harness.run(
            async (ctx: any) => await ctx.runMutation(addFile, { filename: "big.pdf", hash: HASH, mediaType: PDF, storageId: SOURCE_KEY, userId: OWNER }),
        )) as { fileId: string }
    ).fileId;
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("the gate", () => {
    it("reads the file with the parser when the flag is off, and asks the flag for the file's user", async () => {
        mocks.flag.mockResolvedValue(false);

        await extract();

        expect(mocks.flag).toHaveBeenCalledWith(DOCUMENT_JOBS_FLAG, OWNER);
        expect(mocks.worker).not.toHaveBeenCalled();
        expect(mocks.extractDocument).toHaveBeenCalledOnce();
        expect(await row()).toMatchObject({ extractedText: "text from the parser", extractionStatus: "completed" });
        expect((await row())!.extractionJobId).toBeUndefined();
    });

    it("reads the file with the parser when the binding is absent, without asking the flag", async () => {
        mocks.bound.jobs = false;

        await extract();

        expect(mocks.flag).not.toHaveBeenCalled();
        expect(mocks.worker).not.toHaveBeenCalled();
        expect(mocks.extractDocument).toHaveBeenCalledOnce();
    });

    it("reads the file with the parser when the secret is empty: no empty header is ever sent", async () => {
        mocks.secret.value = "";

        await extract();

        expect(mocks.flag).not.toHaveBeenCalled();
        expect(mocks.worker).not.toHaveBeenCalled();
        expect(mocks.extractDocument).toHaveBeenCalledOnce();
    });

    it("leaves a file a job read alone when the flag, the binding or the secret is off: a rollback, or an uploader without the flag, never has the parser read it again", async () => {
        const key = jobTextKey(fileId, "job0");

        objects.set(key, encoder.encode("the text of a 2,000-page document"));
        await patchRow({ extractedChars: 33, extractedText: "the text", extractedTextKey: key, extractionJobId: "job0", extractionStatus: "completed" });
        mocks.extractDocument.mockResolvedValue({ data: undefined, error: { reason: "too_many_pages" }, response: { ok: false, status: 422 } });

        for (const off of [
            () => mocks.flag.mockResolvedValue(false),
            () => {
                mocks.bound.jobs = false;
            },
            () => {
                mocks.secret.value = "";
            },
        ]) {
            mocks.bound.jobs = true;
            mocks.secret.value = "s3cret";
            mocks.flag.mockResolvedValue(true);
            off();

            await extract();
        }

        expect(mocks.extractDocument).not.toHaveBeenCalled();
        expect(mocks.worker).not.toHaveBeenCalled();
        expect(await row()).toMatchObject({ extractedTextKey: key, extractionJobId: "job0", extractionStatus: "completed" });
        expect(objects.has(key)).toBe(true);
    });

    it("reads the file with the parser when no uploader is named: the flag is never asked for someone else", async () => {
        await (extractDocumentText as any).handler(actionContext(), { fileId, mediaType: PDF, storageId: SOURCE_KEY });

        expect(mocks.flag).not.toHaveBeenCalled();
        expect(mocks.worker).not.toHaveBeenCalled();
        expect(mocks.extractDocument).toHaveBeenCalledOnce();
    });

    it("reads the file with the parser when the gate itself fails", async () => {
        mocks.flag.mockRejectedValue(new Error("posthog exploded"));

        await extract();

        expect(mocks.extractDocument).toHaveBeenCalledOnce();
        expect(await row()).toMatchObject({ extractionStatus: "completed" });
    });
});

describe("submitting a job", () => {
    it("stores the job id before the Worker is called, and sends the row's own key, never the argument's", async () => {
        await (extractDocumentText as any).handler(actionContext(), { fileId, mediaType: PDF, storageId: OTHER_KEY, userId: OWNER });

        expect(mocks.extractDocument).not.toHaveBeenCalled();
        expect(workerCalls).toHaveLength(1);

        const [post] = workerCalls;

        expect(post).toMatchObject({ method: "POST", path: "/jobs" });
        // The row already named the job and was processing when the Worker was called.
        expect(post!.row).toMatchObject({ extractionJobId: post!.body!.jobId, extractionStatus: "processing" });
        expect(post!.body).toEqual({ fileId, format: "plain", jobId: expect.stringMatching(JOB_ID), key: SOURCE_KEY, mime: PDF, ocr: false });
        expect(await row()).toMatchObject({ extractionJobId: post!.body!.jobId, extractionStatus: "processing" });
    });

    it("falls back to the parser once when the Worker is away, and has the job stopped and its output emptied, retried by the scheduler", async () => {
        workerAnswer = () => new Response("{}", { status: 503 });

        await extract();

        const jobId = workerCalls[0]!.body!.jobId as string;

        expect(workerCalls.map((entry) => entry.method)).toEqual(["POST"]);
        expect(cancels()).toEqual([{ fileId, jobId, purge: "job" }]);
        expect(mocks.extractDocument).toHaveBeenCalledOnce();

        const settled = (await row())!;

        expect(settled).toMatchObject({ extractedText: "text from the parser", extractionStatus: "completed" });
        // The job is no longer the row's: a message of it is an orphan, and never applied.
        expect(settled.extractionJobId).toBe(`abandoned:${jobId}`);
        await expect(apply({ jobId, type: "failed" })).resolves.toMatchObject({ outcome: "orphan" });
        expect((await row())!.extractionStatus).toBe("completed");
    });

    it("falls back, rather than fail the file, when the Worker refuses the request", async () => {
        workerAnswer = (method) => new Response("{}", { status: method === "DELETE" ? 200 : 401 });

        await extract();

        expect(mocks.extractDocument).toHaveBeenCalledOnce();
        expect(await row()).toMatchObject({ extractionStatus: "completed" });
    });

    it("does not submit a file the Worker would refuse (a media type with parameters): the parser reads it", async () => {
        await patchRow({ mediaType: "text/plain; charset=utf-8" });

        await extract("text/plain");

        expect(mocks.worker).not.toHaveBeenCalled();
        expect(mocks.extractDocument).toHaveBeenCalledOnce();
    });

    it("starts nothing for a row a delete has marked", async () => {
        await patchRow({ discardingAt: Date.now() });

        await expect(call(startDocumentJob, { fileId, jobId: "job1" })).resolves.toEqual({ started: false });
        expect((await row())!.extractionJobId).toBeUndefined();
    });

    it("starts a new job over a failed one and cancels the old", async () => {
        await startJob("old");
        await patchRow({ extractionReason: "cancelled", extractionStatus: "failed" });
        await startJob("new");

        expect(await row()).toMatchObject({ extractionJobId: "new", extractionStatus: "processing" });
        expect(cancels()).toEqual([{ fileId, jobId: "old", purge: "job" }]);
        // Messages of the old job are an orphan's.
        await expect(apply({ jobId: "old", type: "failed" })).resolves.toMatchObject({ outcome: "orphan" });
        expect((await row())!.extractionStatus).toBe("processing");
    });

    it("leaves a file that was read alone when its bytes are uploaded again: no job, no read, and the text its row names stays", async () => {
        const key = jobTextKey(fileId, "job0");

        objects.set(key, encoder.encode("a long text"));
        await patchRow({ extractedChars: 11, extractedText: "a long", extractedTextKey: key, extractionJobId: "job0", extractionStatus: "completed" });

        await extract();

        expect(mocks.worker).not.toHaveBeenCalled();
        expect(mocks.extractDocument).not.toHaveBeenCalled();
        expect(await row()).toMatchObject({ extractedTextKey: key, extractionJobId: "job0", extractionStatus: "completed" });
        expect(objects.has(key)).toBe(true);
        expect(cancels()).toEqual([]);
    });

    it("leaves a job that is running alone when the same bytes are uploaded again, whatever the flag says, and never reads beside it", async () => {
        await startJob("job1");
        mocks.flag.mockResolvedValue(false);

        await extract();

        expect(mocks.worker).not.toHaveBeenCalled();
        expect(mocks.extractDocument).not.toHaveBeenCalled();
        expect(await row()).toMatchObject({ extractionJobId: "job1", extractionStatus: "processing" });
        expect(cancels()).toEqual([]);
    });

    it("stops a job the file's deletion beat to the Worker: its cancel found nothing to stop, and the job was created after it", async () => {
        workerAnswer = async (method) => {
            if (method === "POST") {
                await patchRow({ discardingAt: Date.now() });
            }

            return Response.json(status("x", { state: "queued" }), { status: 202 });
        };

        await extract();

        expect(cancels()).toEqual([{ fileId, jobId: workerCalls[0]!.body!.jobId, purge: "job" }]);
    });

    describe("when the Worker parser reads a file that had a job", () => {
        it("gives the job up: the chip offers no stop, shows no old pages, and does not read as stalled, whatever the job had reported", async () => {
            await startJob("job1");
            await apply({ jobId: "job1", pagesDone: 40, pagesTotal: 400, type: "progress" });
            await apply({ jobId: "job1", reason: "container_failed", type: "failed" });
            // The retry, with the flag off (or PostHog failing closed): the parser reads it.
            await patchRow({ extractionPendingAt: Date.now(), extractionStatus: "pending" });
            mocks.flag.mockResolvedValue(false);

            let during: Record<string, any> | null = null;

            mocks.extractDocument.mockImplementation(async () => {
                during = await row();

                return { data: { content: "text from the parser", tables: [] }, error: undefined, response: { ok: true, status: 200 } };
            });

            await extract();

            expect(during).toMatchObject({ extractionJobId: "abandoned:job1", extractionStatus: "processing" });
            expect(during!.extractionProgress).toBeUndefined();
            expect(hasLiveDocumentJob(during!)).toBe(false);
            // Stalled only by the rule of a row with no job: never, for a row the parser reads.
            expect(isStalePending(during!, Date.now() + 3 * STALE_JOB_MS)).toBe(false);
            // The job it gave up may still run: it is stopped.
            expect(cancels()).toEqual([{ fileId, jobId: "job1", purge: "job" }]);
            expect(await row()).toMatchObject({ extractedText: "text from the parser", extractionStatus: "completed" });
        });
    });
});

describe("applying a message", () => {
    beforeEach(async () => {
        await startJob();
    });

    it("keeps the progress that goes forward and ignores one that does not", async () => {
        await expect(apply({ jobId: "job1", pagesDone: 10, pagesTotal: 100, type: "progress" })).resolves.toMatchObject({ outcome: "applied" });
        expect((await row())!.extractionProgress).toEqual({ pagesDone: 10, pagesTotal: 100, updatedAt: Date.now() });

        vi.setSystemTime(Date.now() + 5000);

        await expect(apply({ jobId: "job1", pagesDone: 5, pagesTotal: 100, type: "progress" })).resolves.toMatchObject({ outcome: "dropped" });
        await expect(apply({ jobId: "job1", pagesDone: 10, pagesTotal: 100, type: "progress" })).resolves.toMatchObject({ outcome: "dropped" });
        expect((await row())!.extractionProgress).toMatchObject({ pagesDone: 10, updatedAt: Date.now() - 5000 });

        await expect(apply({ jobId: "job1", pagesDone: 20, pagesTotal: 100, type: "progress" })).resolves.toMatchObject({ outcome: "applied" });
        expect((await row())!.extractionProgress).toMatchObject({ pagesDone: 20 });
    });

    it("takes a page count that was not known before as progress", async () => {
        await apply({ jobId: "job1", pagesDone: 10, pagesTotal: 0, type: "progress" });

        await expect(apply({ jobId: "job1", pagesDone: 10, pagesTotal: 400, type: "progress" })).resolves.toMatchObject({ outcome: "applied" });
        expect((await row())!.extractionProgress).toMatchObject({ pagesDone: 10, pagesTotal: 400 });
    });

    it("answers a message of another job as an orphan's, whatever its type, and has a job that keeps reporting stopped, once in a while", async () => {
        for (const type of ["failed", "done"]) {
            await expect(apply({ jobId: "someone-elses", pagesDone: 50, pagesTotal: 50, type })).resolves.toEqual({ cancel: false, outcome: "orphan" });
        }

        const progress = { jobId: "someone-elses", pagesDone: 50, pagesTotal: 50, type: "progress" };

        await expect(apply(progress)).resolves.toEqual({ cancel: true, outcome: "orphan" });
        await expect(apply(progress)).resolves.toEqual({ cancel: false, outcome: "orphan" });
        expect(await row()).toMatchObject({ extractionJobId: "job1", extractionStatus: "processing" });
        expect((await row())!.extractionProgress).toBeUndefined();
    });

    it("answers a message for a file that is gone as an orphan's", async () => {
        await harness.run(async (ctx: any) => await ctx.db.delete("chatFiles", fileId));
        await expect(apply({ jobId: "job1", type: "failed" })).resolves.toMatchObject({ outcome: "orphan" });
    });

    it("maps the Worker's reason to a worded one, never keeping its own words, and answers the same message again as an orphan's", async () => {
        await expect(apply({ jobId: "job1", reason: "too_many_pages", type: "failed" })).resolves.toMatchObject({ outcome: "applied" });
        expect(await row()).toMatchObject({
            extractionError: "This document has more than 20000 pages, so its text could not be read. Split it into smaller files.",
            extractionReason: "too_many_pages",
            extractionStatus: "failed",
        });

        // The row failed this job: what it writes now is nobody's.
        await expect(apply({ jobId: "job1", reason: "too_many_pages", type: "failed" })).resolves.toMatchObject({ outcome: "orphan" });
        await expect(apply({ jobId: "job1", pagesDone: 99, pagesTotal: 99, type: "progress" })).resolves.toMatchObject({ outcome: "orphan" });
        expect((await row())!.extractionProgress).toBeUndefined();
    });

    it.each([
        ["no_text", "no_text"],
        ["empty", "no_text"],
        ["unreadable", "unreadable"],
        ["unsupported_format", "unsupported"],
        ["job_timeout", "timeout"],
        ["container_failed", "unavailable"],
        ["cancelled", "cancelled"],
        ["too_large", "too_large"],
        ["slice_crashed", "failed"],
        ["something-new", "failed"],
        [undefined, "failed"],
    ])("reads the Worker's %s as %s", async (workerReason, reason) => {
        await apply({ jobId: "job1", reason: workerReason, type: "failed" });

        expect(await row()).toMatchObject({ extractionReason: reason, extractionStatus: "failed" });
    });

    it("applies nothing that arrives after a done: the row stays completed, and the job's messages are an orphan's", async () => {
        leaveOutput("job1", [{ content: "hello" }]);
        await consume({ jobId: "job1", pagesDone: 10, pagesTotal: 10, type: "done" });

        expect(await row()).toMatchObject({ extractedText: "hello", extractionStatus: "completed" });
        await expect(apply({ jobId: "job1", pagesDone: 11, pagesTotal: 12, type: "progress" })).resolves.toMatchObject({ outcome: "orphan" });
        await expect(apply({ jobId: "job1", pagesDone: 10, pagesTotal: 10, type: "done" })).resolves.toMatchObject({ outcome: "orphan" });
        await expect(apply({ jobId: "job1", reason: "unreadable", type: "failed" })).resolves.toMatchObject({ outcome: "orphan" });
        expect(await row()).toMatchObject({ extractionStatus: "completed" });
    });

    it("takes the lease on a done once, so a second delivery while it runs assembles nothing", async () => {
        await expect(apply({ jobId: "job1", pagesDone: 4, pagesTotal: 4, type: "done" })).resolves.toMatchObject({
            claimedAt: Date.now(),
            outcome: "assemble",
        });
        await expect(apply({ jobId: "job1", pagesDone: 4, pagesTotal: 4, type: "done" })).resolves.toEqual({ outcome: "held" });
    });
});

describe("a read of the parser that is already in flight", () => {
    const parserFails = { data: undefined, error: { reason: "too_many_pages" }, response: { ok: false, status: 422 } };

    it("neither fails a row a job took over meanwhile, nor loses the job's good output (a)", async () => {
        mocks.flag.mockResolvedValue(false);
        mocks.extractDocument.mockImplementation(async () => {
            // The flagged upload of the same bytes starts a job while this read is in flight.
            await startJob("jobB");

            return parserFails;
        });

        await extract();

        expect(await row()).toMatchObject({ extractionJobId: "jobB", extractionStatus: "processing" });
        expect((await row())!.extractionReason).toBeUndefined();

        leaveOutput("jobB", [{ content: "the job's text" }]);
        await consume({ jobId: "jobB", pagesDone: 4000, pagesTotal: 4000, type: "done" });

        expect(await row()).toMatchObject({ extractedText: "the job's text", extractionStatus: "completed" });
    });

    it("does not turn a row a job already completed into a failed one (b)", async () => {
        mocks.flag.mockResolvedValue(false);
        mocks.extractDocument.mockImplementation(async () => {
            await startJob("jobB");
            leaveOutput("jobB", [{ content: "the job's text" }]);
            await consume({ jobId: "jobB", pagesDone: 4000, pagesTotal: 4000, type: "done" });

            return parserFails;
        });

        await extract();

        expect(await row()).toMatchObject({ extractedText: "the job's text", extractionJobId: "jobB", extractionStatus: "completed" });
        expect((await row())!.extractionReason).toBeUndefined();
    });

    it("does not write its own text over a job's either", async () => {
        mocks.flag.mockResolvedValue(false);
        mocks.extractDocument.mockImplementation(async () => {
            await startJob("jobB");
            leaveOutput("jobB", [{ content: "the job's text" }]);
            await consume({ jobId: "jobB", pagesDone: 4000, pagesTotal: 4000, type: "done" });

            return { data: { content: "the parser's text", tables: [] }, error: undefined, response: { ok: true, status: 200 } };
        });

        await extract();

        expect(await row()).toMatchObject({ extractedText: "the job's text", extractionStatus: "completed" });
    });

    it("never abandons a job that started while the flag was being asked: the parser reads nothing", async () => {
        // The flag's lookup takes a while, and a job of another upload starts in it.
        mocks.flag.mockImplementation(async () => {
            await startJob("jobB");

            return false;
        });

        await extract();

        expect(mocks.extractDocument).not.toHaveBeenCalled();
        expect(await row()).toMatchObject({ extractionJobId: "jobB", extractionStatus: "processing" });
        expect(cancels()).toEqual([]);
    });

    it("still takes over a running job whose binding is gone: it can no longer be settled", async () => {
        await startJob("jobB");
        mocks.bound.jobs = false;

        await extract();

        expect(mocks.extractDocument).toHaveBeenCalledOnce();
        expect(await row()).toMatchObject({ extractedText: "text from the parser", extractionJobId: "abandoned:jobB", extractionStatus: "completed" });
        expect(cancels()).toEqual([{ fileId, jobId: "jobB", purge: "job" }]);
    });
});

describe("what is left behind", () => {
    const outputOf = (jobId: string) => [...objects.keys()].filter((key) => key.startsWith(`extracted/${fileId}/${jobId}/`));

    it("is emptied, with the Worker told to stop, when the parser completed the row beside a job that kept running", async () => {
        await startJob("job1");
        // The parser read the file meanwhile and saved its text; the row still names the job.
        await patchRow({ extractedChars: 6, extractedText: "parser", extractionStatus: "completed" });
        leaveOutput("job1", [{ content: "slice" }]);

        await consume({ jobId: "job1", pagesDone: 3, pagesTotal: 9, type: "progress" });
        expect(cancels()).toEqual([{ fileId, jobId: "job1", purge: "job" }]);

        await consume({ jobId: "job1", pagesDone: 9, pagesTotal: 9, type: "done" });
        expect(outputOf("job1")).toEqual([]);
        expect(await row()).toMatchObject({ extractedText: "parser", extractionStatus: "completed" });
    });

    it("is emptied when the job fails and the row takes it", async () => {
        await startJob("job1");
        leaveOutput("job1", [{ content: "a" }, { content: "b" }]);
        // A failed job has no manifest.
        objects.delete(jobManifestKey(fileId, "job1"));

        await consume({ jobId: "job1", reason: "unreadable", type: "failed" });

        expect(await row()).toMatchObject({ extractionReason: "unreadable", extractionStatus: "failed" });
        // Recorded for deletion right after the failure, so a purge that fails is retried by the sweep.
        expect(outputOf("job1")).not.toEqual([]);
        await runScheduledDeletes();
        expect(outputOf("job1")).toEqual([]);
    });

    it("is emptied when the output cannot be assembled for good (a manifest of more slices than one assembly reads)", async () => {
        await startJob("job1");
        leaveOutput(
            "job1",
            Array.from({ length: MAX_SLICES + 1 }, () => {
                return { content: "x" };
            }),
        );

        await consume({ jobId: "job1", pagesDone: 10, pagesTotal: 10, type: "done" });

        expect(await row()).toMatchObject({ extractionReason: "failed", extractionStatus: "failed" });
        await runScheduledDeletes();
        expect(outputOf("job1")).toEqual([]);
    });

    it("is emptied when a check finds the job failed, and when it ran past the limit", async () => {
        await startJob("job1");
        leaveOutput("job1", [{ content: "a" }]);
        workerAnswer = () => Response.json(status("job1", { reason: "unreadable", state: "failed" }), { status: 200 });
        vi.setSystemTime(Date.now() + RECONCILE_QUIET_MS + 1);

        await (reconcileDocumentJob as any).handler(actionContext(), { fileId, jobId: "job1" });

        expect(await row()).toMatchObject({ extractionReason: "unreadable", extractionStatus: "failed" });
        await runScheduledDeletes();
        expect(outputOf("job1")).toEqual([]);

        await startJob("job2");
        leaveOutput("job2", [{ content: "a" }]);
        vi.setSystemTime(Date.now() + JOB_MAX_AGE_MS + 1);

        await (reconcileDocumentJob as any).handler(actionContext(), { fileId, jobId: "job2" });

        expect(await row()).toMatchObject({ extractionReason: "timeout", extractionStatus: "failed" });
        await runScheduledDeletes();
        expect(outputOf("job2")).toEqual([]);
    });
});

describe("a job that starts while another write is going", () => {
    const rowOf = (patch: Record<string, unknown>) => {
        return { _id: "file1", discardingAt: undefined, extractionStatus: "pending", mediaType: PDF, storageId: SOURCE_KEY, ...patch };
    };

    /** A mutation context over one row that is read twice (before and after the write that lost) and whose conditional write does not apply. */
    const losing = (reads: Record<string, unknown>[]) => {
        const scheduled: unknown[] = [];

        return {
            ctx: {
                db: {
                    chatFiles: { findFirst: async () => reads.shift() ?? null },
                    patchIf: async () => {
                        return { applied: false };
                    },
                },
                now: Date.now(),
                scheduler: {
                    runAfter: async (...scheduledCall: unknown[]) => {
                        scheduled.push(scheduledCall);
                    },
                },
            },
            scheduled,
        };
    };

    it("skips, rather than lets the parser read beside the winner, when the job lost to another job", async () => {
        const { ctx, scheduled } = losing([rowOf({}), rowOf({ extractionJobId: "winner", extractionStatus: "processing" })]);

        await expect((startDocumentJob as any).handler(ctx, { fileId: "file1", jobId: "mine" })).resolves.toEqual({ skip: true, started: false });
        // Only its first check, scheduled before the write: it stops by itself for a job the row does not name. No cancel of anyone's job.
        expect(scheduled).toHaveLength(1);
    });

    it("starts nothing, and does not skip, when it lost to a delete", async () => {
        const { ctx } = losing([rowOf({}), rowOf({ discardingAt: 1 })]);

        await expect((startDocumentJob as any).handler(ctx, { fileId: "file1", jobId: "mine" })).resolves.toEqual({ started: false });
    });

    it("writes the start of a job only over the status AND the job it read", async () => {
        const wheres: unknown[] = [];
        const ctx = {
            db: {
                chatFiles: { findFirst: async () => rowOf({ extractionJobId: "prior", extractionStatus: "failed" }) },
                patchIf: async (_table: string, _id: string, options: { where: unknown }) => {
                    wheres.push(options.where);

                    return { applied: false };
                },
            },
            now: Date.now(),
            scheduler: { runAfter: async () => undefined },
        };

        await (startDocumentJob as any).handler(ctx, { fileId: "file1", jobId: "mine" });

        expect(wheres[0]).toMatchObject({ extractionJobId: "prior", extractionStatus: "failed" });
    });

    it("never abandons the job that started since the parser looked: it answers no, and the parser reads nothing", async () => {
        const { ctx, scheduled } = losing([rowOf({ extractionJobId: "old", extractionStatus: "failed" })]);

        await expect((markExtractionProcessing as any).handler(ctx, { expectedJobId: "old", fileId: "file1" })).resolves.toMatchObject({ ok: false });
        expect(scheduled).toEqual([]);
    });
});

describe("assembling a finished job", () => {
    beforeEach(async () => {
        await startJob();
    });

    it("keeps a short text in the row, has the slices and the manifest deleted, and reads the same again as a no-op", async () => {
        const slices = leaveOutput("job1", [{ content: "First part." }, { content: "Second part.", tables: [{ markdown: "| a |" }] }]);

        await consume({ jobId: "job1", pagesDone: 20, pagesTotal: 20, type: "done" });

        const saved = (await row())!;

        expect(saved).toMatchObject({ extractionStatus: "completed" });
        expect(saved.extractedText).toBe("First part.\n\nSecond part.\n\n---\n## Extracted Tables\n\n### Table 1\n| a |");
        expect(saved.extractedChars).toBe(saved.extractedText.length);
        expect(saved.extractedTextKey).toBeUndefined();
        expect(saved.extractionProgress).toBeUndefined();

        // The assembly spent no subrequests on them: the deletes are recorded and run apart.
        expect(slices.every((key) => objects.has(key))).toBe(true);
        await runScheduledDeletes();
        expect(slices.every((key) => !objects.has(key))).toBe(true);
        expect(objects.has(jobManifestKey(fileId, "job1"))).toBe(false);

        // A redelivery changes nothing, and assembles nothing.
        bucket.download.mockClear();
        await consume({ jobId: "job1", pagesDone: 20, pagesTotal: 20, type: "done" });
        expect(bucket.download).not.toHaveBeenCalled();
        expect(await row()).toEqual(saved);
    });

    it("writes a long text to the job's own object, with the first 256 KB in the row, and every reader gets the whole text", async () => {
        const part = `${"The quick brown fox. ".repeat(400)}\n`;
        const slices = Array.from({ length: 120 }, (_, index) => {
            return { content: `[${String(index)}] ${part}` };
        });

        leaveOutput("job1", slices);
        await consume({ jobId: "job1", pagesDone: 1200, pagesTotal: 1200, type: "done" });

        const saved = (await row())!;
        const stored = decoder.decode(objects.get(jobTextKey(fileId, "job1")));

        expect(saved.extractedTextKey).toBe(jobTextKey(fileId, "job1"));
        expect(saved.extractedTextKey.startsWith(extractedPrefixFor(fileId))).toBe(true);
        expect(saved.extractedChars).toBe(stored.length);
        expect(stored.length).toBeGreaterThan(1_000_000);
        expect(encoder.encode(saved.extractedText).byteLength).toBeLessThanOrEqual(256 * 1024);
        expect(stored.startsWith(saved.extractedText)).toBe(true);
        expect(stored.indexOf("[119] ")).toBeGreaterThan(stored.indexOf("[118] "));

        // Every reader goes through `readDocumentTexts`: a text that fits a message is given whole, from the object.
        const [text] = await readDocumentTexts({ storage: bucket }, [
            { extractedChars: saved.extractedChars, extractedText: saved.extractedText, extractedTextKey: saved.extractedTextKey, fileId },
        ]);

        expect(text).toBe(stored);
    });

    it("fails the row with the reason the output earns, and finishes the message", async () => {
        leaveOutput("job1", [{ content: " ".repeat(3) }]);

        await expect(consume({ jobId: "job1", pagesDone: 10, pagesTotal: 10, type: "done" })).resolves.toBeNull();

        expect(await row()).toMatchObject({ extractionReason: "no_text", extractionStatus: "failed" });
    });

    it("fails the row when the manifest is gone, since reading it again will not bring it back", async () => {
        await consume({ jobId: "job1", pagesDone: 10, pagesTotal: 10, type: "done" });

        expect(await row()).toMatchObject({ extractionReason: "failed", extractionStatus: "failed" });
    });

    it("gives the lease back when the storage fails, so the redelivery assembles and the row settles once", async () => {
        leaveOutput("job1", [{ content: "survives a bad moment" }]);
        bucket.download.mockRejectedValueOnce(new Error("r2 unavailable"));

        await expect(consume({ jobId: "job1", pagesDone: 10, pagesTotal: 10, type: "done" })).rejects.toThrow("r2 unavailable");
        expect((await row())!.extractionStatus).toBe("processing");

        await consume({ jobId: "job1", pagesDone: 10, pagesTotal: 10, type: "done" });
        expect(await row()).toMatchObject({ extractedText: "survives a bad moment", extractionStatus: "completed" });
    });

    it("never writes a result over a row that was cancelled while it assembled, and deletes only its own text", async () => {
        leaveOutput("job1", [{ content: "x".repeat(300_000) }]);

        const original = bucket.download.getMockImplementation()!;

        // The person stops the read while the slices are being read.
        bucket.download.mockImplementation(async (key: string) => {
            if (key.includes("/slices/")) {
                await patchRow({ extractionReason: "cancelled", extractionStatus: "failed" });
            }

            return await original(key);
        });

        await consume({ jobId: "job1", pagesDone: 10, pagesTotal: 10, type: "done" });

        expect(await row()).toMatchObject({ extractionReason: "cancelled", extractionStatus: "failed" });
        expect((await row())!.extractedText).toBeUndefined();
        expect(objects.has(jobTextKey(fileId, "job1"))).toBe(false);
    });

    it("does not delete a text the saved row names when a second assembly of the same job loses the write", async () => {
        leaveOutput("job1", [{ content: "y".repeat(300_000) }]);
        await consume({ jobId: "job1", pagesDone: 10, pagesTotal: 10, type: "done" });

        const key = jobTextKey(fileId, "job1");

        expect(objects.has(key)).toBe(true);
        await expect(call(finishDocumentJob, { extractedChars: 300_000, extractedText: "y", extractedTextKey: key, fileId, jobId: "job1" })).resolves.toEqual({
            keep: true,
            saved: false,
        });
        expect(objects.has(key)).toBe(true);
    });

    it("keeps the older text of the file out of the way when a new job saves its own", async () => {
        const old = `extracted/${fileId}.txt`;

        objects.set(old, encoder.encode("old text"));
        await patchRow({ extractedChars: 8, extractedText: "old t", extractedTextKey: old });
        leaveOutput("job1", [{ content: "z".repeat(300_000) }]);

        await consume({ jobId: "job1", pagesDone: 10, pagesTotal: 10, type: "done" });

        expect((await row())!.extractedTextKey).toBe(jobTextKey(fileId, "job1"));
        // A delete of the old key is recorded, for the sweep to take up if the scheduled one dies.
        const recorded = (await harness.run(async (ctx: any) => await ctx.db.chatFileObjectDeletes.findMany({ where: { storageId: old } }))) as {
            page: unknown[];
        };

        expect(recorded.page).toHaveLength(1);
    });
});

describe("the output of a job nobody waits for", () => {
    const outputOf = (jobId: string) => [...objects.keys()].filter((key) => key.startsWith(`extracted/${fileId}/${jobId}/`));

    it("is emptied by the job's last word when the file is gone", async () => {
        leaveOutput("ghost", [{ content: "a" }, { content: "b" }]);
        await harness.run(async (ctx: any) => await ctx.db.delete("chatFiles", fileId));

        await consume({ jobId: "ghost", pagesDone: 20, pagesTotal: 20, type: "done" });

        expect(outputOf("ghost")).toEqual([]);
    });

    it("is emptied when the file is being deleted, though the delete's own prefix purge already ran", async () => {
        await startJob("job1");
        await patchRow({ discardingAt: Date.now() });
        leaveOutput("job1", [{ content: "written after the purge" }]);

        await consume({ jobId: "job1", reason: "cancelled", type: "failed" });

        expect(outputOf("job1")).toEqual([]);
    });

    it("is emptied when the row names another job, except the text the row still names", async () => {
        await startJob("jobB");

        const textA = jobTextKey(fileId, "jobA");

        objects.set(textA, encoder.encode("the older text"));
        await patchRow({ extractedChars: 14, extractedText: "the older", extractedTextKey: textA });
        leaveOutput("jobA", [{ content: "slice" }]);

        await consume({ jobId: "jobA", pagesDone: 10, pagesTotal: 10, type: "done" });

        expect(outputOf("jobA")).toEqual([textA]);
        expect(await row()).toMatchObject({ extractionJobId: "jobB", extractionStatus: "processing" });
    });

    it("is emptied when the row failed that job (a stop), by its late last word", async () => {
        await startJob("job1");
        await patchRow({ extractionReason: "cancelled", extractionStatus: "failed" });
        leaveOutput("job1", [{ content: "the slice that was being written" }]);

        await consume({ jobId: "job1", reason: "cancelled", type: "failed" });

        expect(outputOf("job1")).toEqual([]);
    });

    it("is stopped when it keeps reporting, once in a while, and its output is left until its last word", async () => {
        leaveOutput("ghost", [{ content: "a" }]);
        await harness.run(async (ctx: any) => await ctx.db.delete("chatFiles", fileId));

        await consume({ jobId: "ghost", pagesDone: 10, pagesTotal: 40, type: "progress" });
        await consume({ jobId: "ghost", pagesDone: 20, pagesTotal: 40, type: "progress" });

        expect(cancels()).toEqual([{ fileId, jobId: "ghost", purge: "job" }]);
        expect(outputOf("ghost")).not.toEqual([]);
    });

    it("builds no prefix from ids that are not ids", async () => {
        await harness.run(async (ctx: any) => await ctx.db.delete("chatFiles", fileId));
        bucket.list.mockClear();

        // Dispatch refuses a file id that is not one (the argument is `v.id`); the consumer would build no prefix from it either way.
        await consume({ jobId: "job/../1", type: "failed" });
        await consume({ fileId: "a/../b", jobId: "job1", type: "failed" }).catch(() => undefined);

        expect(bucket.list).not.toHaveBeenCalled();
        expect(cancels()).toEqual([]);
    });
});

describe("a lost message", () => {
    beforeEach(async () => {
        await startJob();
    });

    const check = async (extra: Record<string, unknown> = {}) =>
        await (reconcileDocumentJob as any).handler(actionContext(), { fileId, jobId: "job1", ...extra });

    it("asks nothing of a job that was heard of lately, and checks again later", async () => {
        await apply({ jobId: "job1", pagesDone: 1, pagesTotal: 9, type: "progress" });
        vi.setSystemTime(Date.now() + RECONCILE_QUIET_MS - 1000);

        await check();

        expect(mocks.worker).not.toHaveBeenCalled();
    });

    it("hands a done the queue lost to the queue's own consumer, in an invocation of its own, and the row settles there", async () => {
        leaveOutput("job1", [{ content: "recovered" }]);
        workerAnswer = () => Response.json(status("job1", { pagesDone: 10, pagesTotal: 10, state: "done" }), { status: 200 });
        vi.setSystemTime(Date.now() + RECONCILE_QUIET_MS + 1);

        await check();

        expect(workerCalls.map((entry) => `${entry.method} ${entry.path}`)).toEqual(["GET /jobs/job1"]);
        // Enqueued on the jobs queue's root shard, not assembled by this scheduled check.
        expect(mocks.enqueued).toEqual([{ args: { fileId, jobId: "job1", pagesDone: 10, pagesTotal: 10, type: "done" }, options: { shardKey: "__root__" } }]);
        expect((await row())!.extractionStatus).toBe("processing");
        expect(bucket.download).not.toHaveBeenCalled();

        await consume(mocks.enqueued[0]!.args);
        expect(await row()).toMatchObject({ extractedText: "recovered", extractionStatus: "completed" });
    });

    it("retries an assembly that died, from the next check: the lease it held lapses by itself", async () => {
        leaveOutput("job1", [{ content: "recovered" }]);
        // The delivery that took the lease dies without giving it back.
        await expect(apply({ jobId: "job1", pagesDone: 10, pagesTotal: 10, type: "done" })).resolves.toMatchObject({ outcome: "assemble" });
        workerAnswer = () => Response.json(status("job1", { pagesDone: 10, pagesTotal: 10, state: "done" }), { status: 200 });
        vi.setSystemTime(Date.now() + DONE_LEASE_MS + RECONCILE_QUIET_MS + 1);

        await check();
        await consume(mocks.enqueued[0]!.args);

        expect(await row()).toMatchObject({ extractedText: "recovered", extractionStatus: "completed" });
    });

    it("settles the row from a failed the queue lost", async () => {
        workerAnswer = () => Response.json(status("job1", { reason: "unreadable", state: "failed" }), { status: 200 });
        vi.setSystemTime(Date.now() + RECONCILE_QUIET_MS + 1);

        await check();

        expect(await row()).toMatchObject({ extractionReason: "unreadable", extractionStatus: "failed" });
    });

    it("reads a cancelled job as cancelled", async () => {
        workerAnswer = () => Response.json(status("job1", { state: "cancelled" }), { status: 200 });
        vi.setSystemTime(Date.now() + RECONCILE_QUIET_MS + 1);

        await check();

        expect(await row()).toMatchObject({ extractionReason: "cancelled", extractionStatus: "failed" });
    });

    it("keeps a job that still runs from reading as stalled: its sign of life is refreshed, even with no new page", async () => {
        await apply({ jobId: "job1", pagesDone: 7, pagesTotal: 70, type: "progress" });
        workerAnswer = () => Response.json(status("job1", { pagesDone: 7, pagesTotal: 70, state: "running" }), { status: 200 });
        vi.setSystemTime(Date.now() + RECONCILE_QUIET_MS + 1);

        await check();

        expect(await row()).toMatchObject({ extractionProgress: { pagesDone: 7, pagesTotal: 70, updatedAt: Date.now() }, extractionStatus: "processing" });
    });

    it("fails a job the Worker does not know, in a way that offers a second try", async () => {
        workerAnswer = () => new Response("{}", { status: 404 });
        vi.setSystemTime(Date.now() + RECONCILE_QUIET_MS + 1);

        await check();

        expect(await row()).toMatchObject({ extractionReason: "unavailable", extractionStatus: "failed" });
    });

    it("leaves the row alone when the Worker cannot be reached", async () => {
        workerAnswer = () => new Response("{}", { status: 503 });
        vi.setSystemTime(Date.now() + RECONCILE_QUIET_MS + 1);

        await check();

        expect((await row())!.extractionStatus).toBe("processing");
    });

    it("fails a job that has run past the Worker's own limit, without asking it", async () => {
        vi.setSystemTime(Date.now() + JOB_MAX_AGE_MS + 1);

        await check();

        expect(mocks.worker).not.toHaveBeenCalled();
        expect(await row()).toMatchObject({ extractionReason: "timeout", extractionStatus: "failed" });
    });

    /** The checks scheduled for the job, as the delay each was scheduled with. */
    const checks = () =>
        harness.scheduler
            .list()
            .filter((job) => job.args.jobId === "job1")
            .map((job) => job.scheduledFor - job.enqueuedAt);

    it("does nothing for a job the row no longer waits for, and does not check again", async () => {
        await apply({ jobId: "job1", reason: "no_text", type: "failed" });
        vi.setSystemTime(Date.now() + RECONCILE_QUIET_MS + 1);

        const before = checks().length;

        await check();

        expect(mocks.worker).not.toHaveBeenCalled();
        expect(checks()).toHaveLength(before);
    });

    it("checks again after its interval while the job runs, once, even when this check's work throws", async () => {
        // The first check was scheduled with the job, on the root shard where the queue's messages run.
        expect(checks()).toEqual([RECONCILE_FIRST_MS]);
        expect(harness.scheduler.list().every((job) => (job as unknown as { shardKey?: string }).shardKey === "__root__")).toBe(true);

        await check();
        expect(checks()).toEqual([RECONCILE_FIRST_MS, RECONCILE_INTERVAL_MS]);

        // The scheduler retries a job that throws, which would start a second chain: this one logs and goes on.
        workerAnswer = () => Response.json(status("job1", { state: "done" }), { status: 200 });
        mocks.enqueueError = new Error("queue down");
        vi.setSystemTime(Date.now() + RECONCILE_QUIET_MS + 1);

        await expect(check()).resolves.toBeNull();
        expect(checks()).toEqual([RECONCILE_FIRST_MS, RECONCILE_INTERVAL_MS, RECONCILE_INTERVAL_MS]);
    });
});

describe("stopping and erasing", () => {
    it("tells the Worker to stop, and empties what the job wrote", async () => {
        await startJob();
        leaveOutput("job1", [{ content: "a" }, { content: "b" }]);

        await (cancelDocumentJob as any).handler(actionContext(), { fileId, jobId: "job1", purge: "job" });

        expect(workerCalls.map((entry) => `${entry.method} ${entry.path}`)).toEqual(["DELETE /jobs/job1"]);
        expect([...objects.keys()].filter((key) => key.startsWith(`extracted/${fileId}/`))).toEqual([]);
    });

    it("stops the job and empties its output, but never the text the row names, and has the scheduler try again while the Worker cannot be reached", async () => {
        const text = jobTextKey(fileId, "job0");

        objects.set(text, encoder.encode("the text a reader uses"));
        leaveOutput("job0", [{ content: "a" }]);
        await patchRow({ extractedText: "the", extractedTextKey: text, extractionJobId: "job0", extractionStatus: "completed" });
        workerAnswer = () => new Response("{}", { status: 503 });

        await expect((cancelDocumentJob as any).handler(actionContext(), { fileId, jobId: "job0", purge: "job" })).rejects.toThrow(
            "Could not tell the document-jobs Worker",
        );

        expect([...objects.keys()].filter((key) => key.startsWith(`extracted/${fileId}/job0/`))).toEqual([text]);
    });

    it("stops a job a given-up marker names when the file is deleted, though its row is no longer processing", async () => {
        await patchRow({ extractionJobId: "abandoned:job9", extractionStatus: "completed" });

        await harness.run(async (ctx: any) => await ctx.runMutation(deleteFiles, { fileIds: [fileId], force: true }));

        expect(cancels()).toEqual([{ fileId, jobId: "job9", purge: "file" }]);
    });

    it("empties everything under the file's prefix when the file is deleted, and the file's own object stays out of it", async () => {
        await startJob();
        leaveOutput("job1", [{ content: "a" }]);
        objects.set(`extracted/${fileId}/older-job/slices/1-1.json`, encoder.encode("{}"));
        objects.set(`extracted/${fileId}.txt`, encoder.encode("legacy"));
        objects.set(`extracted/other-file/job/slices/1-1.json`, encoder.encode("{}"));

        const deleted = (await harness.run(async (ctx: any) => await ctx.runMutation(deleteFiles, { fileIds: [fileId], force: true }))) as string[];

        expect(deleted).toEqual([fileId]);

        const records = (await harness.run(async (ctx: any) => await ctx.db.chatFileObjectDeletes.findMany({}))) as {
            page: { _id: string; storageId: string }[];
        };

        expect(records.page.map((record) => record.storageId).toSorted(byName)).toEqual(
            [extractedPrefixFor(fileId), `extracted/${fileId}.txt`, SOURCE_KEY].toSorted(byName),
        );

        await deleteStoredObjects(actionContext() as never, records.page.map((record) => record._id) as never);

        expect([...objects.keys()].toSorted(byName)).toEqual(["extracted/other-file/job/slices/1-1.json"]);
    });

    it("does not record a prefix delete for a file that never had a job", async () => {
        await harness.run(async (ctx: any) => await ctx.runMutation(deleteFiles, { fileIds: [fileId], force: true }));

        const records = (await harness.run(async (ctx: any) => await ctx.db.chatFileObjectDeletes.findMany({}))) as { page: { storageId: string }[] };

        expect(records.page.map((record) => record.storageId)).not.toContain(extractedPrefixFor(fileId));
    });
});

describe("the queue's messages", () => {
    it("reads the Worker's shape and nothing else", () => {
        expect(parseDocumentExtractionMessage({ fileId: "f", jobId: "j", pagesDone: 1, pagesTotal: 2, type: "progress" })).toEqual({
            fileId: "f",
            jobId: "j",
            pagesDone: 1,
            pagesTotal: 2,
            type: "progress",
        });
        expect(
            parseDocumentExtractionMessage({ extra: 1, fileId: "f", jobId: "j", pagesDone: 0, pagesTotal: 0, reason: "no_text", type: "failed" }),
        ).toMatchObject({
            reason: "no_text",
        });

        for (const bad of [
            null,
            "x",
            {},
            { fileId: "f", jobId: "j", pagesDone: 1, pagesTotal: 2, type: "weird" },
            { fileId: "f", jobId: "j", pagesDone: -1, pagesTotal: 2, type: "done" },
            { fileId: "f", jobId: "j", pagesDone: "1", pagesTotal: 2, type: "done" },
            { fileId: "", jobId: "j", pagesDone: 1, pagesTotal: 2, type: "done" },
            { fileId: "f", jobId: 5, pagesDone: 1, pagesTotal: 2, type: "done" },
            { fileId: "f", jobId: "j", pagesDone: 1, pagesTotal: 2, reason: 5, type: "failed" },
            // Ids a prefix is built from are the Worker's own shape, or the message is refused.
            { fileId: "a/../b", jobId: "j", pagesDone: 1, pagesTotal: 2, type: "failed" },
            { fileId: "..", jobId: "j", pagesDone: 1, pagesTotal: 2, type: "failed" },
            { fileId: "f", jobId: "j/1", pagesDone: 1, pagesTotal: 2, type: "failed" },
            { fileId: "f", jobId: "abandoned:j", pagesDone: 1, pagesTotal: 2, type: "failed" },
        ]) {
            expect(parseDocumentExtractionMessage(bad), JSON.stringify(bad)).toBeUndefined();
        }
    });
});

/**
 * The row write rules (the table above `markExtractionProcessing` in `agent/files.ts`), cell by cell. A state of the row is set up, a writer is
 * called, and the row says whether the write applied.
 */
describe("row write rules", () => {
    const parserFails = { data: undefined, error: { reason: "too_many_pages" }, response: { ok: false, status: 422 } };
    const parserSays = (content: string) => {
        return { data: { content, tables: [] }, error: undefined, response: { ok: true, status: 200 } };
    };
    const abort = new DOMException("The operation timed out.", "TimeoutError");
    const markFor = async (expectedJobId?: null | string) =>
        await call(markExtractionProcessing, { fileId, ...(expectedJobId !== undefined && { expectedJobId }) });
    const parserSaves = async (ifJobId: null | string, text = "parser text") =>
        await call(saveExtractedText, { extractedChars: text.length, extractedText: text, fileId, ifJobId });
    const parserFailsWith = async (ifJobId: null | string) =>
        await call(markExtractionFailed, { error: "Could not read the file", fileId, ifJobId, reason: "failed" });

    /** The six states of a row, as the table names them. */
    const states = {
        1: async () => {
            await patchRow({ extractionStatus: "processing" });
        },
        2: async () => {
            await startJob("job1");
        },
        3: async () => {
            await startJob("job1");
            leaveOutput("job1", [{ content: "the job's text" }]);
            await consume({ jobId: "job1", pagesDone: 4, pagesTotal: 4, type: "done" });
        },
        4: async () => {
            await patchRow({ extractionJobId: "abandoned:job1", extractionStatus: "processing" });
        },
        5: async () => {
            await startJob("job1");
            await patchRow({ extractionError: "stopped", extractionReason: "cancelled", extractionStatus: "failed" });
        },
        6: async () => {
            await startJob("job1");
            await apply({ jobId: "job1", reason: "unreadable", type: "failed" });
        },
    } as const;

    describe("two reads of the parser on a row that never had a job (the flag is off): as on origin/main, the last write wins", () => {
        beforeEach(() => {
            mocks.flag.mockResolvedValue(false);
        });

        it("a read that timed out, then another read that succeeds: completed with its text", async () => {
            // Read B is in flight; read A starts, times out, and marks the row failed; then B's answer arrives.
            mocks.extractDocument.mockImplementationOnce(async () => {
                mocks.extractDocument.mockRejectedValueOnce(abort);
                await extract();
                expect(await row()).toMatchObject({ extractionReason: "timeout", extractionStatus: "failed" });

                return parserSays("the text of read B");
            });

            await extract();

            expect(await row()).toMatchObject({ extractedText: "the text of read B", extractionStatus: "completed" });
            expect((await row())!.extractionReason).toBeUndefined();
            expect((await row())!.extractionJobId).toBeUndefined();
        });

        it("a read that succeeds, then another read that fails: failed, as on main, with the text of the first still in the row", async () => {
            mocks.extractDocument.mockImplementationOnce(async () => {
                // Read A finishes first, with text.
                await extract();
                expect(await row()).toMatchObject({ extractedText: "text from the parser", extractionStatus: "completed" });

                return parserFails;
            });

            await extract();

            expect(await row()).toMatchObject({ extractedText: "text from the parser", extractionReason: "too_many_pages", extractionStatus: "failed" });
        });

        it("a read that fails, then another read that fails: the last failure's reason", async () => {
            mocks.extractDocument.mockImplementationOnce(async () => {
                mocks.extractDocument.mockResolvedValueOnce(parserFails);
                await extract();
                expect(await row()).toMatchObject({ extractionReason: "too_many_pages", extractionStatus: "failed" });

                return { data: undefined, error: { reason: "no_text" }, response: { ok: false, status: 422 } };
            });

            await extract();

            expect(await row()).toMatchObject({ extractionReason: "no_text", extractionStatus: "failed" });
            expect((await row())!.extractionJobId).toBeUndefined();
        });
    });

    describe("the parser starts a read", () => {
        it("(1) marks a row that never had a job, whatever its status, and names none", async () => {
            await patchRow({ extractionStatus: "failed" });

            await expect(markFor(null)).resolves.toEqual({ jobId: null, ok: true });
            expect(await row()).toMatchObject({ extractionStatus: "processing" });
            expect((await row())!.extractionJobId).toBeUndefined();
        });

        it("(2) refuses a row a job is reading when the gate saw no job id (it threw), and when it saw another", async () => {
            await states[2]();

            await expect(markFor()).resolves.toEqual({ jobId: "job1", ok: false });
            await expect(markFor("other")).resolves.toEqual({ jobId: "job1", ok: false });
            await expect(markFor(null)).resolves.toEqual({ jobId: "job1", ok: false });
            expect(await row()).toMatchObject({ extractionJobId: "job1", extractionStatus: "processing" });
            expect(cancels()).toEqual([]);
        });

        it("(2) takes over the job the gate saw, when its binding is gone: the row names the marker, the job is told to stop", async () => {
            await states[2]();

            await expect(markFor("job1")).resolves.toEqual({ jobId: "abandoned:job1", ok: true });
            expect(await row()).toMatchObject({ extractionJobId: "abandoned:job1", extractionStatus: "processing" });
            expect(cancels()).toEqual([{ fileId, jobId: "job1", purge: "job" }]);
        });

        it("(3) refuses a row a job completed, whether the gate saw its id or none, and leaves its text", async () => {
            await states[3]();

            await expect(markFor()).resolves.toMatchObject({ ok: false });
            await expect(markFor("job1")).resolves.toMatchObject({ ok: false });
            expect(await row()).toMatchObject({ extractedText: expect.any(String), extractionJobId: "job1", extractionStatus: "completed" });
        });

        it("(4) marks a row the parser has again, for the marker it names, whether the gate saw it or threw", async () => {
            await states[4]();

            await expect(markFor()).resolves.toEqual({ jobId: "abandoned:job1", ok: true });
            await expect(markFor("abandoned:job1")).resolves.toEqual({ jobId: "abandoned:job1", ok: true });
            await expect(markFor(null)).resolves.toMatchObject({ ok: false });
            expect(cancels()).toEqual([]);
        });

        it.each([5, 6] as const)("(%i) gives up a stopped or failed job, whether the gate saw its id or threw", async (state) => {
            await states[state]();

            await expect(markFor()).resolves.toEqual({ jobId: "abandoned:job1", ok: true });
            expect(await row()).toMatchObject({ extractionJobId: "abandoned:job1", extractionStatus: "processing" });
            expect(cancels()).toEqual([{ fileId, jobId: "job1", purge: "job" }]);
        });

        it("writes over the status it read on a row with a job (a Stop that lands in between wins), and over no status on a row without one", async () => {
            const wheres: Record<string, unknown>[] = [];
            const ctxOver = (current: Record<string, unknown>) => {
                return {
                    db: {
                        chatFiles: { findFirst: async () => current },
                        patchIf: async (_table: string, _id: string, options: { where: Record<string, unknown> }) => {
                            wheres.push(options.where);

                            return { applied: false };
                        },
                    },
                    scheduler: { runAfter: async () => undefined },
                };
            };
            const base = { _id: fileId, mediaType: PDF, storageId: SOURCE_KEY };

            await expect(
                (markExtractionProcessing as any).handler(ctxOver({ ...base, extractionJobId: "job1", extractionStatus: "failed" }), {
                    expectedJobId: "job1",
                    fileId,
                }),
            ).resolves.toMatchObject({ ok: false });
            await (markExtractionProcessing as any).handler(ctxOver({ ...base, extractionStatus: "failed" }), { expectedJobId: null, fileId });
            await (markExtractionProcessing as any).handler(ctxOver({ ...base, extractionJobId: "abandoned:job1", extractionStatus: "failed" }), { fileId });

            expect(wheres[0]).toMatchObject({ extractionJobId: "job1", extractionStatus: "failed" });
            // A row with no job, or a given-up one, is marked whatever its status, as on origin/main.
            expect(wheres[1]).not.toHaveProperty("extractionStatus");
            expect(wheres[2]).not.toHaveProperty("extractionStatus");
        });
    });

    describe("the parser's success and failure, conditional on what its start left on the row", () => {
        it.each([2, 3, 5, 6] as const)(
            "(%i) are dropped on a row a job has: its text and its status stand (a read that started before the job did)",
            async (state) => {
                await states[state]();

                const before = await row();

                await parserSaves(null);
                await parserFailsWith(null);
                await parserSaves("abandoned:other");
                await parserFailsWith("abandoned:other");

                expect(await row()).toEqual(before);
            },
        );

        it("(5) a success landing on a cancelled row is dropped, and the row stays cancelled with the job's id (b)", async () => {
            await states[5]();

            await expect(parserSaves(null)).resolves.toBe(true);

            expect(await row()).toMatchObject({ extractionJobId: "job1", extractionReason: "cancelled", extractionStatus: "failed" });
            expect((await row())!.extractedText).toBeUndefined();
        });

        it("(4) apply for the marker the read's own start left, and are dropped for another read's marker", async () => {
            await states[4]();

            await parserSaves("abandoned:other", "not mine");
            await parserFailsWith("abandoned:other");
            expect(await row()).toMatchObject({ extractionStatus: "processing" });
            expect((await row())!.extractedText).toBeUndefined();

            await parserSaves("abandoned:job1", "mine");
            expect(await row()).toMatchObject({ extractedText: "mine", extractionJobId: "abandoned:job1", extractionStatus: "completed" });

            await parserFailsWith("abandoned:job1");
            expect(await row()).toMatchObject({ extractedText: "mine", extractionJobId: "abandoned:job1", extractionStatus: "failed" });
        });

        it("(1) apply whatever the status: a success over a failed row, a failure over a completed one", async () => {
            await patchRow({ extractionReason: "timeout", extractionStatus: "failed" });
            await parserSaves(null, "late text");
            expect(await row()).toMatchObject({ extractedText: "late text", extractionStatus: "completed" });

            await parserFailsWith(null);
            expect(await row()).toMatchObject({ extractedText: "late text", extractionReason: "failed", extractionStatus: "failed" });
        });

        it("(1) a success on a row being deleted says so, so its caller takes its object back", async () => {
            await patchRow({ discardingAt: Date.now() });

            await expect(parserSaves(null)).resolves.toBe(false);
        });

        it("(a) a read whose gate threw never overwrites a job's completed text: it reads nothing", async () => {
            // The gate throws in the flag's lookup, after a job of another upload has started and finished.
            mocks.flag.mockImplementation(async () => {
                await states[3]();

                throw new Error("posthog exploded");
            });

            await extract();

            expect(mocks.extractDocument).not.toHaveBeenCalled();
            expect(await row()).toMatchObject({ extractedText: "the job's text", extractionJobId: "job1", extractionStatus: "completed" });
            expect((await row())!.extractionReason).toBeUndefined();
        });
    });

    describe("a gate that throws, beside a row a job has", () => {
        it("leaves a running job alone: it is not abandoned, and the parser reads nothing", async () => {
            mocks.flag.mockImplementation(async () => {
                await states[2]();

                throw new Error("posthog exploded");
            });

            await extract();

            expect(mocks.extractDocument).not.toHaveBeenCalled();
            expect(await row()).toMatchObject({ extractionJobId: "job1", extractionStatus: "processing" });
            expect(cancels()).toEqual([]);
        });

        it("leaves a completed job's row alone: it does not become failed with too_many_pages", async () => {
            mocks.extractDocument.mockResolvedValue(parserFails);
            mocks.flag.mockImplementation(async () => {
                await states[3]();

                throw new Error("posthog exploded");
            });

            await extract();

            expect(mocks.extractDocument).not.toHaveBeenCalled();
            expect(await row()).toMatchObject({ extractionJobId: "job1", extractionStatus: "completed" });
            expect((await row())!.extractionReason).toBeUndefined();
        });

        it("leaves a job the Worker accepted alone when the check after the submit throws: the check settles it later", async () => {
            const ctx = actionContext();
            let queries = 0;

            // The first query is the gate's own look at the row; the second is the check after the submit.
            ctx.runQuery = async (reference: unknown, args: unknown) => {
                queries += 1;

                if (queries === 2) {
                    throw new Error("the database is away");
                }

                return await harness.run(async (c: any) => await c.runQuery(reference, args));
            };
            workerAnswer = () => Response.json(status("x", { state: "queued" }), { status: 202 });

            await (extractDocumentText as any).handler(ctx, { fileId, mediaType: PDF, storageId: SOURCE_KEY, userId: OWNER });

            expect(mocks.extractDocument).not.toHaveBeenCalled();
            expect(await row()).toMatchObject({ extractionJobId: workerCalls[0]!.body!.jobId, extractionStatus: "processing" });
            expect(cancels()).toEqual([]);
        });
    });

    describe("a Stop while the job is being submitted", () => {
        it("is not undone when the Worker then answers 503: the row stays cancelled, and the parser reads nothing", async () => {
            workerAnswer = async (method) => {
                if (method === "POST") {
                    // The person pressed Stop (`cancelChatFileExtraction`) while the call was in flight.
                    await patchRow({ extractionError: "stopped", extractionReason: "cancelled", extractionStatus: "failed" });

                    return new Response("{}", { status: 503 });
                }

                return Response.json(status("x"), { status: 200 });
            };

            await extract();

            const jobId = workerCalls[0]!.body!.jobId as string;

            expect(mocks.extractDocument).not.toHaveBeenCalled();
            expect(await row()).toMatchObject({ extractionJobId: jobId, extractionReason: "cancelled", extractionStatus: "failed" });
            // The Worker is still told to stop what it may have taken.
            expect(cancels()).toEqual([{ fileId, jobId, purge: "job" }]);
        });

        it("is not undone when the request to stop the job throws either: the return depends on the abandon alone", async () => {
            workerAnswer = async (method) => {
                if (method === "POST") {
                    await patchRow({ extractionError: "stopped", extractionReason: "cancelled", extractionStatus: "failed" });

                    return new Response("{}", { status: 503 });
                }

                return Response.json(status("x"), { status: 200 });
            };

            const ctx = actionContext();
            const run = ctx.runMutation;

            ctx.runMutation = async (reference: unknown, args: unknown) => {
                if ((args as { purge?: string }).purge !== undefined) {
                    throw new Error("the scheduler is away");
                }

                return await run(reference, args);
            };

            await (extractDocumentText as any).handler(ctx, { fileId, mediaType: PDF, storageId: SOURCE_KEY, userId: OWNER });

            expect(mocks.extractDocument).not.toHaveBeenCalled();
            expect(await row()).toMatchObject({ extractionReason: "cancelled", extractionStatus: "failed" });
        });

        it("is not undone when the abandon itself throws: the gate hands back no job id, and the parser reads nothing", async () => {
            workerAnswer = async (method) => {
                if (method === "POST") {
                    await patchRow({ extractionError: "stopped", extractionReason: "cancelled", extractionStatus: "failed" });

                    return new Response("{}", { status: 503 });
                }

                return Response.json(status("x"), { status: 200 });
            };

            const ctx = actionContext();
            const run = ctx.runMutation;
            let withJobArguments = 0;

            // `startDocumentJob` and `abandonDocumentJob` are the two mutations that take only a file and a job; the second one throws.
            ctx.runMutation = async (reference: unknown, args: unknown) => {
                const keys = Object.keys(args as Record<string, unknown>);

                if (keys.length === 2 && keys.includes("fileId") && keys.includes("jobId")) {
                    withJobArguments += 1;

                    if (withJobArguments === 2) {
                        throw new Error("the database is away");
                    }
                }

                return await run(reference, args);
            };

            await (extractDocumentText as any).handler(ctx, { fileId, mediaType: PDF, storageId: SOURCE_KEY, userId: OWNER });

            expect(withJobArguments).toBe(2);
            expect(mocks.extractDocument).not.toHaveBeenCalled();
            expect(await row()).toMatchObject({ extractionReason: "cancelled", extractionStatus: "failed" });
        });

        it("(2) reads with the parser when the abandon was saved but its answer was lost, so the row is not left processing", async () => {
            workerAnswer = () => new Response("{}", { status: 503 });

            const ctx = actionContext();
            const run = ctx.runMutation;
            let withJobArguments = 0;

            // The second mutation that takes only a file and a job is `abandonDocumentJob`: it is saved, then its answer is lost.
            ctx.runMutation = async (reference: unknown, args: unknown) => {
                const keys = Object.keys(args as Record<string, unknown>);
                const result = await run(reference, args);

                if (keys.length === 2 && keys.includes("fileId") && keys.includes("jobId")) {
                    withJobArguments += 1;

                    if (withJobArguments === 2) {
                        throw new Error("the answer was lost");
                    }
                }

                return result;
            };

            await (extractDocumentText as any).handler(ctx, { fileId, mediaType: PDF, storageId: SOURCE_KEY, userId: OWNER });

            expect(withJobArguments).toBe(2);
            expect(mocks.extractDocument).toHaveBeenCalledOnce();
            expect(await row()).toMatchObject({ extractionJobId: `abandoned:${workerCalls[0]!.body!.jobId as string}`, extractionStatus: "completed" });
        });

        it("(2) gives up the job when it is still running, and the parser reads", async () => {
            workerAnswer = () => new Response("{}", { status: 503 });

            await extract();

            expect(mocks.extractDocument).toHaveBeenCalledOnce();
            expect(await row()).toMatchObject({ extractionJobId: `abandoned:${workerCalls[0]!.body!.jobId as string}`, extractionStatus: "completed" });
        });

        it.each([3, 5, 6] as const)("(%i) is a row the abandon leaves alone", async (state) => {
            await states[state]();

            await expect(call(abandonDocumentJob, { fileId, jobId: "job1" })).resolves.toBe(false);
            expect(await row()).toMatchObject({ extractionJobId: "job1" });
        });
    });

    describe("a job that is started", () => {
        it("schedules its first check before the row is written: a scheduler that throws leaves the row without a job", async () => {
            let writes = 0;
            const ctx = {
                db: {
                    chatFiles: { findFirst: async () => (await row())! },
                    patchIf: async () => {
                        writes += 1;

                        return { applied: true };
                    },
                },
                now: Date.now(),
                scheduler: {
                    runAfter: async () => {
                        throw new Error("the scheduler is away");
                    },
                },
            };

            await expect((startDocumentJob as any).handler(ctx, { fileId, jobId: "job1" })).rejects.toThrow("the scheduler is away");

            expect(writes).toBe(0);
            expect((await row())!.extractionJobId).toBeUndefined();
        });

        it("has a check that stops by itself when the write lost: no job named, so nothing to settle or to check again", async () => {
            await startJob("job1");

            const before = harness.scheduler.list().length;

            // The check a lost start leaves behind, for a job the row does not name.
            await (reconcileDocumentJob as any).handler(actionContext(), { fileId, jobId: "ghost" });

            expect(harness.scheduler.list()).toHaveLength(before);
            expect(workerCalls).toEqual([]);
            expect(await row()).toMatchObject({ extractionJobId: "job1", extractionStatus: "processing" });
        });

        it("schedules exactly one check when the write goes through", async () => {
            await startJob("job1");

            expect(harness.scheduler.list().filter((job) => "jobId" in job.args && !("purge" in job.args))).toHaveLength(1);
        });
    });

    describe("the parser marks a file unsupported", () => {
        const unsupported = async () => await call(markExtractionUnsupported, { fileId });

        it.each([2, 3, 5, 6] as const)("(%i) leaves a row a job has alone, whatever the media type this upload names", async (state) => {
            await states[state]();

            const before = await row();

            await unsupported();

            expect(await row()).toEqual(before);
        });

        it.each([1, 4] as const)("(%i) marks a row with no live job, whatever its status, as on main", async (state) => {
            await states[state]();
            await patchRow({ extractionStatus: "failed" });

            await unsupported();

            expect(await row()).toMatchObject({ extractionStatus: "unsupported" });
        });

        it("writes over the job id it read, so a job that starts between its read and its write wins", async () => {
            const wheres: unknown[] = [];
            const ctx = {
                db: {
                    chatFiles: { findFirst: async () => (await row())! },
                    patchIf: async (_table: string, _id: string, options: { where: unknown }) => {
                        wheres.push(options.where);

                        return { applied: false };
                    },
                },
            };

            await (markExtractionUnsupported as any).handler(ctx, { fileId });

            expect(wheres[0]).toEqual({ extractionJobId: null });
        });

        it("(a flagged upload, a second under another media type) never flips a running job's row, and the job's done lands", async () => {
            await states[2]();
            await extract("application/javascript");

            expect(await row()).toMatchObject({ extractionJobId: "job1", extractionStatus: "processing" });

            leaveOutput("job1", [{ content: "the job's text" }]);
            await consume({ jobId: "job1", pagesDone: 4, pagesTotal: 4, type: "done" });

            expect(await row()).toMatchObject({ extractedText: "the job's text", extractionStatus: "completed" });
        });
    });

    describe("the scheduled check finds the job failed", () => {
        it("empties the job's output itself when the record of the delete threw after the failure was written", async () => {
            await startJob("job1");
            leaveOutput("job1", [{ content: "a" }]);
            workerAnswer = () => Response.json(status("job1", { reason: "unreadable", state: "failed" }), { status: 200 });
            vi.setSystemTime(Date.now() + RECONCILE_QUIET_MS + 1);

            // The row's write goes through, and the insert of the delete record after it throws: the two tables share no transaction.
            const ctx = actionContext();
            const run = ctx.runMutation;

            ctx.runMutation = async (reference: unknown, args: unknown) => {
                const answer = await run(reference, args);

                if ((args as { type?: string }).type === "failed") {
                    throw new Error("the delete record could not be written");
                }

                return answer;
            };

            await (reconcileDocumentJob as any).handler(ctx, { fileId, jobId: "job1" });

            expect(await row()).toMatchObject({ extractionReason: "unreadable", extractionStatus: "failed" });
            // The output is gone at once, whether or not the record of the delete was written before it threw.
            expect([...objects.keys()].filter((key) => key.startsWith(`extracted/${fileId}/job1/`))).toEqual([]);
        });

        it("never empties the output of a job whose failure lost to a write that left the row waiting for it", async () => {
            await startJob("job1");
            leaveOutput("job1", [{ content: "a" }]);
            workerAnswer = () => Response.json(status("job1", { reason: "unreadable", state: "failed" }), { status: 200 });
            vi.setSystemTime(Date.now() + RECONCILE_QUIET_MS + 1);

            const ctx = actionContext();
            const run = ctx.runMutation;

            // The failure never reaches the row (it lost), and the row still waits for the job.
            ctx.runMutation = async (reference: unknown, args: unknown) => {
                if ((args as { type?: string }).type === "failed") {
                    return { outcome: "dropped" };
                }

                return await run(reference, args);
            };

            await (reconcileDocumentJob as any).handler(ctx, { fileId, jobId: "job1" });

            expect(await row()).toMatchObject({ extractionJobId: "job1", extractionStatus: "processing" });
            expect([...objects.keys()].filter((key) => key.startsWith(`extracted/${fileId}/job1/`))).not.toEqual([]);
        });
    });
});

describe("a file over the parser's cap", () => {
    /** The stored object as R2 reports it: larger than the parser takes. Its body is never read. */
    let cancelled: boolean;

    beforeEach(() => {
        cancelled = false;
        bucket.download.mockImplementation(async () => {
            return {
                body: new ReadableStream<Uint8Array>({
                    cancel: () => {
                        cancelled = true;
                    },
                }),
                size: 26 * 1024 * 1024,
            };
        });
    });

    it.each([
        ["the flag is off", () => mocks.flag.mockResolvedValue(false)],
        [
            "the binding is gone",
            () => {
                mocks.bound.jobs = false;
            },
        ],
        [
            "the secret is empty",
            () => {
                mocks.secret.value = "";
            },
        ],
    ])("fails with words for the chip, unread, when %s", async (_, closeGate) => {
        closeGate();

        await extract();

        expect(mocks.extractDocument).not.toHaveBeenCalled();
        expect(cancelled).toBe(true);
        expect(await row()).toMatchObject({
            extractionError: "This document is larger than 25 MB, so its text could not be read.",
            extractionReason: "too_large",
            extractionStatus: "failed",
        });
    });

    it("may be tried again when the Worker was away", async () => {
        workerAnswer = () => new Response(null, { status: 503 });

        await extract();

        expect(mocks.extractDocument).not.toHaveBeenCalled();
        expect(await row()).toMatchObject({ extractionReason: "unavailable", extractionStatus: "failed" });
    });

    it("may be tried again when the gate itself fails", async () => {
        mocks.flag.mockRejectedValue(new Error("posthog exploded"));

        await extract();

        expect(await row()).toMatchObject({ extractionReason: "unavailable", extractionStatus: "failed" });
    });
});
