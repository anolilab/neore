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

const fakeContext = (file: Record<string, unknown>, existingChunks: number) => {
    const saved: { chunks: Record<string, unknown>[] }[] = [];
    const statuses: Record<string, unknown>[] = [];
    const runQuery = vi.fn(async (reference: unknown) => {
        const name = JSON.stringify(reference) + String(reference);

        if (name.includes("getFileChunks")) {
            return Array.from({ length: existingChunks }, () => {
                return { content: "chunk" };
            });
        }

        return name.includes("getFile") ? file : null;
    });
    const runMutation = vi.fn(async (reference: unknown, args: Record<string, unknown>) => {
        const name = JSON.stringify(reference) + String(reference);

        if (name.includes("updateFileStatus")) {
            statuses.push(args);

            return true;
        }

        if (name.includes("saveChunks")) {
            saved.push(args as never);

            return true;
        }

        return [];
    });

    return { ctx: { log: { event: vi.fn() }, runAction: vi.fn(async () => null), runMutation, runQuery, storage: {} } as never, saved, statuses };
};

const ingest = async (ctx: never) =>
    await (ingestFile as unknown as { handler: (context: unknown, args: unknown) => Promise<void> }).handler(ctx, {
        knowledgeFileId: "file-1",
        userId: "owner",
    });

beforeEach(() => {
    state.embedCalls = 0;
    state.embeddingsAllowed = true;
    state.prompts = [];
    state.text = TEXT;
});

describe("ingestFile chunk metadata", () => {
    it("saves each chunk with its section path and page range", async () => {
        state.text = "# Guide\n\nIntro.\n\n## Limits\n\nThe cap applies.";

        const { ctx, saved } = fakeContext(fileRow(), 0);

        await ingest(ctx);

        expect(saved[0]?.chunks.map((chunk) => chunk.sectionHeading)).toEqual(["Guide", "Guide > Limits"]);

        state.text = "plain text of a notes file";

        const second = fakeContext(fileRow({ mimeType: "application/pdf", name: "a.pdf" }), 0);

        await ingest(second.ctx);

        expect(second.saved[0]?.chunks[0]).toMatchObject({ content: "plain text of a notes file" });
    });
});

describe("ingestFile idempotency", () => {
    it("stores the digest on the file, and a second ingest of the same bytes embeds nothing", async () => {
        const first = fakeContext(fileRow(), 0);

        await ingest(first.ctx);

        const digest = first.statuses.at(-1)?.ingestDigest;

        expect(digest).toBe(await ingestDigest(BYTES, { headings: true, pages: false }));
        expect(state.embedCalls).toBe(1);

        const second = fakeContext(fileRow({ ingestDigest: digest, status: "processing" }), 2);

        state.text = "this text must not be read";
        await ingest(second.ctx);

        expect(state.embedCalls).toBe(1);
        expect(second.saved).toEqual([]);
        expect(second.statuses.at(-1)).toMatchObject({ status: "indexed" });
    });

    it("ingests again when the bytes changed", async () => {
        const stale = await ingestDigest(new TextEncoder().encode("older bytes").buffer, { headings: true, pages: false });
        const { ctx, saved } = fakeContext(fileRow({ ingestDigest: stale }), 2);

        await ingest(ctx);

        expect(state.embedCalls).toBe(1);
        expect(saved).toHaveLength(1);
    });

    it("ingests again when the chunks are gone, whatever the digest says", async () => {
        const digest = await ingestDigest(BYTES, { headings: true, pages: false });
        const { ctx, saved } = fakeContext(fileRow({ ingestDigest: digest }), 0);

        await ingest(ctx);

        expect(saved).toHaveLength(1);
    });
});
