/**
 * What a person is told when a chat attachment cannot be read, and where its text goes: a parser answer becomes a reason and a
 * worded message (never the parser's own JSON), one retry covers a parser that was away, and text past a row's preview is stored whole
 * in R2 and read back whole by every reader, then deleted with the file.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { EXTRACTED_TEXT_PREVIEW_BYTES, MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES, extractedTextKeyFor, readExtractedText } from "../lib/extracted-text";
import { EXTRACTION_MESSAGES, type ExtractionReason } from "../lib/extraction-reason";
import schema from "../schema";
import { getFile } from "./client/files";
import { deleteStoredObjects } from "./client/object-deletes";
import { EXTRACTION_RETRY_DELAY_MS, extractDocumentText } from "./extraction";
import { addFile, deleteFiles } from "./files";

const registry = vi.hoisted(() => new Map<string, unknown>());
const mocks = vi.hoisted(() => {
    return { extractDocument: vi.fn() };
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
vi.mock("../lib/services", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/services")>()), isServiceBound: () => true, serviceFetch: () => vi.fn() };
});

const OWNER = "user-owner";
const LEAKED_WORDING = /xberg|pdfium|[{}]|Parser returned/u;
const HASH = "a".repeat(64);
// The old shared form of a key, which needs no upload record to be stored (`lib/chat-file-key.ts`).
const SOURCE_KEY = `agent-files/${HASH}`;

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let objects: Map<string, Uint8Array>;
let fileId: string;

/** An in-memory bucket as `ctx.storage` offers it to an action. */
const storage = () => {
    return {
        delete: vi.fn(async (key: string) => {
            objects.delete(key);
        }),
        download: vi.fn(async (key: string) => {
            const bytes = objects.get(key);

            return bytes ? { body: new Response(bytes).body, size: bytes.byteLength } : null;
        }),
        getSignedUrl: async (key: string) => `https://signed.example/${key}`,
        store: vi.fn(async (key: string, value: Uint8Array) => {
            objects.set(key, value);
        }),
    };
};

let bucket: ReturnType<typeof storage>;

const actionContext = () => {
    return {
        runMutation: async (reference: unknown, args: unknown) => await harness.run(async (ctx: any) => await ctx.runMutation(reference, args)),
        runQuery: async (reference: unknown, args: unknown) => await harness.run(async (ctx: any) => await ctx.runQuery(reference, args)),
        storage: bucket,
    };
};

const row = async () => (await harness.run(async (ctx: any) => await ctx.db.chatFiles.findFirst({ where: { _id: fileId } }))) as Record<string, any> | null;

const extract = async (mediaType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document") => {
    const done = (extractDocumentText as any).handler(actionContext(), { fileId, mediaType, storageId: SOURCE_KEY });

    // The retry waits; fake timers move it along without a real wait.
    await vi.advanceTimersByTimeAsync(EXTRACTION_RETRY_DELAY_MS + 1);
    await done;
};

const parsed = (content: string) => {
    return { data: { content, tables: [] }, error: undefined, response: { ok: true, status: 200 } };
};
const refused = (status: number, error: unknown) => {
    return { data: undefined, error, response: { ok: false, status } };
};

/** Characters that take two UTF-8 bytes, so a cut at a byte count lands inside one. */
const twoByte = (bytes: number) => "é".repeat(bytes / 2);

beforeAll(async () => {
    registerModule(registry, "agent_files", await import("./files"));
    registerModule(registry, "lib_storage_cleanup", await import("../lib/storage-cleanup"));
});

beforeEach(async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date", "setTimeout"] });
    mocks.extractDocument.mockReset();
    harness = lunoraTest(schema as never);
    objects = new Map([[SOURCE_KEY, new Uint8Array([1, 2, 3])]]);
    bucket = storage();
    fileId = (
        (await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(addFile, {
                    filename: "plan.docx",
                    hash: HASH,
                    mediaType: "application/octet-stream",
                    storageId: SOURCE_KEY,
                    userId: OWNER,
                }),
        )) as { fileId: string }
    ).fileId;
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("a failed extraction", () => {
    const cases: [string, ReturnType<typeof refused>, ExtractionReason][] = [
        ["413", refused(413, { error: "Document too large", maxBytes: 26_214_400 }), "too_large"],
        ["415", refused(415, { error: "Unsupported format" }), "unsupported"],
        ["422 with no_text", refused(422, { error: "No text in this document", reason: "no_text" }), "no_text"],
        ["422 with no_text on a scan", refused(422, { error: "No text in this document", reason: "no_text", scanned: true }), "scanned"],
        ["422", refused(422, { error: "Could not parse this document" }), "unreadable"],
        ["500 naming an unsupported format (the parser today)", refused(500, { details: "Unsupported format", error: "Extraction failed" }), "unsupported"],
        [
            "500 naming an unparsable document (the parser today)",
            refused(500, { details: "Could not parse this document", error: "Extraction failed" }),
            "unreadable",
        ],
    ];

    it.each(cases)("maps a %s to a reason and a worded message, with no retry", async (_name, answer, reason) => {
        mocks.extractDocument.mockResolvedValue(answer);

        await extract();

        expect(await row()).toMatchObject({ extractionError: EXTRACTION_MESSAGES[reason], extractionReason: reason, extractionStatus: "failed" });
        expect(mocks.extractDocument).toHaveBeenCalledOnce();
    });

    it("never stores the parser's own wording", async () => {
        mocks.extractDocument.mockResolvedValue(refused(422, { details: "xberg: pdfium error 4", error: "Could not parse this document" }));

        await extract();

        const { extractionError } = (await row())!;

        expect(extractionError).not.toMatch(LEAKED_WORDING);
    });

    it("is a timeout when the request is aborted, and is not retried", async () => {
        mocks.extractDocument.mockRejectedValue(new DOMException("The operation timed out", "TimeoutError"));

        await extract();

        expect(await row()).toMatchObject({ extractionReason: "timeout", extractionStatus: "failed" });
        expect(mocks.extractDocument).toHaveBeenCalledOnce();
    });

    it("is a timeout when the client returns the abort as an error with no response, which is how it reports one", async () => {
        mocks.extractDocument.mockResolvedValue({ data: undefined, error: new DOMException("The operation timed out", "TimeoutError"), response: undefined });

        await extract();

        expect(await row()).toMatchObject({ extractionReason: "timeout", extractionStatus: "failed" });
        expect(mocks.extractDocument).toHaveBeenCalledOnce();
    });

    it("retries once after a pause on a 5xx and reports the parser as unavailable when it fails again", async () => {
        mocks.extractDocument.mockResolvedValue(refused(503, { error: "down" }));

        const started = Date.now();
        const done = (extractDocumentText as any).handler(actionContext(), { fileId, mediaType: "application/pdf", storageId: SOURCE_KEY });

        await vi.advanceTimersByTimeAsync(EXTRACTION_RETRY_DELAY_MS - 1);
        expect(mocks.extractDocument).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(2);
        await done;

        expect(Date.now() - started).toBeGreaterThanOrEqual(EXTRACTION_RETRY_DELAY_MS);
        expect(mocks.extractDocument).toHaveBeenCalledTimes(2);
        expect(await row()).toMatchObject({ extractionReason: "unavailable", extractionStatus: "failed" });
    });

    it("retries once when the parser gave no response, and keeps the text of a retry that works", async () => {
        mocks.extractDocument.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(parsed("hello"));

        await extract();

        expect(mocks.extractDocument).toHaveBeenCalledTimes(2);
        expect(await row()).toMatchObject({ extractedText: "hello", extractionStatus: "completed" });
    });

    it("is no_text when the document has nothing but whitespace", async () => {
        mocks.extractDocument.mockResolvedValue(parsed("  \n "));

        await extract();

        expect(await row()).toMatchObject({ extractionReason: "no_text", extractionStatus: "failed" });
    });

    it("is too_large when the stored file is over the cap", async () => {
        objects.set(SOURCE_KEY, new Uint8Array(26 * 1024 * 1024));

        await extract();

        expect(await row()).toMatchObject({ extractionReason: "too_large", extractionStatus: "failed" });
        expect(mocks.extractDocument).not.toHaveBeenCalled();
    });
});

describe("extracted text past the row's preview", () => {
    it("keeps the first 256 KB in the row, cut on a character, and the whole text in R2", async () => {
        const text = twoByte(EXTRACTED_TEXT_PREVIEW_BYTES) + twoByte(EXTRACTED_TEXT_PREVIEW_BYTES * 2);

        mocks.extractDocument.mockResolvedValue(parsed(`é${text}`));

        await extract();

        const stored = (await row())!;

        // `é` first shifts the cut off a character boundary: the preview ends one byte early rather than inside one.
        expect(new TextEncoder().encode(stored.extractedText).byteLength).toBe(EXTRACTED_TEXT_PREVIEW_BYTES);
        expect(stored.extractedText).not.toContain("\u{FFFD}");
        expect(stored).toMatchObject({ extractedChars: text.length + 1, extractedTextKey: extractedTextKeyFor(fileId), extractionStatus: "completed" });
        expect(new TextDecoder().decode(objects.get(extractedTextKeyFor(fileId)))).toBe(`é${text}`);
    });

    it("keeps a text that fits the row in the row", async () => {
        mocks.extractDocument.mockResolvedValue(parsed("short"));

        await extract();

        expect(await row()).toMatchObject({ extractedChars: 5, extractedText: "short" });
        expect((await row())!.extractedTextKey).toBeUndefined();
        expect(bucket.store).not.toHaveBeenCalled();
    });

    it("is read whole by the readers, from R2", async () => {
        const text = "x".repeat(EXTRACTED_TEXT_PREVIEW_BYTES * 3);

        mocks.extractDocument.mockResolvedValue(parsed(text));
        await extract();

        const { extractedText } = await getFile({ ...actionContext(), storage: bucket } as never, fileId, { userId: OWNER });

        expect(extractedText).toBe(text);
    });

    it("is not handed to a message when it is too long for the message's row, so the file goes as itself", async () => {
        mocks.extractDocument.mockResolvedValue(parsed("x".repeat(MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES + 1)));
        await extract();

        const { extractedText, filePart } = await getFile({ ...actionContext(), storage: bucket } as never, fileId, { userId: OWNER });

        expect(extractedText).toBeUndefined();
        expect(filePart).toBeDefined();
    });

    it("falls back to the preview when the object cannot be read", async () => {
        const text = "y".repeat(EXTRACTED_TEXT_PREVIEW_BYTES * 2);

        mocks.extractDocument.mockResolvedValue(parsed(text));
        await extract();
        objects.delete(extractedTextKeyFor(fileId));

        const stored = (await row())!;

        vi.spyOn(console, "error").mockImplementation(() => undefined);

        expect(await readExtractedText({ storage: bucket }, stored)).toBe(stored.extractedText);
    });

    it("takes the object back when the file was deleted while its text was read", async () => {
        mocks.extractDocument.mockImplementation(async () => {
            await harness.run(async (ctx: any) => await ctx.runMutation(deleteFiles, { fileIds: [fileId], force: true }));

            return parsed("z".repeat(EXTRACTED_TEXT_PREVIEW_BYTES * 2));
        });

        await extract();

        expect(objects.has(extractedTextKeyFor(fileId))).toBe(false);
    });

    it("drops an older object when a new extraction fits the row", async () => {
        mocks.extractDocument.mockResolvedValueOnce(parsed("w".repeat(EXTRACTED_TEXT_PREVIEW_BYTES * 2)));
        await extract();
        mocks.extractDocument.mockResolvedValueOnce(parsed("now short"));
        await extract();

        expect(await row()).toMatchObject({ extractedText: "now short" });
        expect((await row())!.extractedTextKey).toBeUndefined();

        const deletes = (await harness.run(async (ctx: any) => await ctx.db.chatFileObjectDeletes.findMany({ where: {} }))) as {
            page: { storageId: string }[];
        };

        expect(deletes.page.map((record) => record.storageId)).toContain(extractedTextKeyFor(fileId));
    });
});

describe("deleting a file", () => {
    const saveLargeText = async () => {
        mocks.extractDocument.mockResolvedValue(parsed("q".repeat(EXTRACTED_TEXT_PREVIEW_BYTES * 2)));
        await extract();
    };

    const runRecordedDeletes = async (deleteIds: string[]) => await deleteStoredObjects(actionContext() as never, deleteIds as never);

    it("records the extracted text object with the file's own, and deletes both", async () => {
        await saveLargeText();

        await harness.run(async (ctx: any) => await ctx.runMutation(deleteFiles, { fileIds: [fileId], force: true }));

        const { page } = (await harness.run(async (ctx: any) => await ctx.db.chatFileObjectDeletes.findMany({ where: {} }))) as {
            page: { _id: string; storageId: string }[];
        };

        expect(new Set(page.map((record) => record.storageId))).toEqual(new Set([extractedTextKeyFor(fileId), SOURCE_KEY]));

        await runRecordedDeletes(page.map((record) => record._id));

        expect(objects.has(extractedTextKeyFor(fileId))).toBe(false);
        expect(objects.has(SOURCE_KEY)).toBe(false);
    });

    it("takes the text object along when erasure releases the account's grants and the sweep collects the file", async () => {
        const { eraseChatFileAccessForUser } = await import("./gdpr");
        const { deleteUnusedFiles } = await import("../crons");

        registerModule(registry, "crons", await import("../crons"));
        registerModule(registry, "agent_files", await import("./files"));
        await saveLargeText();

        await harness.run(async (ctx: any) => await eraseChatFileAccessForUser(ctx, OWNER));
        vi.setSystemTime(Date.now() + 3 * 24 * 60 * 60 * 1000);
        await harness.run(async (ctx: any) => await ctx.runMutation(deleteUnusedFiles, {}));

        expect(await row()).toBeNull();

        const { page } = (await harness.run(async (ctx: any) => await ctx.db.chatFileObjectDeletes.findMany({ where: {} }))) as {
            page: { _id: string; storageId: string }[];
        };

        expect(page.map((record) => record.storageId)).toContain(extractedTextKeyFor(fileId));

        await runRecordedDeletes(page.map((record) => record._id));

        expect(objects.has(extractedTextKeyFor(fileId))).toBe(false);
    });
});
