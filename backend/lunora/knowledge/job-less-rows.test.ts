/**
 * How a knowledge file with no document job is written, whatever happens beside it: overlapping ingest runs, the reaper, removal,
 * collection delete, a move and account erasure, each run through the real `ingestFile` action over the real mutations.
 *
 * These pin the behaviour of the ingest and removal paths for the rows every upload, import and URL makes. A change that gives some
 * rows another path must leave these results as they are.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { signedIn } from "../../test/signed-in";
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { deleteBatch, insertBatch } from "../agent/vector";
import schema from "../schema";
import { deleteCollection, setFileCollection } from "./collections";
import { deleteEmbeddingsBatch } from "./delete-embeddings";
import { insertStoredDocuments } from "./documents";
import { DELETING_STATUS } from "./file-removal";
import {
    claimFileIngest,
    clearFileChunks,
    countFileChunks,
    getCollectionOrganization,
    getFile,
    getVaultFile,
    removeFile,
    saveChunks,
    updateFileStatus,
} from "./functions";
import { eraseKnowledgeForUser } from "./gdpr";
import { drainDeletingFiles, STUCK_INGEST_MS, sweepKnowledgeFiles } from "./housekeeping";
import { ingestDigest, ingestFile } from "./ingest";

const state = vi.hoisted(() => {
    return {
        /** Runs once, inside the next embedding call: between an ingest's claim and its writes. */
        duringEmbed: undefined as undefined | (() => Promise<void>),
        embedCalls: 0,
        text: "",
    };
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

            const hook = state.duringEmbed;

            state.duringEmbed = undefined;
            await hook?.();

            return { embeddings: values.map(() => Array.from({ length: 1024 }, (_, index) => (index + 1) / 10_000)) };
        },
    };
});
vi.mock("ai", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("ai")>()),
        generateText: async () => {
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

type Harness = ReturnType<typeof lunoraTest>;

const refOf = (reference: unknown): string => (reference as { __lunoraRef: string }).__lunoraRef;

/** What the ingest calls, by the function path each reference names. */
const FUNCTIONS: Record<string, unknown> = {
    [refOf(internal.agent.vector.deleteBatch)]: deleteBatch,
    [refOf(internal.agent.vector.insertBatch)]: insertBatch,
    [refOf(internal.knowledge.functions.claimFileIngest)]: claimFileIngest,
    [refOf(internal.knowledge.functions.clearFileChunks)]: clearFileChunks,
    [refOf(internal.knowledge.functions.countFileChunks)]: countFileChunks,
    [refOf(internal.knowledge.functions.getCollectionOrganization)]: getCollectionOrganization,
    [refOf(internal.knowledge.functions.getFile)]: getFile,
    [refOf(internal.knowledge.functions.getVaultFile)]: getVaultFile,
    [refOf(internal.knowledge.functions.saveChunks)]: saveChunks,
    [refOf(internal.knowledge.functions.updateFileStatus)]: updateFileStatus,
};

let harness: Harness;
let USER: string;

const addUser = async (name: string): Promise<string> =>
    (await harness.run(
        async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: `${name}@example.com`, emailVerified: true, name, updatedAt: 0 }),
    )) as string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    state.duringEmbed = undefined;
    state.embedCalls = 0;
    state.text = "Alpha paragraph about the subject.\n\nBeta paragraph about the subject.";
    USER = await addUser("owner");
});

afterEach(() => {
    harness.close();
});

const actionCtx = () => {
    const run = (kind: "runMutation" | "runQuery") => async (reference: unknown, args: Record<string, unknown>) =>
        await harness.run(async (ctx: any) => await ctx[kind](FUNCTIONS[refOf(reference)], args));
    const ctx: any = {
        log: { event: vi.fn() },
        runAction: async (reference: unknown, args: Record<string, unknown>) => {
            expect(refOf(reference)).toBe(refOf(internal.knowledge.delete_embeddings.deleteEmbeddingsBatch));

            await (deleteEmbeddingsBatch as unknown as { handler: (context: unknown, input: unknown) => Promise<void> }).handler(ctx, args);
        },
        runMutation: run("runMutation"),
        runQuery: run("runQuery"),
        storage: {},
    };

    return ctx;
};

const ingest = async (knowledgeFileId: string): Promise<void> => {
    await (ingestFile as unknown as { handler: (context: unknown, input: unknown) => Promise<void> }).handler(actionCtx(), {
        knowledgeFileId,
        userId: USER,
    });
};

const newFile = async (extra: Record<string, unknown> = {}): Promise<string> =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("knowledgeFiles", {
                createdAt: Date.now(),
                mimeType: "text/plain",
                name: "notes.txt",
                size: 10,
                status: "pending",
                storageKey: "knowledge/notes",
                userId: USER,
                ...extra,
            }),
    )) as string;

/** A row as stored, without its id and creation time, and with no `undefined` members. */
const rowOf = async (fileId: string): Promise<Record<string, unknown> | null> => {
    const row = (await harness.run(async (ctx: any) => await ctx.db.get("knowledgeFiles", fileId))) as Record<string, unknown> | null;

    if (row === null) {
        return null;
    }

    const { _creationTime, _id, ...rest } = row;

    return Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
};

const all = async (table: string): Promise<Record<string, any>[]> => await harness.run(async (ctx: any) => await ctx.db.query(table).collect());

const chunkContents = async (): Promise<string[]> => {
    const chunks = await all("knowledgeChunks");

    return chunks.map((chunk) => chunk.content as string);
};

const scheduled = (): string[] => harness.scheduler.list().map((job) => job.functionPath as string);

const CONTENT = "Alpha paragraph about the subject.\n\nBeta paragraph about the subject.";

const STUCK = async (fileId: string): Promise<void> => {
    await harness.run(async (ctx: any) => await ctx.db.patch("knowledgeFiles", fileId, { updatedAt: Date.now() - STUCK_INGEST_MS - 1000 }));
};

const indexedRow = async (extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    return {
        chunkCount: 1,
        createdAt: expect.any(Number),
        error: "",
        ingestDigest: await ingestDigest(new TextEncoder().encode(CONTENT).buffer as ArrayBuffer, { headings: false, pages: false }),
        mimeType: "text/plain",
        name: "notes.txt",
        size: 10,
        status: "indexed",
        storageKey: "knowledge/notes",
        summary: "A summary.",
        updatedAt: expect.any(Number),
        userId: USER,
        ...extra,
    };
};

describe("a file with no job: ingest runs", () => {
    it("is indexed with exactly these fields, one chunk row and one vector", async () => {
        const fileId = await newFile();

        await ingest(fileId);

        expect(await rowOf(fileId)).toStrictEqual(await indexedRow());

        const chunks = await all("knowledgeChunks");
        const vectors = await all("embeddings_1024");

        expect(chunks).toHaveLength(1);
        expect(chunks[0]).toMatchObject({ chunkIndex: 0, content: CONTENT, fileId, userId: USER });
        expect(chunks[0]!.embeddingId).toBe(vectors[0]!._id);
        expect(vectors).toHaveLength(1);
        expect(vectors[0]).toMatchObject({ model: "bge-m3", table: "knowledgeChunks", userId: USER });
    });

    it("refuses a second run while the first holds the file", async () => {
        const fileId = await newFile();

        state.duringEmbed = async () => {
            await ingest(fileId);
        };
        await ingest(fileId);

        expect(state.embedCalls).toBe(1);
        expect(await chunkContents()).toStrictEqual([CONTENT]);
        expect(await rowOf(fileId)).toStrictEqual(await indexedRow());
    });

    it("lets a second run take over a stuck file, and the first run, finishing late, replaces what the second wrote", async () => {
        const fileId = await newFile();

        state.duringEmbed = async () => {
            await STUCK(fileId);
            await ingest(fileId);
        };
        await ingest(fileId);

        expect(state.embedCalls).toBe(2);
        expect(await chunkContents()).toStrictEqual([CONTENT]);
        expect(await rowOf(fileId)).toStrictEqual(await indexedRow());
        // The second run's vector is queued for deletion by the clear before the first run's save.
        expect(scheduled()).toStrictEqual([refOf(internal.knowledge.delete_embeddings.deleteEmbeddingsBatch)]);
    });

    it("is failed by the reaper when it stops moving, and a run still working brings it back to indexed", async () => {
        const fileId = await newFile();
        let reaped: unknown;
        let whileFailed: Record<string, unknown> | null = null;

        state.duringEmbed = async () => {
            await STUCK(fileId);
            reaped = await harness.run(async (ctx: any) => await ctx.runMutation(sweepKnowledgeFiles, {}));
            whileFailed = await rowOf(fileId);
        };
        await ingest(fileId);

        expect(reaped).toStrictEqual({ draining: false, reaped: 1 });
        expect(whileFailed).toMatchObject({ error: "Indexing did not finish. Remove the file and add it again.", status: "failed" });
        expect(await rowOf(fileId)).toStrictEqual(await indexedRow());
    });

    it.each(["failed", "indexed"])("takes every ingest write on a %s row", async (status) => {
        const fileId = await newFile({ status });

        await expect(harness.run(async (ctx: any) => await ctx.runMutation(claimFileIngest, { fileId }))).resolves.toBe(true);
        await expect(harness.run(async (ctx: any) => await ctx.runMutation(clearFileChunks, { fileId }))).resolves.toStrictEqual({ done: true });
        await expect(
            harness.run(async (ctx: any) => await ctx.runMutation(saveChunks, { chunks: [{ chunkIndex: 0, content: "x" }], fileId, userId: USER })),
        ).resolves.toBe(true);
        await expect(harness.run(async (ctx: any) => await ctx.runMutation(updateFileStatus, { fileId, status: "indexed" }))).resolves.toBe(true);
    });

    it.each([DELETING_STATUS, "gone"])("takes no ingest write on a %s row", async (status) => {
        const fileId = await newFile({ status });

        if (status === "gone") {
            await harness.run(async (ctx: any) => await ctx.db.delete("knowledgeFiles", fileId));
        }

        await expect(harness.run(async (ctx: any) => await ctx.runMutation(claimFileIngest, { fileId }))).resolves.toBe(false);
        await expect(
            harness.run(async (ctx: any) => await ctx.runMutation(saveChunks, { chunks: [{ chunkIndex: 0, content: "x" }], fileId, userId: USER })),
        ).resolves.toBe(false);
        await expect(harness.run(async (ctx: any) => await ctx.runMutation(updateFileStatus, { fileId, status: "indexed" }))).resolves.toBe(false);
        expect(await all("knowledgeChunks")).toStrictEqual([]);
    });
});

describe("a file with no job: removal", () => {
    const remove = async (fileId: string): Promise<unknown> => await signedIn(harness, USER).mutation(removeFile as never, { fileId } as never);

    it("is removed at once, its vectors and stored object queued for deletion and nothing else", async () => {
        const fileId = await newFile();

        await ingest(fileId);
        await remove(fileId);

        expect(await rowOf(fileId)).toBeNull();
        expect(await all("knowledgeChunks")).toStrictEqual([]);
        expect(scheduled()).toStrictEqual([
            refOf(internal.knowledge.delete_embeddings.deleteEmbeddingsBatch),
            refOf(internal.lib.storage_cleanup.deleteObjects),
        ]);
    });

    it("removed during an ingest, keeps nothing the run writes afterwards", async () => {
        const fileId = await newFile();

        state.duringEmbed = async () => {
            await remove(fileId);
        };
        await ingest(fileId);

        expect(await rowOf(fileId)).toBeNull();
        expect(await all("knowledgeChunks")).toStrictEqual([]);
        expect(await all("embeddings_1024")).toStrictEqual([]);
        expect(scheduled()).toStrictEqual([refOf(internal.lib.storage_cleanup.deleteObjects)]);
    });

    it("whose collection is deleted with its files during an ingest, is marked, keeps nothing and is drained", async () => {
        const collectionId = (await harness.run(
            async (ctx: any) => await ctx.db.insert("knowledgeCollections", { createdAt: 1, name: "Notes", updatedAt: 1, userId: USER }),
        )) as Id<"knowledgeCollections">;
        const fileId = await newFile({ collectionId });
        let marked: Record<string, unknown> | null = null;

        state.duringEmbed = async () => {
            await signedIn(harness, USER).mutation(deleteCollection as never, { collectionId, deleteFiles: true } as never);
            marked = await rowOf(fileId);
        };
        await ingest(fileId);

        expect(marked).toMatchObject({ status: DELETING_STATUS });
        expect(await rowOf(fileId)).toStrictEqual(marked);
        expect(await all("knowledgeChunks")).toStrictEqual([]);
        expect(await all("embeddings_1024")).toStrictEqual([]);
        expect(scheduled()).toStrictEqual([refOf(internal.knowledge.housekeeping.drainDeletingFiles)]);

        await harness.run(async (ctx: any) => await ctx.runMutation(drainDeletingFiles, {}));

        expect(await rowOf(fileId)).toBeNull();
        expect(scheduled()).toStrictEqual([refOf(internal.knowledge.housekeeping.drainDeletingFiles), refOf(internal.lib.storage_cleanup.deleteObjects)]);
    });

    it("moved into a collection during an ingest, keeps its place and is indexed", async () => {
        const collectionId = (await harness.run(
            async (ctx: any) => await ctx.db.insert("knowledgeCollections", { createdAt: 1, name: "Notes", updatedAt: 1, userId: USER }),
        )) as Id<"knowledgeCollections">;
        const fileId = await newFile();

        state.duringEmbed = async () => {
            await signedIn(harness, USER).mutation(setFileCollection as never, { collectionId, fileIds: [fileId] } as never);
        };
        await ingest(fileId);

        expect(await rowOf(fileId)).toStrictEqual(await indexedRow({ collectionId }));
    });
});

describe("a file with no job: erasure", () => {
    const erase = async (): Promise<unknown> => await harness.run(async (ctx: any) => await eraseKnowledgeForUser(ctx, USER));

    it("removes the owner's file, chunks, vectors and object, and leaves another person's", async () => {
        const fileId = await newFile();
        const other = await addUser("other");
        const theirs = await newFile({ storageKey: `knowledge/${other}`, userId: other });

        await ingest(fileId);

        await expect(erase()).resolves.toStrictEqual({ hasMore: false });
        expect(await rowOf(fileId)).toBeNull();
        expect(await rowOf(theirs)).not.toBeNull();
        expect(await all("knowledgeChunks")).toStrictEqual([]);
        expect(await all("embeddings_1024")).toStrictEqual([]);
        expect(scheduled()).toStrictEqual([refOf(internal.lib.storage_cleanup.deleteObjects)]);
    });

    it("during an ingest, keeps nothing the run writes afterwards", async () => {
        const fileId = await newFile();

        state.duringEmbed = async () => {
            await erase();
        };
        await ingest(fileId);

        expect(await rowOf(fileId)).toBeNull();
        expect(await all("knowledgeChunks")).toStrictEqual([]);
        expect(await all("embeddings_1024")).toStrictEqual([]);
    });
});

describe("a file with no job: the row an import inserts", () => {
    it("is pending with these fields, and queued for the parser", async () => {
        const [fileId] = (await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(insertStoredDocuments, {
                    documents: [{ mimeType: "text/plain", name: "notes.txt", size: 10, storageKey: "knowledge/notes" }],
                    tier: "free",
                    userId: USER,
                }),
        )) as string[];

        expect(await rowOf(fileId!)).toStrictEqual({
            createdAt: expect.any(Number),
            mimeType: "text/plain",
            name: "notes.txt",
            size: 10,
            status: "pending",
            storageKey: "knowledge/notes",
            userId: USER,
        });
        expect(
            harness.scheduler.list().map((job) => {
                return { args: job.args, path: job.functionPath };
            }),
        ).toStrictEqual([{ args: { knowledgeFileId: fileId, userId: USER }, path: refOf(internal.knowledge.ingest.ingestFile) }]);
    });
});
