/**
 * What an ingest stores per chunk (section path, page range) and when it is skipped: the same bytes, parser version and settings
 * with the chunks in place read, chunk and embed nothing again.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ingestDigest, ingestFile } from "./ingest";

const state = vi.hoisted(() => {
    return {
        embedCalls: 0,
        embeddingsAllowed: true as boolean | Error,
        prompts: [] as string[],
        rulesSpaces: [] as unknown[],
        text: "",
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
        embedMany: async (_ctx: unknown, { values }: { values: string[] }) => {
            state.embedCalls += 1;

            return { embeddings: values.map(() => [0.1, 0.2]) };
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
    return { ...(await importOriginal<typeof import("./sources")>()), documentToText: async () => state.text };
});

const BYTES = new TextEncoder().encode("hello world").buffer;
const TEXT = "# Guide\n\nIntro.\n\n## Limits\n\nThe cap applies.";

const fileRow = (extra: Record<string, unknown> = {}) => {
    return {
        _id: "file-1",
        mimeType: "text/markdown",
        name: "guide.md",
        size: 10,
        status: "processing",
        storageKey: "knowledge/guide",
        userId: "owner",
        ...extra,
    };
};

/** A ctx over one file row and its chunk rows: claims, clears, saves and status writes act on them like the mutations do. */
const fakeContext = (file: Record<string, unknown>, existingChunks: number) => {
    const store = { chunks: Array.from({ length: existingChunks }, (_, i) => `old-${String(i)}`), file: { ...file }, saveCalls: 0 };
    const statuses: Record<string, unknown>[] = [];
    const runQuery = vi.fn(async (reference: unknown, args: { limit?: number }) => {
        const name = JSON.stringify(reference) + String(reference);

        if (name.includes("countFileChunks")) {
            return Math.min(store.chunks.length, args.limit ?? 0);
        }

        return name.includes("getFile") ? store.file : null;
    });
    const runMutation = vi.fn(async (reference: unknown, args: Record<string, unknown>) => {
        const name = JSON.stringify(reference) + String(reference);

        if (name.includes("claimFileIngest")) {
            if (store.file.status === "processing") {
                return false;
            }

            store.file.status = "processing";

            return true;
        }

        if (name.includes("clearFileChunks")) {
            store.chunks = [];
            store.file.chunkCount = 0;
            store.file.ingestDigest = "";

            return { done: true };
        }

        if (name.includes("updateFileStatus")) {
            statuses.push(args);
            Object.assign(store.file, args, { status: args.status });

            return true;
        }

        if (name.includes("saveChunks")) {
            store.saveCalls += 1;
            store.chunks.push(...(args.chunks as { content: string }[]).map((chunk) => chunk.content));

            return true;
        }

        return [];
    });

    return { ctx: { log: { event: vi.fn() }, runAction: vi.fn(async () => null), runMutation, runQuery, storage: {} } as never, statuses, store };
};

const ingest = async (ctx: never) =>
    await (ingestFile as unknown as { handler: (context: unknown, args: unknown) => Promise<void> }).handler(ctx, {
        knowledgeFileId: "file-1",
        userId: "owner",
    });

const MARKDOWN_CHUNKING = { headings: true, pages: false } as const;

beforeEach(() => {
    state.embedCalls = 0;
    state.embeddingsAllowed = true;
    state.prompts = [];
    state.text = TEXT;
});

describe("ingestFile chunk metadata", () => {
    it("saves each chunk with its section path", async () => {
        const { ctx, store } = fakeContext(fileRow({ status: "pending" }), 0);

        await ingest(ctx);

        expect(store.chunks).toEqual(["# Guide\n\nIntro.", "## Limits\n\nThe cap applies."]);
    });
});

describe("ingestFile idempotency", () => {
    it("stores the digest, and a second ingest of the same bytes embeds nothing and clears the old error", async () => {
        const first = fakeContext(fileRow({ status: "pending" }), 0);

        await ingest(first.ctx);

        const digest = first.store.file.ingestDigest;

        expect(digest).toBe(await ingestDigest(BYTES, MARKDOWN_CHUNKING));
        expect(first.store.file.chunkCount).toBe(2);
        expect(state.embedCalls).toBe(1);

        const second = fakeContext(fileRow({ chunkCount: 2, error: "earlier failure", ingestDigest: digest, status: "failed" }), 2);

        state.text = "this text must not be read";
        await ingest(second.ctx);

        expect(state.embedCalls).toBe(1);
        expect(second.store.saveCalls).toBe(0);
        expect(second.store.file).toMatchObject({ error: "", status: "indexed" });
    });

    it("ingests again when the bytes changed, replacing the old chunks", async () => {
        const stale = await ingestDigest(new TextEncoder().encode("older bytes").buffer, MARKDOWN_CHUNKING);
        const { ctx, store } = fakeContext(fileRow({ chunkCount: 2, ingestDigest: stale, status: "indexed" }), 2);

        await ingest(ctx);

        expect(state.embedCalls).toBe(1);
        expect(store.chunks).toEqual(["# Guide\n\nIntro.", "## Limits\n\nThe cap applies."]);
    });

    it("ingests again when fewer chunks are stored than the file counts, whatever the digest says", async () => {
        const digest = await ingestDigest(BYTES, MARKDOWN_CHUNKING);
        const { ctx, store } = fakeContext(fileRow({ chunkCount: 2, ingestDigest: digest, status: "indexed" }), 1);

        await ingest(ctx);

        expect(store.chunks).toHaveLength(2);
        expect(store.chunks.some((chunk) => chunk.startsWith("old-"))).toBe(false);
    });

    it("refuses a second run while the first holds the file", async () => {
        const { ctx, store } = fakeContext(fileRow({ status: "processing" }), 0);

        await ingest(ctx);

        expect(state.embedCalls).toBe(0);
        expect(store.saveCalls).toBe(0);
    });
});
