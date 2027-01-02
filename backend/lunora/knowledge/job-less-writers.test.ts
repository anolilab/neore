/**
 * The other writers of a knowledge file with no document job: the vault's `addFile`, `addUrl`, the finalize of an upload the parser
 * reads (driven from its TUS create), an ingest of a web page, and the skip of an unchanged file.
 *
 * With `job-less-rows.test.ts` these pin what such a row is. A change that gives some files another path must leave them as they are.
 * The internal functions are resolved from their modules by the name each reference carries, so no test names one that a change adds.
 */
import type { R2UploadBucket } from "@lunora/storage/upload";
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeBucket } from "../../test/fake-upload-bucket";
import { sessionOf, signedIn } from "../../test/signed-in";
import { internal } from "../_generated/internal";
import { UPLOAD_PATH } from "../lib/upload-paths";
import { handleUploadRequest } from "../lib/upload-route";
import schema from "../schema";
import { addUrl } from "./documents";
import { addFile } from "./functions";
import { ingestFile } from "./ingest";
import { finalizeUploadedDocument } from "./uploads";

const state = vi.hoisted(() => {
    return { embedCalls: 0, page: "", summaries: 0, text: "" };
});

vi.mock("../chat/lib/model-filter-rules", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../chat/lib/model-filter-rules")>()),
        loadModelFilterRules: async () => {
            return {};
        },
    };
});
vi.mock("../chat/lib/embedding-policy", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../chat/lib/embedding-policy")>()), organizationAllowsEmbeddingsOrThrow: async () => true };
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
            state.embedCalls += 1;

            return { embeddings: values.map(() => Array.from({ length: 1024 }, (_, index) => (index + 1) / 10_000)) };
        },
    };
});
vi.mock("ai", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("ai")>()),
        generateText: async () => {
            state.summaries += 1;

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
vi.mock("../lib/services", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/services")>()), gatewayFetch: () => vi.fn(), isServiceBound: () => false };
});
vi.mock("../lib/storage-read", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/storage-read")>()),
        readStoredObject: async () => {
            return { bytes: new TextEncoder().encode(state.text).buffer };
        },
    };
});
vi.mock("../chat/tools/utilities", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../chat/tools/utilities")>()),
        fetchWithTimeout: async () => new Response(state.page, { headers: { "content-type": "text/html" } }),
    };
});

type Harness = ReturnType<typeof lunoraTest>;

const MODULES: Record<string, () => Promise<Record<string, unknown>>> = {
    agent_vector: async () => await import("../agent/vector"),
    auth_functions: async () => await import("../auth/functions"),
    auth_session_organization: async () => await import("../auth/session-organization"),
    knowledge_delete_embeddings: async () => await import("./delete-embeddings"),
    knowledge_functions: async () => await import("./functions"),
    knowledge_uploads: async () => await import("./uploads"),
    lib_rate_limiter_mutations: async () => await import("../lib/rate-limiter-mutations"),
    lib_shard_housekeeping: async () => await import("../lib/shard-housekeeping"),
};

const refOf = (reference: unknown): string => (reference as { __lunoraRef: string }).__lunoraRef;

const procedureOf = async (reference: unknown): Promise<unknown> => {
    const [module, name] = refOf(reference).split(":") as [string, string];
    const loaded = await MODULES[module]?.();
    const procedure = loaded?.[name];

    if (procedure === undefined) {
        throw new Error(`No procedure for ${refOf(reference)}`);
    }

    return procedure;
};

let harness: Harness;
let USER: string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    state.embedCalls = 0;
    state.summaries = 0;
    state.page = "";
    state.text = "Alpha paragraph about the subject.";
    USER = (await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "owner", updatedAt: 0 }),
    )) as string;
});

afterEach(() => {
    harness.close();
});

const run = (kind: "runMutation" | "runQuery") => async (reference: unknown, args: Record<string, unknown>) => {
    const procedure = await procedureOf(reference);

    return await harness.run(async (ctx: any) => await ctx[kind](procedure, args));
};

const ownSignIn = async () => {
    return { sessionId: await sessionOf(harness, USER), userId: USER };
};

const ingest = async (knowledgeFileId: string): Promise<void> => {
    const ctx = { log: { event: vi.fn() }, runAction: vi.fn(), runMutation: run("runMutation"), runQuery: run("runQuery"), storage: {} };

    await (ingestFile as unknown as { handler: (context: unknown, input: unknown) => Promise<void> }).handler(ctx, { knowledgeFileId, userId: USER });
};

/** The one knowledge file row, without its id and creation time, and with no `undefined` members. */
const row = async (): Promise<Record<string, unknown>> => {
    const rows = (await harness.run(async (ctx: any) => await ctx.db.query("knowledgeFiles").collect())) as Record<string, unknown>[];

    expect(rows).toHaveLength(1);

    const { _creationTime, _id, ...rest } = rows[0]!;

    return Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
};

const scheduled = () =>
    harness.scheduler.list().map((job) => {
        return { args: job.args, path: job.functionPath as string };
    });

const ingestion = (knowledgeFileId: unknown) => {
    return { args: { knowledgeFileId, userId: USER }, path: refOf(internal.knowledge.ingest.ingestFile) };
};

describe("a vault file added to the knowledge base", () => {
    it("is pending with these fields, and queued for the parser", async () => {
        const vaultFileId = await harness.run(
            async (ctx: any) => await ctx.db.insert("files", { key: "vault/notes", name: "notes.txt", size: 12, type: "text/plain", userId: USER }),
        );
        const fileId = await signedIn(harness, USER).mutation(
            addFile as never,
            { mimeType: "text/plain", name: "notes.txt", relativePath: "docs/notes.txt", size: 3, vaultFileId } as never,
        );

        expect(await row()).toStrictEqual({
            createdAt: expect.any(Number),
            mimeType: "text/plain",
            name: "notes.txt",
            relativePath: "docs/notes.txt",
            size: 3,
            status: "pending",
            userId: USER,
            vaultFileId,
        });
        expect(scheduled()).toStrictEqual([ingestion(fileId)]);
    });
});

describe("a page added by URL", () => {
    it("is pending with these fields, and queued for the parser", async () => {
        const fileId = await signedIn(harness, USER).mutation(addUrl as never, { url: "https://example.com/guide" } as never);

        expect(await row()).toStrictEqual({
            createdAt: expect.any(Number),
            mimeType: "text/html",
            name: "example.com/guide",
            size: 0,
            sourceUrl: "https://example.com/guide",
            status: "pending",
            userId: USER,
        });
        expect(scheduled()).toStrictEqual([ingestion(fileId)]);
    });

    it("is named and sized by the page once it is ingested", async () => {
        const fileId = (await signedIn(harness, USER).mutation(addUrl as never, { url: "https://example.com/guide" } as never)) as string;

        state.page = "<html><head><title>The guide</title></head><body><p>Alpha paragraph about the subject.</p></body></html>";
        await ingest(fileId);

        const chunks = (await harness.run(async (ctx: any) => await ctx.db.query("knowledgeChunks").collect())) as Record<string, unknown>[];

        expect(await row()).toStrictEqual({
            chunkCount: 1,
            createdAt: expect.any(Number),
            error: "",
            ingestDigest: expect.any(String),
            mimeType: "text/html",
            name: "The guide",
            size: "Alpha paragraph about the subject.".length,
            sourceUrl: "https://example.com/guide",
            status: "indexed",
            summary: "A summary.",
            updatedAt: expect.any(Number),
            userId: USER,
        });
        expect(chunks.map((chunk) => chunk.content)).toStrictEqual(["Alpha paragraph about the subject."]);
    });
});

describe("an upload the parser reads", () => {
    const PDF = new TextEncoder().encode("%PDF-1.7\nbody");

    /** The TUS create and its one chunk, through the real upload route. */
    const upload = async (bucket: R2UploadBucket): Promise<string> => {
        const context = {
            auth: { getIdentity: ownSignIn, userId: USER },
            forShard: () => {
                return { runAction: vi.fn(), runMutation: run("runMutation"), runQuery: run("runQuery") };
            },
            scheduler: { runAfter: vi.fn(async () => "job") },
        };
        const created = await handleUploadRequest(
            context as never,
            new Request(`http://localhost:8788${UPLOAD_PATH}?purpose=knowledge`, {
                headers: {
                    "Tus-Resumable": "1.0.0",
                    "Upload-Length": String(PDF.byteLength),
                    "Upload-Metadata": `filename ${btoa("report")},filetype ${btoa("application/pdf")}`,
                },
                method: "POST",
            }),
            bucket,
        );

        expect(created.status).toBe(201);

        const location = created.headers.get("Location")!;
        const sent = await handleUploadRequest(
            context as never,
            new Request(location, {
                body: PDF,
                headers: { "Content-Type": "application/offset+octet-stream", "Tus-Resumable": "1.0.0", "Upload-Offset": "0" },
                method: "PATCH",
            }),
            bucket,
        );

        expect(sent.status).toBe(204);

        return location.split("/").pop()!.split("?", 1)[0]!;
    };

    it("is finalized into a pending row with these fields, once, and queued for the parser", async () => {
        const { bucket, objects } = fakeBucket();
        const uploadId = await upload(bucket);
        const key = `knowledge/${USER}/${uploadId}`;
        const ctx = {
            auth: { getIdentity: ownSignIn },
            runMutation: run("runMutation"),
            runQuery: run("runQuery"),
            storage: {
                download: async (name: string) => {
                    const object = objects.get(name)!;

                    return { body: new Blob([new Uint8Array(object.bytes)]).stream(), etag: object.etag, size: object.bytes.byteLength };
                },
                head: async (name: string) => {
                    const object = objects.get(name);

                    return object
                        ? {
                              customMetadata: object.customMetadata,
                              etag: object.etag,
                              httpMetadata: { contentType: object.contentType },
                              size: object.bytes.byteLength,
                          }
                        : null;
                },
            },
        };
        const finalize = async () =>
            await finalizeUploadedDocument(ctx as never, { tier: "free", userId: USER }, { filename: "report.pdf", relativePath: "in/report.pdf", uploadId });

        const fileId = await finalize();

        await expect(finalize()).resolves.toBe(fileId);
        expect(await row()).toStrictEqual({
            createdAt: expect.any(Number),
            mimeType: "application/pdf",
            name: "report.pdf",
            relativePath: "in/report.pdf",
            size: PDF.byteLength,
            status: "pending",
            storageKey: key,
            userId: USER,
        });
        expect(scheduled()).toStrictEqual([ingestion(fileId)]);
    });
});

describe("an ingest of a file that has not changed", () => {
    it("embeds, summarises and writes nothing again, and keeps the file indexed", async () => {
        const fileId = (await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("knowledgeFiles", {
                    createdAt: Date.now(),
                    mimeType: "text/plain",
                    name: "notes.txt",
                    size: 10,
                    status: "pending",
                    storageKey: "knowledge/notes",
                    userId: USER,
                }),
        )) as string;

        await ingest(fileId);

        const indexed = await row();
        const chunks = await harness.run(async (ctx: any) => await ctx.db.query("knowledgeChunks").collect());

        await ingest(fileId);

        expect(await row()).toStrictEqual({ ...indexed, updatedAt: expect.any(Number) });
        expect(await harness.run(async (ctx: any) => await ctx.db.query("knowledgeChunks").collect())).toStrictEqual(chunks);
        expect(state.embedCalls).toBe(1);
        expect(state.summaries).toBe(1);
        expect(scheduled()).toStrictEqual([]);
    });
});
