/**
 * Staged uploads (`lib/chat-upload.ts`): finalize trusts only what is in
 * storage, only under the caller's own prefix, and dedupes a chat attachment
 * into the content-addressed `chatFiles` with a grant for the caller. It holds
 * at most one part of the object (`lib/staged-copy.ts`): a file of one part or
 * less is one read and one write, a larger one is hashed as a stream and copied
 * as a multipart upload. How the bytes arrive is
 * `upload-route.test.ts`. Storage is an in-memory fake; the `chatFiles` /
 * `chatFileAccess` writes run against the harness. Node has no
 * `crypto.DigestStream`, so a shim stands in for it.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DigestStreamShim } from "../../test/digest-stream-shim";
import { registeredApi, registerModule } from "../../test/registered-api";
import { internal } from "../_generated/internal";
import schema from "../schema";
import { CHAT_UPLOAD_CONTENT_MISMATCH, CHAT_UPLOAD_EXPIRED, CHAT_UPLOAD_TOO_LARGE, CHAT_UPLOAD_UNSUPPORTED_TYPE } from "./chat-upload-codes";
import { assertStagedChatJson, finalizeStagedUpload, finalizeStagedUploadFile, purgeStagedUploads, takeStagedUpload } from "./chat-upload";
import { LARGE_STAGING_TTL_MS, STAGING_TTL_MS, stagingKeyFor, uploadStatePrefixFor } from "./chat-upload-staging";

const registry = vi.hoisted(() => new Map<string, unknown>());
/** The flags on, as `<flag>:<userId>`. */
const flagged = vi.hoisted(() => new Set<string>());

vi.mock("../env", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../env")>()), DOCUMENT_JOBS_SECRET: "s3cret" };
});
vi.mock("./feature-flag", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./feature-flag")>()),
        isFeatureFlagEnabled: async (flag: string, userId: string) => flagged.has(`${flag}:${userId}`),
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const ALICE = "user-alice";
const BOB = "user-bob";
const MB = 1024 * 1024;
/** R2's multipart part size, the line between the one-write and the streamed copy. */
const PART = 5 * MB;
/** The size of the chunks a download yields, as R2 hands them out. */
const CHUNK = 64 * 1024;
const PDF = new TextEncoder().encode("%PDF-1.7\nhello pdf body\n%%EOF");
/** The upload's own key: the hash, then a fresh id (`lib/chat-file-key.ts`). */
const CANONICAL_KEY = /^agent-files\/[\da-f]{64}\/[\da-f-]{36}$/u;
const byString = (a: string, b: string): number => a.localeCompare(b);

type Harness = ReturnType<typeof lunoraTest>;
type StoredObject = { bytes: Uint8Array; contentType?: string; customMetadata?: Record<string, string>; uploaded: Date };

let harness: Harness;
let objects: Map<string, StoredObject>;
/** How many bytes of any download body have been pulled by the code under test. */
let pulled: number;

/** A body that yields `bytes` in chunks, counting what is pulled from it. */
const chunked = (bytes: Uint8Array): ReadableStream<Uint8Array> => {
    let offset = 0;

    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (offset >= bytes.byteLength) {
                controller.close();

                return;
            }

            const chunk = bytes.subarray(offset, offset + CHUNK);

            offset += chunk.byteLength;
            pulled += chunk.byteLength;
            controller.enqueue(chunk);
        },
    });
};

const sliceOf = (bytes: Uint8Array, range?: { length: number; offset: number }) => (range ? bytes.subarray(range.offset, range.offset + range.length) : bytes);

const storage = () => {
    const parts = new Map<string, Map<number, Uint8Array>>();
    let multipartCount = 0;

    return {
        createMultipartUpload: vi.fn(async (key: string, options?: { contentType?: string }) => {
            multipartCount += 1;
            const id = `mp-${String(multipartCount)}`;

            parts.set(id, new Map());

            return {
                abort: vi.fn(async () => {
                    parts.delete(id);
                }),
                complete: vi.fn(async (uploaded: { partNumber: number }[]) => {
                    const bytes = Buffer.concat(uploaded.map(({ partNumber }) => parts.get(id)!.get(partNumber)!));

                    parts.delete(id);
                    objects.set(key, { bytes, contentType: options?.contentType, uploaded: new Date() });

                    return { key };
                }),
                uploadPart: vi.fn(async (partNumber: number, value: ArrayBuffer | Uint8Array) => {
                    parts.get(id)!.set(partNumber, new Uint8Array(value as ArrayBuffer));

                    return { etag: `part-${String(partNumber)}`, partNumber };
                }),
            };
        }),
        delete: vi.fn(async (key: string) => {
            objects.delete(key);
        }),
        download: vi.fn(async (key: string, options?: { range?: { length: number; offset: number } }) => {
            const object = objects.get(key);

            return object
                ? {
                      body: options?.range ? new Response(sliceOf(object.bytes, options.range) as BodyInit).body : chunked(object.bytes),
                      customMetadata: object.customMetadata,
                      etag: `etag-${key}`,
                      httpMetadata: { contentType: object.contentType },
                      size: object.bytes.byteLength,
                  }
                : null;
        }),
        getMetadata: vi.fn(async (key: string) => {
            const object = objects.get(key);

            return object
                ? {
                      contentType: object.contentType,
                      customMetadata: object.customMetadata,
                      key,
                      size: object.bytes.byteLength,
                      uploaded: object.uploaded.getTime(),
                  }
                : null;
        }),
        getSignedUrl: async (key: string) => `http://localhost:8788/${key}?sig=read`,
        list: async (prefix?: string) => {
            return {
                objects: [...objects]
                    .filter(([key]) => key.startsWith(prefix ?? ""))
                    .map(([key, object]) => {
                        return { etag: "etag", key, size: object.bytes.byteLength, uploaded: object.uploaded };
                    }),
                truncated: false,
            };
        },
        store: vi.fn(async (key: string, body: Uint8Array, options?: { contentType?: string }) => {
            objects.set(key, { bytes: body, contentType: options?.contentType, uploaded: new Date() });

            return { etag: "etag", httpEtag: '"etag"', key };
        }),
    };
};

/** An action context whose mutations and queries run against the harness. */
const actionContext = () => {
    return {
        runAction: vi.fn(),
        runMutation: async (reference: unknown, args: unknown) => await harness.run(async (ctx: any) => await ctx.runMutation(reference, args)),
        runQuery: async (reference: unknown, args: unknown) => await harness.run(async (ctx: any) => await ctx.runQuery(reference, args)),
        scheduler: { runAfter: vi.fn(async () => "job") },
        storage: storage(),
    };
};

/** What a finished upload through `lib/upload-route.ts` leaves behind. */
const stage = (userId: string, uploadId: string, bytes: Uint8Array, contentType = "application/pdf"): string => {
    const key = stagingKeyFor(userId, uploadId);

    objects.set(key, { bytes, contentType, uploaded: new Date() });

    return key;
};

const codeOf = async (pending: Promise<unknown>): Promise<unknown> => {
    try {
        await pending;
    } catch (error) {
        return (error as { data?: { code?: unknown } }).data?.code;
    }

    throw new Error("expected a rejection");
};

const finalize = async (ctx: ReturnType<typeof actionContext>, userId: string, uploadId: string, filename = "doc.pdf") =>
    await finalizeStagedUpload(ctx as never, userId, { filename, uploadId });

beforeAll(async () => {
    registerModule(registry, "agent_files", await import("../agent/files"));
    Object.defineProperty(crypto, "DigestStream", { configurable: true, value: DigestStreamShim });
});

beforeEach(() => {
    harness = lunoraTest(schema as never);
    objects = new Map();
    pulled = 0;
});

afterEach(() => {
    flagged.clear();
    harness.close();
});

describe(finalizeStagedUpload, () => {
    const UPLOAD = "V1StGXR8_Z5jdHi6B-myT";

    it("stores the staged bytes under their own key, grants the caller and deletes the staging object", async () => {
        const ctx = actionContext();
        const staged = stage(ALICE, UPLOAD, PDF);
        const { fileId, url } = await finalize(ctx, ALICE, UPLOAD);

        expect(objects.has(staged)).toBe(false);
        expect([...objects.keys()]).toStrictEqual([expect.stringMatching(CANONICAL_KEY)]);
        expect(url).toContain("agent-files/");

        const file = await ctx.runQuery(internal.agent.files.getFileForUser, { fileId, userId: ALICE });

        expect(file).toMatchObject({ filename: "doc.pdf", mediaType: "application/pdf" });
    });

    it("cannot reach another user's staged upload: it answers as expired and leaves it alone", async () => {
        const ctx = actionContext();
        const alices = stage(ALICE, UPLOAD, PDF);

        expect(await codeOf(finalize(ctx, BOB, UPLOAD))).toBe(CHAT_UPLOAD_EXPIRED);
        expect(objects.has(alices)).toBe(true);
        expect(ctx.storage.delete).not.toHaveBeenCalled();
    });

    it("refuses an upload id that is not one it minted, before touching storage", async () => {
        const ctx = actionContext();

        stage(ALICE, UPLOAD, PDF);

        for (const uploadId of [`../${BOB}/${UPLOAD}`, `${UPLOAD}/x`, "not-an-upload-id", ""]) {
            expect(await codeOf(finalize(ctx, ALICE, uploadId))).toBe(CHAT_UPLOAD_EXPIRED);
        }

        expect(ctx.storage.delete).not.toHaveBeenCalled();
    });

    it("answers a missing (expired, reaped or never uploaded) staging object as expired", async () => {
        expect(await codeOf(finalize(actionContext(), ALICE, UPLOAD))).toBe(CHAT_UPLOAD_EXPIRED);
    });

    it("rejects and deletes a staged object over the limit", async () => {
        const ctx = actionContext();
        const big = new Uint8Array(25 * MB + 1);

        big.set(PDF);

        const staged = stage(ALICE, UPLOAD, big);

        expect(await codeOf(finalize(ctx, ALICE, UPLOAD))).toBe(CHAT_UPLOAD_TOO_LARGE);
        expect(objects.has(staged)).toBe(false);
        expect(ctx.storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it("rejects and deletes bytes that do not match the declared type", async () => {
        const ctx = actionContext();
        const staged = stage(ALICE, UPLOAD, new TextEncoder().encode("<html><script>alert(1)</script>"));

        expect(await codeOf(finalize(ctx, ALICE, UPLOAD))).toBe(CHAT_UPLOAD_CONTENT_MISMATCH);
        expect(objects.has(staged)).toBe(false);
    });

    it("rejects and deletes a staged type off the allowlist", async () => {
        const ctx = actionContext();
        const staged = stage(ALICE, UPLOAD, PDF, "text/x-shellscript");

        expect(await codeOf(finalize(ctx, ALICE, UPLOAD))).not.toBe(CHAT_UPLOAD_EXPIRED);
        expect(objects.has(staged)).toBe(false);
    });

    it("reads a file of one part or less once and writes it once", async () => {
        const ctx = actionContext();

        stage(ALICE, UPLOAD, PDF);
        await finalize(ctx, ALICE, UPLOAD);

        expect(ctx.storage.download.mock.calls.map(([, options]) => options)).toStrictEqual([undefined]);
        expect(ctx.storage.getMetadata).not.toHaveBeenCalled();
        expect(ctx.storage.store).toHaveBeenCalledTimes(1);
        expect(ctx.storage.createMultipartUpload).not.toHaveBeenCalled();
        expect([...objects.values()].map(({ bytes }) => [...bytes])).toStrictEqual([[...PDF]]);
    });

    it("hashes a larger file as it streams and copies it a part at a time", async () => {
        const ctx = actionContext();
        const big = new Uint8Array(12 * MB);

        big.set(PDF);
        stage(ALICE, UPLOAD, big);
        await finalize(ctx, ALICE, UPLOAD);

        const ranges = ctx.storage.download.mock.calls.map(([, options]) => options?.range);

        // One read of the whole object (the hashing pass, which also carries the metadata), then a ranged read per part.
        expect(ranges[0]).toBeUndefined();
        expect(ranges.slice(1)).toStrictEqual([
            { length: PART, offset: 0 },
            { length: PART, offset: PART },
            { length: 2 * MB, offset: 2 * PART },
        ]);
        expect(ctx.storage.getMetadata).not.toHaveBeenCalled();
        expect(ctx.storage.store).not.toHaveBeenCalled();

        const upload = await ctx.storage.createMultipartUpload.mock.results[0]!.value;

        expect(upload.uploadPart).toHaveBeenCalledTimes(3);
        expect(upload.abort).not.toHaveBeenCalled();

        const stored = [...objects].find(([name]) => name.startsWith("agent-files/"));

        // A byte-wise compare: `toStrictEqual` over 12 MB takes seconds.
        expect(stored && Buffer.from(stored[1].bytes).equals(Buffer.from(big))).toBe(true);
    });

    it("refuses a larger file's mismatching head without reading past it", async () => {
        const ctx = actionContext();
        const big = new Uint8Array(12 * MB).fill(0x41);
        const staged = stage(ALICE, UPLOAD, big);

        expect(await codeOf(finalize(ctx, ALICE, UPLOAD))).toBe(CHAT_UPLOAD_CONTENT_MISMATCH);
        expect(ctx.storage.download).toHaveBeenCalledTimes(1);
        expect(pulled).toBeLessThanOrEqual(2 * CHUNK);
        expect(ctx.storage.createMultipartUpload).not.toHaveBeenCalled();
        expect(objects.has(staged)).toBe(false);
    });

    it("accepts a file exactly at the cap and refuses one byte over", async () => {
        const ctx = actionContext();
        const atCap = new Uint8Array(25 * MB);

        atCap.set(PDF);
        stage(ALICE, UPLOAD, atCap);
        await expect(finalize(ctx, ALICE, UPLOAD)).resolves.toHaveProperty("fileId");

        const stored = [...objects].find(([name]) => name.startsWith("agent-files/"));

        expect(stored?.[1].bytes.byteLength).toBe(25 * MB);

        const over = new Uint8Array(25 * MB + 1);
        const second = "Uakgb_J5m9g-0JDMbcJqL";

        over.set(PDF);
        stage(ALICE, second, over);
        expect(await codeOf(finalize(ctx, ALICE, second))).toBe(CHAT_UPLOAD_TOO_LARGE);
    });

    it("refuses an empty object", async () => {
        const ctx = actionContext();
        const staged = stage(ALICE, UPLOAD, new Uint8Array(0));

        await expect(finalize(ctx, ALICE, UPLOAD)).rejects.toThrow("The file is empty.");
        expect(ctx.storage.createMultipartUpload).not.toHaveBeenCalled();
        expect(objects.has(staged)).toBe(false);
    });

    it.each([
        ["within one part", 1024],
        ["past one part", 6 * MB],
    ])("refuses an object whose streamed bytes pass the cap although R2's size says it is under (%s)", async (_, reported) => {
        const ctx = actionContext();
        const big = new Uint8Array(25 * MB + 1);

        big.set(PDF);

        const staged = stage(ALICE, UPLOAD, big);
        const download = ctx.storage.download.getMockImplementation()!;

        ctx.storage.download.mockImplementation(async (key: string, options?: { range?: { length: number; offset: number } }) => {
            const found = await download(key, options);

            return found && { ...found, size: reported };
        });

        expect(await codeOf(finalize(ctx, ALICE, UPLOAD))).toBe(CHAT_UPLOAD_TOO_LARGE);
        expect(ctx.storage.store).not.toHaveBeenCalled();
        expect(ctx.storage.createMultipartUpload).not.toHaveBeenCalled();
        expect(objects.has(staged)).toBe(false);
    });

    it.each([
        ["shorter", 512],
        ["longer", 4096],
    ])("refuses a body %s than the size R2 reports, under the cap, and stores nothing", async (_, actual) => {
        const ctx = actionContext();
        const body = new Uint8Array(actual);

        body.set(PDF);

        const staged = stage(ALICE, UPLOAD, body);
        const download = ctx.storage.download.getMockImplementation()!;

        ctx.storage.download.mockImplementation(async (key: string, options?: { range?: { length: number; offset: number } }) => {
            const found = await download(key, options);

            return found && { ...found, size: 1024 };
        });

        expect(await codeOf(finalize(ctx, ALICE, UPLOAD))).toBe(CHAT_UPLOAD_EXPIRED);
        expect(ctx.storage.store).not.toHaveBeenCalled();
        expect(ctx.storage.createMultipartUpload).not.toHaveBeenCalled();
        expect(objects.has(staged)).toBe(false);
    });

    it("deletes the staging object when the write fails", async () => {
        const ctx = actionContext();
        const staged = stage(ALICE, UPLOAD, PDF);

        ctx.storage.store.mockRejectedValueOnce(new Error("r2 down"));

        await expect(finalize(ctx, ALICE, UPLOAD)).rejects.toThrow("r2 down");
        expect(objects.has(staged)).toBe(false);
    });

    describe("the copy of a larger file", () => {
        const big = new Uint8Array(12 * MB);

        big.set(PDF);

        /** Runs the finalize of `big` and answers the multipart upload it opened, which must have been aborted and left nothing behind. */
        const refused = async (ctx: ReturnType<typeof actionContext>) => {
            const staged = stage(ALICE, UPLOAD, big);
            let failure: unknown;

            try {
                await finalize(ctx, ALICE, UPLOAD);
            } catch (error) {
                failure = error;
            }

            const upload = await ctx.storage.createMultipartUpload.mock.results[0]!.value;

            expect(upload.abort).toHaveBeenCalledTimes(1);
            expect(upload.complete).not.toHaveBeenCalled();
            expect([...objects.keys()].filter((key) => key.startsWith("agent-files/"))).toStrictEqual([]);
            expect(objects.has(staged)).toBe(false);

            return failure;
        };

        it("aborts the upload and deletes the staging object when a part fails", async () => {
            const ctx = actionContext();
            const original = ctx.storage.createMultipartUpload.getMockImplementation()!;

            ctx.storage.createMultipartUpload.mockImplementationOnce(async (...args: Parameters<typeof original>) => {
                const upload = await original(...args);

                upload.uploadPart.mockRejectedValueOnce(new Error("part failed"));

                return upload;
            });

            expect(await refused(ctx)).toMatchObject({ message: "part failed" });
        });

        it("refuses the copy when the ranges are not the bytes that were hashed", async () => {
            const ctx = actionContext();
            const download = ctx.storage.download.getMockImplementation()!;

            ctx.storage.download.mockImplementation(async (key: string, options?: { range?: { length: number; offset: number } }) => {
                const found = await download(key, options);

                return found && options?.range ? { ...found, body: new Response(new Uint8Array(options.range.length).fill(7)).body } : found;
            });

            expect(await refused(ctx)).toMatchObject({ data: { code: CHAT_UPLOAD_EXPIRED } });
        });

        it("refuses the copy when a range comes from another version of the object", async () => {
            const ctx = actionContext();
            const download = ctx.storage.download.getMockImplementation()!;

            ctx.storage.download.mockImplementation(async (key: string, options?: { range?: { length: number; offset: number } }) => {
                const found = await download(key, options);

                return found && options?.range ? { ...found, etag: "another-version" } : found;
            });

            expect(await refused(ctx)).toMatchObject({ data: { code: CHAT_UPLOAD_EXPIRED } });
        });
    });

    it("schedules text extraction only when the document parser is bound", async () => {
        const unbound = actionContext();

        stage(ALICE, UPLOAD, PDF);
        await finalize(unbound, ALICE, UPLOAD);
        expect(unbound.scheduler.runAfter).not.toHaveBeenCalled();

        const bound = { ...actionContext(), services: { documentParser: { fetch: vi.fn() } } };
        const second = "Uakgb_J5m9g-0JDMbcJqL";

        stage(BOB, second, PDF);
        const { fileId } = await finalizeStagedUpload(bound as never, BOB, { filename: "doc.pdf", uploadId: second });

        expect(bound.scheduler.runAfter).toHaveBeenCalledWith(0, expect.anything(), {
            fileId,
            mediaType: "application/pdf",
            storageId: expect.stringMatching(CANONICAL_KEY),
            // The flag of the container reader is read for the person who uploaded, not for whoever holds the file's first grant.
            userId: BOB,
        });
    });

    it("dedupes identical bytes into one existing chat file and grants the second uploader", async () => {
        const ctx = actionContext();
        const second = "Uakgb_J5m9g-0JDMbcJqL";

        stage(ALICE, UPLOAD, PDF);
        stage(BOB, second, PDF);

        const alices = await finalize(ctx, ALICE, UPLOAD);
        const bobs = await finalize(ctx, BOB, second);

        expect(bobs.fileId).toBe(alices.fileId);
        // One canonical object, the one the row names; both staging objects gone.
        const row = await ctx.runQuery(internal.agent.files.getFileForUser, { fileId: alices.fileId, userId: ALICE });

        expect([...objects.keys()]).toStrictEqual([(row as { storageId: string }).storageId]);
        expect(ctx.storage.store).toHaveBeenCalledTimes(1);
        expect(await ctx.runQuery(internal.agent.files.getFileForUser, { fileId: bobs.fileId, userId: BOB })).not.toBeNull();
    });

    it("keeps the first writer's object and deletes the copy of a racing upload of the same bytes", async () => {
        const ctx = actionContext();
        const second = "Uakgb_J5m9g-0JDMbcJqL";
        const original = ctx.storage.store.getMockImplementation()!;
        let alices: Awaited<ReturnType<typeof finalize>> | undefined;

        stage(ALICE, UPLOAD, PDF);
        stage(BOB, second, PDF);

        // Alice's finalize lands between Bob's "no row yet" check and his row write.
        ctx.storage.store.mockImplementationOnce(async (...args: Parameters<typeof original>) => {
            alices = await finalize(ctx, ALICE, UPLOAD);

            return await original(...args);
        });

        const bobs = await finalize(ctx, BOB, second);
        const row = await ctx.runQuery(internal.agent.files.getFileForUser, { fileId: bobs.fileId, userId: BOB });

        expect(bobs.fileId).toBe(alices?.fileId);
        expect([...objects.keys()]).toStrictEqual([(row as { storageId: string }).storageId]);
        expect(await ctx.runQuery(internal.agent.files.getFileForUser, { fileId: bobs.fileId, userId: ALICE })).not.toBeNull();
    });
});

describe(takeStagedUpload, () => {
    const UPLOAD = "V1StGXR8_Z5jdHi6B-myT";

    it("takes a voice note for a chat only: the vault's list has no recording", async () => {
        const ctx = actionContext();
        const note = new Uint8Array(44);

        note.set(new TextEncoder().encode("RIFF"));
        note.set(new TextEncoder().encode("WAVEfmt "), 8);
        note.set([16, 0, 0, 0, 1, 0, 1, 0, 0x80, 0x3e, 0, 0], 16);
        note.set([2, 0, 16, 0], 32);
        stage(ALICE, UPLOAD, note, "audio/wav");

        expect(
            await codeOf(
                takeStagedUpload(
                    ctx as never,
                    ALICE,
                    UPLOAD,
                    () => 5 * MB,
                    async () => "taken",
                ),
            ),
        ).toBe(CHAT_UPLOAD_UNSUPPORTED_TYPE);

        stage(ALICE, UPLOAD, note, "audio/wav");

        await expect(finalize(ctx, ALICE, UPLOAD)).resolves.toMatchObject({ fileId: expect.anything() });
    });

    it("holds the bytes to the caller's own cap — the vault's 5 MB, not the chat's 25 MB", async () => {
        const ctx = actionContext();
        const big = new Uint8Array(5 * MB + 1);

        big.set(PDF);

        const staged = stage(ALICE, UPLOAD, big);
        const use = vi.fn();

        expect(await codeOf(takeStagedUpload(ctx as never, ALICE, UPLOAD, () => 5 * MB, use))).toBe(CHAT_UPLOAD_TOO_LARGE);
        expect(use).not.toHaveBeenCalled();
        expect(objects.has(staged)).toBe(false);
    });
});

describe(purgeStagedUploads, () => {
    it("deletes only the user's own staging objects and upload state older than the TTL", async () => {
        const now = Date.now();
        const old = new Date(now - STAGING_TTL_MS - 1000);
        const aliceState = `${uploadStatePrefixFor(ALICE)}abandoned.json`;
        const bobState = `${uploadStatePrefixFor(BOB)}abandoned.json`;

        objects.set(stagingKeyFor(ALICE, "a"), { bytes: PDF, uploaded: old });
        objects.set(stagingKeyFor(ALICE, "b"), { bytes: PDF, uploaded: new Date(now) });
        objects.set(stagingKeyFor(BOB, "c"), { bytes: PDF, uploaded: old });
        objects.set(aliceState, { bytes: PDF, uploaded: old });
        objects.set(bobState, { bytes: PDF, uploaded: old });
        objects.set("agent-files/abc", { bytes: PDF, uploaded: old });

        expect(await purgeStagedUploads(storage() as never, ALICE, now)).toBe(2);
        expect([...objects.keys()].toSorted(byString)).toStrictEqual(
            ["agent-files/abc", bobState, stagingKeyFor(ALICE, "b"), stagingKeyFor(BOB, "c")].toSorted(byString),
        );
    });
});

describe("cross-purpose staged uploads", () => {
    const UPLOAD = "V1StGXR8_Z5jdHi6B-myT";
    const JSON_BYTES = new TextEncoder().encode('[{"title":"t"}]');

    /** An object as the upload route leaves it, stamped for `purpose` (`undefined` is an object from before the stamp). */
    const put = (key: string, bytes: Uint8Array, contentType: string, purpose: string | undefined) => {
        objects.set(key, { bytes, contentType, customMetadata: purpose === undefined ? undefined : { purpose }, uploaded: new Date() });
    };

    it("refuses a reference-media object to a chat finalize, and deletes it", async () => {
        const ctx = actionContext();
        const key = stagingKeyFor(ALICE, UPLOAD);

        put(key, PDF, "application/pdf", "reference-media");

        expect(await codeOf(finalize(ctx, ALICE, UPLOAD))).toBe(CHAT_UPLOAD_UNSUPPORTED_TYPE);
        expect(objects.has(key)).toBe(false);
        expect(ctx.storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it("lets a chat-stamped object and an unstamped one (from before the stamp) through to the chat finalize", async () => {
        const ctx = actionContext();

        put(stagingKeyFor(ALICE, UPLOAD), PDF, "application/pdf", "chat");
        await expect(finalize(ctx, ALICE, UPLOAD)).resolves.toHaveProperty("fileId");

        put(stagingKeyFor(ALICE, "W2StGXR8_Z5jdHi6B-myT"), PDF, "application/pdf", undefined);
        await expect(finalize(ctx, ALICE, "W2StGXR8_Z5jdHi6B-myT")).resolves.toHaveProperty("fileId");
    });

    it("refuses a reference-media object to the chat-import read, before reading it", async () => {
        const key = stagingKeyFor(ALICE, UPLOAD);

        put(key, JSON_BYTES, "application/json", "reference-media");

        expect(await codeOf(assertStagedChatJson(actionContext() as never, key))).toBe(CHAT_UPLOAD_UNSUPPORTED_TYPE);
        expect(objects.has(key)).toBe(true);
    });

    it("lets a chat JSON import through, stamped or not, and refuses non-JSON or an over-cap file", async () => {
        const ctx = actionContext();
        const key = stagingKeyFor(ALICE, UPLOAD);

        put(key, JSON_BYTES, "application/json", "chat");
        await expect(assertStagedChatJson(ctx as never, key)).resolves.toBeUndefined();

        put(key, JSON_BYTES, "application/json", undefined);
        await expect(assertStagedChatJson(ctx as never, key)).resolves.toBeUndefined();

        put(key, PDF, "application/pdf", "chat");
        expect(await codeOf(assertStagedChatJson(ctx as never, key))).toBe(CHAT_UPLOAD_UNSUPPORTED_TYPE);

        objects.set(key, { bytes: new Uint8Array(26 * MB), contentType: "application/json", customMetadata: { purpose: "chat" }, uploaded: new Date() });
        expect(await codeOf(assertStagedChatJson(ctx as never, key))).toBe(CHAT_UPLOAD_TOO_LARGE);

        expect(await codeOf(assertStagedChatJson(ctx as never, stagingKeyFor(BOB, UPLOAD)))).toBe(CHAT_UPLOAD_EXPIRED);
    });
});

describe("finalizing a chat document over 25 MB", () => {
    const UPLOAD = "V1StGXR8_Z5jdHi6B-myT";
    const large = (): Uint8Array => {
        const bytes = new Uint8Array(26 * MB);

        bytes.set(PDF);

        return bytes;
    };
    /** An action context whose `documentJobs` service is bound, or not. */
    const contextWithJobs = (bound = true) => {
        return { ...actionContext(), ...(bound && { services: { documentJobs: { fetch: vi.fn() } } }) };
    };

    it("stores it, a part at a time, while the document jobs are open for the person", async () => {
        flagged.add(`documentParserJobs:${ALICE}`);
        const ctx = contextWithJobs();
        const staged = stage(ALICE, UPLOAD, large());

        const { fileId } = await finalize(ctx, ALICE, UPLOAD);

        expect(objects.has(staged)).toBe(false);
        expect(ctx.storage.createMultipartUpload).toHaveBeenCalledOnce();
        expect(ctx.storage.download.mock.calls.slice(1).every(([, options]) => (options?.range?.length ?? 0) <= PART)).toBe(true);
        await expect(ctx.runQuery(internal.agent.files.getFileForUser, { fileId, userId: ALICE })).resolves.toMatchObject({ mediaType: "application/pdf" });
    });

    it.each([
        ["the flag is off", false, true],
        ["the binding is gone", true, false],
    ])("refuses and deletes it when %s", async (_, flag, bound) => {
        if (flag) {
            flagged.add(`documentParserJobs:${ALICE}`);
        }

        const ctx = contextWithJobs(bound);
        const staged = stage(ALICE, UPLOAD, large());

        expect(await codeOf(finalize(ctx, ALICE, UPLOAD))).toBe(CHAT_UPLOAD_TOO_LARGE);
        expect(objects.has(staged)).toBe(false);
        expect(ctx.storage.createMultipartUpload).not.toHaveBeenCalled();
        expect(ctx.storage.store).not.toHaveBeenCalled();
    });

    it("refuses it for a caller that takes no large document, whatever the flag says", async () => {
        flagged.add(`documentParserJobs:${ALICE}`);
        const ctx = contextWithJobs();

        stage(ALICE, UPLOAD, large());

        expect(await codeOf(finalizeStagedUploadFile(ctx as never, ALICE, { filename: "doc.pdf", uploadId: UPLOAD }))).toBe(CHAT_UPLOAD_TOO_LARGE);
    });

    it("keeps a large chat upload from the purge for a day, not an hour", async () => {
        const ctx = actionContext();
        const staged = stage(ALICE, UPLOAD, large());
        const now = Date.now();

        await expect(purgeStagedUploads(ctx.storage as never, ALICE, now + STAGING_TTL_MS + 1000)).resolves.toBe(0);
        expect(objects.has(staged)).toBe(true);
        await expect(purgeStagedUploads(ctx.storage as never, ALICE, now + LARGE_STAGING_TTL_MS + 1000)).resolves.toBe(1);
        expect(objects.has(staged)).toBe(false);
    });
});
