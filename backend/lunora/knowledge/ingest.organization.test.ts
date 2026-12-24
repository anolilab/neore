/**
 * A file in a collection shared with an organization is held to that organization's model lists when it is ingested and summarised:
 * its text goes to the embedding model and to a summary model only as far as the organization's policy allows, and a policy that cannot
 * be read fails the file instead of sending it. A file that is the person's own reads no collection and no policy.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Id } from "../_generated/dataModel";

import { PERSONAL_SPACE } from "../chat/lib/policy-space";
import { ingestFile } from "./ingest";
import { knowledgeFileSpace } from "./file-space";
import { resummarizeFile, summarizeCollection } from "./summarize";

const state = vi.hoisted(() => {
    return {
        embedCalls: 0,
        embeddingsAllowed: true as boolean | Error,
        prompts: [] as string[],
        rulesSpaces: [] as unknown[],
    };
});

vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async (_ctx: unknown, _userId: string, space: { organizationId: string | null }) => {
            state.rulesSpaces.push(space);

            return {};
        },
    };
});
vi.mock("../chat/lib/embedding-policy", () => {
    return {
        organizationAllowsEmbeddingsOrThrow: async () => {
            if (state.embeddingsAllowed instanceof Error) {
                throw state.embeddingsAllowed;
            }

            return state.embeddingsAllowed;
        },
    };
});
vi.mock("../chat/lib/gateway-embedding-model", () => {
    return {
        createGatewayEmbeddingModel: () => {
            return {};
        },
        embeddingModelAllowed: () => true,
    };
});
vi.mock("../agent/client/search", () => {
    return {
        embedMany: async () => {
            state.embedCalls += 1;

            return { embeddings: [[0.1, 0.2]] };
        },
    };
});
vi.mock("../agent/vector/tables", () => {
    return { validateVectorDimension: () => undefined };
});
vi.mock("ai", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("ai")>()),
        generateText: async (options: { prompt: string }) => {
            state.prompts.push(options.prompt);

            return { output: { documentType: "other", mainTopics: [], overview: "o", summary: "s", topics: [], totalFiles: 1 }, usage: {} };
        },
    };
});
vi.mock("../lib/utility-model", () => {
    return {
        getUtilityModel: async () => {
            return {};
        },
    };
});
vi.mock("../chat/lib/sensitive-terms-read", () => {
    return { withUserSensitiveTerms: async (_ctx: unknown, _userId: string, model: unknown) => model };
});
vi.mock("../lib/services", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/services")>()), gatewayFetch: () => vi.fn() };
});
vi.mock("../lib/storage-read", () => {
    return {
        readStoredObject: async () => {
            return { bytes: new TextEncoder().encode("hello world").buffer };
        },
    };
});
vi.mock("./sources", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./sources")>()), documentToText: async () => "hello world, some text to chunk" };
});

const OWNER = "owner";
const COLLECTION = "collection-1" as Id<"knowledgeCollections">;

interface FileRow {
    _id: string;
    collectionId?: Id<"knowledgeCollections">;
    mimeType: string;
    name: string;
    organizationId?: string;
    size: number;
    status: string;
    storageKey: string;
    userId: string;
}

const fileRow = (extra: Partial<FileRow> = {}): FileRow => {
    return { _id: "file-1", mimeType: "text/plain", name: "notes.txt", size: 10, status: "indexed", storageKey: "knowledge/notes", userId: OWNER, ...extra };
};

/** A ctx that answers the file and collection reads, and records the writes. */
const fakeContext = (options: { collectionOrganization?: Error | string | null; file: FileRow; others?: FileRow[] }) => {
    const collectionReads: unknown[] = [];
    const statuses: unknown[] = [];
    const runQuery = vi.fn(async (reference: unknown, args: { collectionId?: string; fileId?: string }) => {
        const name = JSON.stringify(reference) + String(reference);

        if (name.includes("getCollectionOrganization")) {
            collectionReads.push(args);

            if (options.collectionOrganization instanceof Error) {
                throw options.collectionOrganization;
            }

            return options.collectionOrganization ?? null;
        }

        if (name.includes("getIndexedFileIds")) {
            return [options.file, ...(options.others ?? [])].map((row) => row._id);
        }

        if (name.includes("getFileChunks")) {
            return [{ content: "chunk" }];
        }

        if (name.includes("getFile")) {
            return [options.file, ...(options.others ?? [])].find((row) => row._id === args.fileId) ?? null;
        }

        return null;
    });
    const runMutation = vi.fn(async (reference: unknown, args: unknown) => {
        const name = JSON.stringify(reference) + String(reference);

        if (name.includes("updateFileStatus")) {
            statuses.push(args);

            return true;
        }

        return name.includes("saveChunks") ? true : [];
    });
    const runAction = vi.fn(async () => null);

    return {
        collectionReads,
        ctx: { log: { event: vi.fn() }, runAction, runMutation, runQuery, storage: {} } as never,
        statuses,
    };
};

const ingest = async (ctx: never) =>
    await (ingestFile as unknown as { handler: (context: unknown, args: unknown) => Promise<void> }).handler(ctx, { knowledgeFileId: "file-1", userId: OWNER });

beforeEach(() => {
    state.embedCalls = 0;
    state.embeddingsAllowed = true;
    state.prompts = [];
    state.rulesSpaces = [];
});

describe("knowledgeFileSpace", () => {
    it("is the person's own space for a file in no collection, reading nothing", async () => {
        const { collectionReads, ctx } = fakeContext({ file: fileRow() });

        await expect(knowledgeFileSpace(ctx, fileRow())).resolves.toBe(PERSONAL_SPACE);
        expect(collectionReads).toEqual([]);
    });

    it("is the person's own space for a file in a collection that is not shared", async () => {
        const { collectionReads, ctx } = fakeContext({ collectionOrganization: null, file: fileRow({ collectionId: COLLECTION }) });

        await expect(knowledgeFileSpace(ctx, fileRow({ collectionId: COLLECTION }))).resolves.toBe(PERSONAL_SPACE);
        expect(collectionReads).toEqual([{ collectionId: COLLECTION }]);
    });

    it("is the organization's space, judged by the owner's membership, for a file in a shared collection", async () => {
        const { ctx } = fakeContext({ collectionOrganization: "org-1", file: fileRow({ collectionId: COLLECTION }) });

        await expect(knowledgeFileSpace(ctx, fileRow({ collectionId: COLLECTION }))).resolves.toEqual({ organizationId: "org-1", policyUserId: OWNER });
    });

    it("refuses a collection that cannot be read, never reading it as personal", async () => {
        const { ctx } = fakeContext({ collectionOrganization: new Error("down"), file: fileRow({ collectionId: COLLECTION }) });

        await expect(knowledgeFileSpace(ctx, fileRow({ collectionId: COLLECTION }))).rejects.toMatchObject({ name: "OrganizationModelPolicyError" });
    });
});

describe("ingestFile", () => {
    it("embeds and summarises a file in a shared collection under the organization's space", async () => {
        const { ctx, statuses } = fakeContext({ collectionOrganization: "org-1", file: fileRow({ collectionId: COLLECTION, status: "processing" }) });

        await ingest(ctx);

        expect(state.embedCalls).toBe(1);
        expect(state.rulesSpaces).toEqual([
            { organizationId: "org-1", policyUserId: OWNER },
            { organizationId: "org-1", policyUserId: OWNER },
        ]);
        expect(statuses.at(-1)).toMatchObject({ status: "indexed" });
    });

    it("saves the chunks with no vector when the organization allows no embedding model", async () => {
        state.embeddingsAllowed = false;

        const { ctx, statuses } = fakeContext({ collectionOrganization: "org-1", file: fileRow({ collectionId: COLLECTION, status: "processing" }) });

        await ingest(ctx);

        expect(state.embedCalls).toBe(0);
        expect(statuses.at(-1)).toMatchObject({ status: "indexed" });
    });

    it("fails the file, to be tried again, when the organization's policy cannot be read", async () => {
        state.embeddingsAllowed = new Error("policy unreadable");

        const { ctx, statuses } = fakeContext({ collectionOrganization: "org-1", file: fileRow({ collectionId: COLLECTION, status: "processing" }) });
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await ingest(ctx);
        error.mockRestore();

        expect(state.embedCalls).toBe(0);
        expect(statuses.at(-1)).toMatchObject({ error: "policy unreadable", status: "failed" });
    });

    it("fails the file when its collection cannot be read, sending nothing to a model", async () => {
        const { ctx, statuses } = fakeContext({ collectionOrganization: new Error("down"), file: fileRow({ collectionId: COLLECTION, status: "processing" }) });
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await ingest(ctx);
        error.mockRestore();

        expect(state.embedCalls).toBe(0);
        expect(state.rulesSpaces).toEqual([]);
        expect(statuses.at(-1)).toMatchObject({ status: "failed" });
    });

    it("reads no collection and no policy for the person's own file", async () => {
        const { collectionReads, ctx, statuses } = fakeContext({ file: fileRow({ status: "processing" }) });

        await ingest(ctx);

        expect(collectionReads).toEqual([]);
        expect(state.rulesSpaces).toEqual([PERSONAL_SPACE, PERSONAL_SPACE]);
        expect(state.embedCalls).toBe(1);
        expect(statuses.at(-1)).toMatchObject({ status: "indexed" });
    });
});

describe("summaries", () => {
    it("re-summarises a file in a shared collection under the organization's space", async () => {
        const { ctx } = fakeContext({ collectionOrganization: "org-1", file: fileRow({ collectionId: COLLECTION }) });

        await (resummarizeFile as unknown as { handler: (context: unknown, args: unknown) => Promise<unknown> }).handler(ctx, { knowledgeFileId: "file-1" });

        expect(state.rulesSpaces).toEqual([{ organizationId: "org-1", policyUserId: OWNER }]);
    });

    it("answers with an error and sends nothing when the collection cannot be read", async () => {
        const { ctx } = fakeContext({ collectionOrganization: new Error("down"), file: fileRow({ collectionId: COLLECTION }) });

        await expect(
            (resummarizeFile as unknown as { handler: (context: unknown, args: unknown) => Promise<unknown> }).handler(ctx, { knowledgeFileId: "file-1" }),
        ).resolves.toMatchObject({ success: false });
        expect(state.rulesSpaces).toEqual([]);
    });

    it("leaves the files of a shared collection out of the knowledge base overview", async () => {
        const shared = fileRow({ _id: "shared", collectionId: COLLECTION, name: "org-secret.txt" });
        const own = fileRow({ _id: "own", name: "mine.txt" });
        const { ctx } = fakeContext({ collectionOrganization: "org-1", file: shared, others: [own] });

        await (summarizeCollection as unknown as { handler: (context: unknown, args: unknown) => Promise<unknown> }).handler(ctx, { userId: OWNER });

        expect(state.prompts).toHaveLength(1);
        expect(state.prompts[0]).toContain("mine.txt");
        expect(state.prompts[0]).not.toContain("org-secret.txt");
    });

    it("reports no files when every file is in a shared collection, sending nothing", async () => {
        const { ctx } = fakeContext({ collectionOrganization: "org-1", file: fileRow({ collectionId: COLLECTION }) });
        const result = await (summarizeCollection as unknown as { handler: (context: unknown, args: unknown) => Promise<unknown> }).handler(ctx, {
            userId: OWNER,
        });

        expect(result).toEqual({ fileCount: 0, summary: "No indexed knowledge base files." });
        expect(state.rulesSpaces).toEqual([]);
    });
});
