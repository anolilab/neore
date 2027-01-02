/**
 * The upload route (`lib/upload-route.ts`) driven over TUS, end to end through
 * `@lunora/storage/upload`'s real handler and R2 binding provider, against an
 * in-memory bucket with R2's conditional puts and multipart rules.
 */
import type { R2UploadBucket } from "@lunora/storage/upload";
import { R2_PART_SIZE } from "@lunora/storage/upload";
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../_generated/internal";
import {
    discardUnclaimedUpload,
    finalizeUploadedDocument,
    findUploadedDocument,
    insertUploadedDocument,
    knowledgeUploadAllowance,
    reapKnowledgeUpload,
    reserveKnowledgeUpload,
    terminateKnowledgeUpload,
} from "../knowledge/uploads";
import { KNOWLEDGE_QUOTA } from "../knowledge/quota";
import schema from "../schema";
import { DigestStreamShim } from "../../test/digest-stream-shim";
import { fakeBucket } from "../../test/fake-upload-bucket";
import {
    KNOWLEDGE_UPLOAD_GUEST_MESSAGE,
    KNOWLEDGE_UPLOAD_IDLE_MS,
    LARGE_STAGING_TTL_MS,
    stagingKeyFor,
    stagingPrefixFor,
    UPLOAD_LEASE_MS,
    uploadStatePrefixFor,
} from "./chat-upload-staging";
import { CHAT_UPLOAD_EXPIRED } from "./chat-upload-codes";
import { KNOWLEDGE_DOCUMENT_MIME_TYPES, MAX_FILE_SIZE } from "../vault/lib/file-constants";
import { purgeStagedUploads } from "./chat-upload";
import { finalizeStagedReferenceMedia } from "./reference-media-upload";
import { UPLOAD_PATH } from "./upload-paths";
import { MAX_JOB_DOCUMENT_BYTES, MAX_KNOWLEDGE_JOB_UPLOAD_BYTES } from "./document-limits";
import { allowedTypesFor, handleUploadRequest, refuseDeclaredPurpose, serveUserUpload } from "./upload-route";

const ORIGIN = "http://localhost:8788";
const ALICE = "user-alice";
const BOB = "user-bob";
const MB = 1024 * 1024;
const PDF_HEAD = new TextEncoder().encode("%PDF-1.7\n");

/** What is left of the caller's knowledge quota, and whether a reservation still fits when it is written. */
interface Quota {
    bytes: number;
    files: number;
    reserves: boolean;
}

const contextFor = (userId: string | undefined, admitted = true, isAnonymous = false, quota: Partial<Quota> = {}) => {
    const { bytes = 100 * MB, files = 300, reserves = true } = quota;
    const runAfter = vi.fn(async () => "job");
    const runMutation = vi.fn(async (reference: unknown) => {
        if (reference === internal.knowledge.uploads.reserveKnowledgeUpload) {
            return reserves;
        }

        // Nothing reserved, so a `DELETE` keeps the handler's answer; "terminating a knowledge upload" runs the real mutation.
        if (reference === internal.knowledge.uploads.terminateKnowledgeUpload) {
            return false;
        }

        return { ok: admitted, retryAfter: admitted ? undefined : 4500 };
    });
    // The two queries the route makes: the uploading user's own flags, and what their knowledge quota still holds.
    const runQuery = vi.fn(async (reference: unknown, args: { userId: string }) => {
        if (args.userId === userId && reference === internal.knowledge.uploads.knowledgeUploadAllowance) {
            return { bytes, files };
        }

        if (reference !== internal.auth.functions.getUserAuthFlagsQuery || args.userId !== userId) {
            throw new Error("Unexpected query");
        }

        return { isAnonymous, plan: null, role: null };
    });

    return {
        context: {
            auth: { getIdentity: async () => null, userId },
            forShard: () => {
                return { runAction: vi.fn(), runMutation, runQuery };
            },
            scheduler: { runAfter },
        },
        runAfter,
        runMutation,
        runQuery,
    };
};

const metadata = (entries: Record<string, string>): string =>
    Object.entries(entries)
        .map(([key, value]) => `${key} ${btoa(value)}`)
        .join(",");

const send = async (bucket: R2UploadBucket, userId: string | undefined, request: Request, admitted = true) => {
    const { context } = contextFor(userId, admitted);

    return await handleUploadRequest(context as never, request, bucket);
};

const statusOf = async (bucket: R2UploadBucket, userId: string | undefined, request: Request, admitted = true): Promise<number> => {
    const response = await send(bucket, userId, request, admitted);

    return response.status;
};

const create = (size: number, type: string) =>
    new Request(`${ORIGIN}${UPLOAD_PATH}`, {
        headers: { "Tus-Resumable": "1.0.0", "Upload-Length": String(size), "Upload-Metadata": metadata({ filename: "doc", filetype: type }) },
        method: "POST",
    });

const patch = (url: string, offset: number, chunk: Uint8Array) =>
    new Request(url, {
        body: chunk,
        headers: { "Content-Type": "application/offset+octet-stream", "Tus-Resumable": "1.0.0", "Upload-Offset": String(offset) },
        method: "PATCH",
    });

/** Upload `bytes` the way the browser's TUS client does: create, then PATCH in 5 MiB chunks. */
const upload = async (bucket: R2UploadBucket, userId: string, bytes: Uint8Array, type = "application/pdf") => {
    const created = await send(bucket, userId, create(bytes.byteLength, type));

    expect(created.status).toBe(201);

    const location = created.headers.get("Location")!;

    for (let offset = 0; offset < bytes.byteLength; offset += 5 * MB) {
        const response = await send(bucket, userId, patch(location, offset, bytes.subarray(offset, offset + 5 * MB)));

        expect(response.status).toBe(204);
    }

    return location.split("/").pop()!;
};

const pdf = (size: number): Uint8Array => {
    const bytes = new Uint8Array(size);

    bytes.set(PDF_HEAD);

    return bytes;
};

const createFor = (size: number, type: string, purpose?: string) =>
    new Request(`${ORIGIN}${UPLOAD_PATH}${purpose === undefined ? "" : `?purpose=${purpose}`}`, {
        headers: { "Tus-Resumable": "1.0.0", "Upload-Length": String(size), "Upload-Metadata": metadata({ filename: "clip", filetype: type }) },
        method: "POST",
    });

const mp4 = (size: number): Uint8Array => {
    const bytes = new Uint8Array(size);

    bytes.set([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypisom")]);

    return bytes;
};

vi.mock("../env", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../env")>()), DOCUMENT_JOBS_SECRET: "s3cret" };
});
vi.mock("./feature-flag", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./feature-flag")>()),
        isFeatureFlagEnabled: async (flag: string, userId: string) => flagged.has(`${flag}:${userId}`),
    };
});

/** Set, what the handler answers a `DELETE` with in place of its own: an answer the real one cannot be brought to give. */
const handlerRefusal = vi.hoisted(() => {
    return { response: undefined as Response | undefined };
});

vi.mock("@lunora/storage/upload", async (importOriginal) => {
    const original = await importOriginal<typeof import("@lunora/storage/upload")>();

    return {
        ...original,
        createUploadHandler: (options: Parameters<typeof original.createUploadHandler>[0]) => {
            const handler = original.createUploadHandler(options);
            const fetch = async (request: Request) => (request.method === "DELETE" && handlerRefusal.response) || (await handler.fetch(request));

            return { ...handler, fetch };
        },
    };
});

/** The flags on, as `<flag>:<userId>`. */
const flagged = vi.hoisted(() => new Set<string>());

describe(handleUploadRequest, () => {
    it.each([
        ["the flag and the binding", true, true, 201],
        ["no flag", false, true, 413],
        ["no binding", true, false, 413],
    ])("admits a knowledge create over 5 MB only with %s", async (_, flag, bound, status) => {
        flagged.clear();

        if (flag) {
            flagged.add(`knowledgeParserJobs:${ALICE}`);
        }

        const { bucket } = fakeBucket();
        const { context, runMutation } = contextFor(ALICE);
        const response = await handleUploadRequest(
            context as never,
            createFor(6 * MB, "application/pdf", "knowledge"),
            bucket,
            undefined,
            bound ? { fetch: vi.fn() } : undefined,
        );

        expect(response.status).toBe(status);

        if (status === 201) {
            expect(runMutation).toHaveBeenCalledWith(internal.knowledge.uploads.reserveKnowledgeUpload, expect.objectContaining({ jobs: true }));
        }

        flagged.clear();
    });

    it("stores a document over 16 MiB under the caller's staging prefix, with its type, and schedules its reap", async () => {
        const { bucket, objects } = fakeBucket();
        const bytes = pdf(17 * MB);
        const { context, runAfter } = contextFor(ALICE);
        const created = await handleUploadRequest(context as never, create(bytes.byteLength, "application/pdf"), bucket);
        const location = created.headers.get("Location")!;
        const uploadId = location.split("/").pop()!;
        const key = `${stagingPrefixFor(ALICE)}${uploadId}`;

        expect(runAfter).toHaveBeenCalledWith(expect.any(Number), expect.anything(), { keys: [key] });

        for (let offset = 0; offset < bytes.byteLength; offset += 5 * MB) {
            expect(await statusOf(bucket, ALICE, patch(location, offset, bytes.subarray(offset, offset + 5 * MB)))).toBe(204);
        }

        expect(R2_PART_SIZE).toBeLessThan(bytes.byteLength);
        expect(objects.get(key)?.bytes.byteLength).toBe(bytes.byteLength);
        expect(objects.get(key)?.contentType).toBe("application/pdf");
        // Everything else written lives under the caller's own state prefix.
        expect([...objects.keys()].filter((name) => name !== key).every((name) => name.startsWith(uploadStatePrefixFor(ALICE)))).toBe(true);
    });

    it("refuses a declared size over the declared type's chat limit before storing anything", async () => {
        const { bucket, objects } = fakeBucket();

        expect(await statusOf(bucket, ALICE, create(25 * MB + 1, "application/pdf"))).toBe(413);
        expect(await statusOf(bucket, ALICE, create(20 * MB + 1, "image/png"))).toBe(413);
        expect(objects.size).toBe(0);
    });

    it("refuses a type off the allowlist", async () => {
        const { bucket, objects } = fakeBucket();

        expect(await statusOf(bucket, ALICE, create(10, "application/x-msdownload"))).toBe(415);
        expect(await statusOf(bucket, ALICE, create(10, "video/mp4"))).toBe(415);
        expect(objects.size).toBe(0);
    });

    it("never lets another user resume, read the offset of, or cancel an upload", async () => {
        const { bucket } = fakeBucket();
        const created = await send(bucket, ALICE, create(10, "application/pdf"));
        const location = created.headers.get("Location")!;
        const head = new Request(location, { headers: { "Tus-Resumable": "1.0.0" }, method: "HEAD" });
        const cancel = new Request(location, { headers: { "Tus-Resumable": "1.0.0" }, method: "DELETE" });

        expect(await statusOf(bucket, BOB, patch(location, 0, pdf(10)))).toBe(404);
        expect(await statusOf(bucket, BOB, head)).toBe(404);
        expect(await statusOf(bucket, BOB, cancel)).toBe(404);
        expect(await statusOf(bucket, ALICE, head.clone())).toBe(200);
    });

    it("names the object from the caller and the generated id, whatever the client sends", async () => {
        const { bucket, objects } = fakeBucket();
        const request = new Request(`${ORIGIN}${UPLOAD_PATH}`, {
            headers: {
                "Tus-Resumable": "1.0.0",
                "Upload-Length": "10",
                "Upload-Metadata": metadata({ filename: `../../${BOB}/x`, filetype: "application/pdf", id: "chosen", name: `uploads/${BOB}/chosen` }),
            },
            method: "POST",
        });
        const created = await send(bucket, ALICE, request);
        const location = created.headers.get("Location")!;

        await send(bucket, ALICE, patch(location, 0, pdf(10)));

        expect([...objects.keys()].filter((key) => key.startsWith("uploads/"))).toStrictEqual([`${stagingPrefixFor(ALICE)}${location.split("/").pop()!}`]);
    });

    it("answers 401 without an identity, 429 with Retry-After past the rate limit, and 405 to a read", async () => {
        const { bucket, objects } = fakeBucket();
        const id = await upload(bucket, ALICE, pdf(10));
        const limited = await send(bucket, ALICE, create(10, "application/pdf"), false);

        expect(await statusOf(bucket, undefined, create(10, "application/pdf"))).toBe(401);
        expect(limited.status).toBe(429);
        expect(limited.headers.get("Retry-After")).toBe("5");
        expect(limited.headers.get("Tus-Resumable")).toBe("1.0.0");
        expect(await statusOf(bucket, ALICE, new Request(`${ORIGIN}${UPLOAD_PATH}/${id}`))).toBe(405);
        expect([...objects.keys()].filter((key) => key.startsWith("uploads/"))).toHaveLength(1);
    });

    describe("purpose", () => {
        it.each([
            ["chat", "application/pdf", 25 * MB],
            ["chat", "image/png", 20 * MB],
            ["reference-media", "video/mp4", 50 * MB],
            ["reference-media", "audio/wav", 15 * MB],
            ["knowledge", "application/pdf", 5 * MB],
            ["knowledge", "text/plain", 5 * MB],
        ])("caps a %s create of %s at its own limit", async (purpose, type, limit) => {
            const { bucket } = fakeBucket();

            expect(await statusOf(bucket, ALICE, createFor(limit, type, purpose))).toBe(201);
            expect(await statusOf(bucket, ALICE, createFor(limit + 1, type, purpose))).toBe(413);
        });

        it("admits only knowledge types under knowledge", async () => {
            const { bucket, objects } = fakeBucket();

            expect(allowedTypesFor("knowledge")).toBe(KNOWLEDGE_DOCUMENT_MIME_TYPES);
            expect(MAX_FILE_SIZE).toBe(5 * MB);
            expect(await statusOf(bucket, ALICE, createFor(10, "image/png", "knowledge"))).toBe(415);
            expect(await statusOf(bucket, ALICE, createFor(10, "video/mp4", "knowledge"))).toBe(415);
            expect(objects.size).toBe(0);
        });

        it("refuses a guest's knowledge create with 403, before storing or charging anything", async () => {
            const { bucket, objects } = fakeBucket();
            const { context, runAfter, runMutation, runQuery } = contextFor(ALICE, true, true);
            const refused = await handleUploadRequest(context as never, createFor(10, "application/pdf", "knowledge"), bucket);

            expect(refused.status).toBe(403);
            // The handler also answers 403 to a check that threw: the message says the guest was what it refused.
            await expect(refused.json()).resolves.toStrictEqual({ error: { message: KNOWLEDGE_UPLOAD_GUEST_MESSAGE } });
            expect(runQuery).toHaveBeenCalledExactlyOnceWith(internal.auth.functions.getUserAuthFlagsQuery, { userId: ALICE });
            expect(objects.size).toBe(0);
            expect(runAfter).not.toHaveBeenCalled();
            expect(runMutation).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ key: "uploads/create" }));
        });

        it("still takes a guest's chat upload", async () => {
            const { bucket } = fakeBucket();
            const { context } = contextFor(ALICE, true, true);
            const created = await handleUploadRequest(context as never, createFor(10, "application/pdf"), bucket);

            expect(created.status).toBe(201);
        });

        it("writes a knowledge upload to its final key, stamped, and leaves the upload state unstamped", async () => {
            const { bucket, objects } = fakeBucket();
            const created = await send(bucket, ALICE, createFor(10, "application/pdf", "knowledge"));
            const location = created.headers.get("Location")!;
            const uploadId = location.split("/").pop()!.split("?", 1)[0]!;

            expect(await statusOf(bucket, ALICE, patch(location, 0, pdf(10)))).toBe(204);
            expect(objects.get(`knowledge/${ALICE}/${uploadId}`)?.customMetadata).toStrictEqual({ purpose: "knowledge" });
            expect(objects.get(`knowledge/${ALICE}/${uploadId}`)?.contentType).toBe("application/pdf");
            expect([...objects.keys()].filter((key) => key.startsWith("uploads/"))).toStrictEqual([]);

            const state = [...objects].filter(([key]) => key.startsWith(uploadStatePrefixFor(ALICE)));

            // The reap names the state object by this shape (`knowledge/uploads.ts#discardUnclaimedUpload`).
            expect(state.map(([key]) => key)).toStrictEqual([`${uploadStatePrefixFor(ALICE)}${uploadId}.json`]);
            expect(state[0]![1].customMetadata).toBeUndefined();
        });

        it("writes an object its finalize accepts", async () => {
            const { bucket, objects } = fakeBucket();
            const created = await send(bucket, ALICE, createFor(10, "application/pdf", "knowledge"));
            const location = created.headers.get("Location")!;
            const uploadId = location.split("/").pop()!.split("?", 1)[0]!;

            await send(bucket, ALICE, patch(location, 0, pdf(10)));

            // Metadata and bytes as the route left them; no row yet, so the insert is the one mutation.
            const runMutation = vi.fn(async () => "kf-1");
            const runQuery = vi.fn(async (reference: unknown) =>
                reference === internal.auth.functions.getUserAuthFlagsQuery ? { isAnonymous: false } : { fileId: null, reserved: { jobs: false } },
            );
            const ctx = { auth: { getIdentity: async () => null }, runMutation, runQuery, storage: finalizeContext(bucket, objects).storage };

            await expect(finalizeUploadedDocument(ctx as never, { tier: "free", userId: ALICE }, { filename: "doc.pdf", uploadId })).resolves.toBe("kf-1");
            expect(runMutation.mock.calls).toStrictEqual([
                [
                    internal.knowledge.uploads.insertUploadedDocument,
                    expect.objectContaining({ mimeType: "application/pdf", size: 10, storageKey: `knowledge/${ALICE}/${uploadId}`, uploadId }),
                ],
            ]);
        });

        it("schedules a knowledge create's reap an hour later and reserves its declared size, on the caller's shard, with no staging delete", async () => {
            const { bucket } = fakeBucket();
            const { context, runAfter, runMutation } = contextFor(ALICE);
            const created = await handleUploadRequest(context as never, createFor(10, "application/pdf", "knowledge"), bucket);
            const uploadId = created.headers.get("Location")!.split("/").pop()!.split("?", 1)[0]!;

            expect(KNOWLEDGE_UPLOAD_IDLE_MS).toBe(60 * 60 * 1000);
            expect(runAfter.mock.calls).toStrictEqual([
                [
                    KNOWLEDGE_UPLOAD_IDLE_MS,
                    internal.knowledge.uploads.reapKnowledgeUpload,
                    { createdAt: expect.any(Number), uploadId, userId: ALICE },
                    { shardKey: ALICE },
                ],
            ]);
            expect(runMutation).toHaveBeenCalledWith(internal.knowledge.uploads.reserveKnowledgeUpload, {
                bytes: 10,
                tier: "free",
                uploadId,
                userId: ALICE,
            });
        });

        it("caps a knowledge create at what is left of the quota, before storing anything", async () => {
            const { bucket, objects } = fakeBucket();
            const creating = async (quota: Partial<Quota>, size: number): Promise<number> => {
                const { context } = contextFor(ALICE, true, false, quota);
                const response = await handleUploadRequest(context as never, createFor(size, "application/pdf", "knowledge"), bucket);

                return response.status;
            };

            expect(await creating({ bytes: 1000 }, 1001)).toBe(413);
            expect(await creating({ files: 0 }, 10)).toBe(413);
            expect(objects.size).toBe(0);
            expect(await creating({ bytes: 1000 }, 1000)).toBe(201);
        });

        it("answers 413 when the room was taken between the cap check and the reservation, with its reap already scheduled", async () => {
            const { bucket } = fakeBucket();
            const { context, runAfter } = contextFor(ALICE, true, false, { reserves: false });
            const refused = await handleUploadRequest(context as never, createFor(10, "application/pdf", "knowledge"), bucket);

            expect(refused.status).toBe(413);
            expect(refused.headers.get("Tus-Resumable")).toBe("1.0.0");
            expect(refused.headers.get("Location")).toBeNull();
            expect(runAfter).toHaveBeenCalledOnce();
        });

        it("takes a knowledge create of up to 2 GiB only where the jobs path is open, keeps that on the reservation, and takes its chunks", async () => {
            const { bucket, objects } = fakeBucket();
            const { context, runMutation } = contextFor(ALICE, true, false, { bytes: 10 * 1024 * MB });
            const serve = async (request: Request, purpose: "chat" | "knowledge" | "reference-media" | undefined) =>
                await serveUserUpload({
                    bucket,
                    knowledgeJobs: async () => true,
                    purpose,
                    request,
                    scheduler: context.scheduler as never,
                    shardCtx: { ...context, ...context.forShard() } as never,
                    userId: ALICE,
                });
            const creating = async (size: number, type: string, purpose: "chat" | "knowledge" | "reference-media"): Promise<number> => {
                const response = await serve(createFor(size, type, purpose), purpose);

                return response.status;
            };

            expect(MAX_KNOWLEDGE_JOB_UPLOAD_BYTES).toBe(2 * 1024 * MB);
            expect(await creating(MAX_KNOWLEDGE_JOB_UPLOAD_BYTES + 1, "application/pdf", "knowledge")).toBe(413);
            // Every other purpose keeps its own cap.
            expect(await creating(25 * MB + 1, "application/pdf", "chat")).toBe(413);
            expect(await creating(50 * MB + 1, "video/mp4", "reference-media")).toBe(413);

            const created = await serve(createFor(MAX_KNOWLEDGE_JOB_UPLOAD_BYTES, "application/pdf", "knowledge"), "knowledge");

            expect(created.status).toBe(201);
            expect(runMutation).toHaveBeenCalledWith(
                internal.knowledge.uploads.reserveKnowledgeUpload,
                expect.objectContaining({ bytes: MAX_KNOWLEDGE_JOB_UPLOAD_BYTES, jobs: true }),
            );

            // A continuation names no purpose and keeps the ceiling it had: each chunk is small, and bounded by the declared length.
            const bytes = pdf(60 * MB);
            const large = await serve(createFor(bytes.byteLength, "application/pdf", "knowledge"), "knowledge");

            for (let offset = 0; offset < bytes.byteLength; offset += 5 * MB) {
                const chunk = await serve(patch(large.headers.get("Location")!, offset, bytes.subarray(offset, offset + 5 * MB)), undefined);

                expect(chunk.status).toBe(204);
            }

            const uploadId = large.headers.get("Location")!.split("/").pop()!.split("?", 1)[0]!;

            expect(objects.get(`knowledge/${ALICE}/${uploadId}`)?.bytes.byteLength).toBe(bytes.byteLength);
        });

        it("leaves a finished knowledge object alone when patched, or cancelled with nothing reserved", async () => {
            const { bucket, objects } = fakeBucket();
            const created = await send(bucket, ALICE, createFor(10, "application/pdf", "knowledge"));
            const location = created.headers.get("Location")!;
            const key = `knowledge/${ALICE}/${location.split("/").pop()!.split("?", 1)[0]!}`;

            await send(bucket, ALICE, patch(location, 0, pdf(10)));

            const written = objects.get(key)!.bytes;

            await send(bucket, ALICE, patch(location, 0, new Uint8Array(10).fill(1)));

            expect(objects.get(key)!.bytes).toStrictEqual(written);

            // The handler refuses to terminate a finished upload. One still reserved the route drops: see "terminating a knowledge upload".
            expect(await statusOf(bucket, ALICE, new Request(location, { headers: { "Tus-Resumable": "1.0.0" }, method: "DELETE" }))).toBe(400);
            expect(objects.get(key)!.bytes).toStrictEqual(written);
        });

        it("cannot complete a knowledge upload once its state was reaped", async () => {
            const { bucket, objects } = fakeBucket();
            const created = await send(bucket, ALICE, createFor(10, "application/pdf", "knowledge"));
            const location = created.headers.get("Location")!;
            const uploadId = location.split("/").pop()!.split("?", 1)[0]!;

            objects.delete(`${uploadStatePrefixFor(ALICE)}${uploadId}.json`);

            expect(await statusOf(bucket, ALICE, patch(location, 0, pdf(10)))).toBe(404);
            expect(objects.has(`knowledge/${ALICE}/${uploadId}`)).toBe(false);
        });

        it("is not swept with the staging objects", async () => {
            const { bucket, objects } = fakeBucket();
            const created = await send(bucket, ALICE, createFor(10, "application/pdf", "knowledge"));
            const location = created.headers.get("Location")!;
            const key = `knowledge/${ALICE}/${location.split("/").pop()!.split("?", 1)[0]!}`;

            await send(bucket, ALICE, patch(location, 0, pdf(10)));

            const { storage } = finalizeContext(bucket, objects);
            const list = async (prefix: string) => {
                const names = [...objects.keys()].filter((name) => name.startsWith(prefix));

                return {
                    objects: names.map((name) => {
                        return { key: name, uploaded: new Date(0) };
                    }),
                    truncated: false,
                };
            };

            // Everything under the caller's staging and state prefixes is old enough to go.
            expect(await purgeStagedUploads({ delete: storage.delete, download: storage.download, list } as never, ALICE, Date.now())).toBeGreaterThan(0);
            expect(objects.has(key)).toBe(true);
        });

        it("admits reference video and audio under reference-media, and refuses the same types under chat with 415", async () => {
            const { bucket } = fakeBucket();

            expect(await statusOf(bucket, ALICE, createFor(10, "video/mp4", "reference-media"))).toBe(201);
            expect(await statusOf(bucket, ALICE, createFor(10, "audio/mpeg", "reference-media"))).toBe(201);
            expect(await statusOf(bucket, ALICE, createFor(10, "video/mp4"))).toBe(415);
            expect(await statusOf(bucket, ALICE, createFor(10, "audio/mpeg", "chat"))).toBe(415);
        });

        it("caps reference creates by their own limits, and refuses non-reference types under reference-media", async () => {
            const { bucket } = fakeBucket();

            expect(await statusOf(bucket, ALICE, createFor(50 * MB + 1, "video/mp4", "reference-media"))).toBe(413);
            expect(await statusOf(bucket, ALICE, createFor(15 * MB + 1, "audio/wav", "reference-media"))).toBe(413);
            expect(await statusOf(bucket, ALICE, createFor(10, "application/pdf", "reference-media"))).toBe(415);
        });

        it("stamps a chat object chat and keeps it under the chat key", async () => {
            const { bucket, objects } = fakeBucket();
            const id = await upload(bucket, ALICE, pdf(10));

            expect(objects.get(stagingKeyFor(ALICE, id))?.customMetadata).toStrictEqual({ purpose: "chat" });
        });

        it("refuses a purpose on the public API's route, and names none otherwise", () => {
            expect(refuseDeclaredPurpose(new Request(`${ORIGIN}/api/v1/uploads?purpose=reference-media`, { method: "POST" }))?.status).toBe(400);
            expect(refuseDeclaredPurpose(new Request(`${ORIGIN}/api/v1/uploads?purpose=chat`, { method: "POST" }))?.status).toBe(400);
            expect(refuseDeclaredPurpose(new Request(`${ORIGIN}/api/v1/uploads?purpose=knowledge`, { method: "POST" }))?.status).toBe(400);
            expect(refuseDeclaredPurpose(new Request(`${ORIGIN}/api/v1/uploads`, { method: "POST" }))).toBeUndefined();
        });

        it("refuses a purpose it does not name, before storing anything", async () => {
            const { bucket, objects } = fakeBucket();

            expect(await statusOf(bucket, ALICE, createFor(10, "video/mp4", "everything"))).toBe(400);
            expect(objects.size).toBe(0);
        });

        it("carries a reference video through its PATCHes, which name no purpose", async () => {
            const { bucket, objects } = fakeBucket();
            const bytes = mp4(12 * MB);
            const created = await send(bucket, ALICE, createFor(bytes.byteLength, "video/mp4", "reference-media"));
            const location = created.headers.get("Location")!;

            for (let offset = 0; offset < bytes.byteLength; offset += 5 * MB) {
                expect(await statusOf(bucket, ALICE, patch(location, offset, bytes.subarray(offset, offset + 5 * MB)))).toBe(204);
            }

            // `Location` may carry the create's query; the object is named by the id alone.
            const id = location.split("/").pop()!.split("?", 1)[0]!;

            // The object sits under the reference-media key, stamped with its purpose.
            expect(objects.get(stagingKeyFor(ALICE, id, "reference-media"))?.contentType).toBe("video/mp4");
            expect(objects.get(stagingKeyFor(ALICE, id, "reference-media"))?.customMetadata).toStrictEqual({ purpose: "reference-media" });
        });
    });
});

describe("terminating a knowledge upload", () => {
    const FREE = KNOWLEDGE_QUOTA.free.maxBytes;
    const SIZE = 6 * MB;
    const FUNCTIONS = new Map<unknown, unknown>([
        [internal.knowledge.uploads.discardUnclaimedUpload, discardUnclaimedUpload],
        [internal.knowledge.uploads.findUploadedDocument, findUploadedDocument],
        [internal.knowledge.uploads.knowledgeUploadAllowance, knowledgeUploadAllowance],
        [internal.knowledge.uploads.reserveKnowledgeUpload, reserveKnowledgeUpload],
        [internal.knowledge.uploads.terminateKnowledgeUpload, terminateKnowledgeUpload],
    ]);

    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
        flagged.add(`knowledgeParserJobs:${ALICE}`);
    });

    afterEach(() => {
        flagged.clear();
        handlerRefusal.response = undefined;
        harness.close();
    });

    /** A caller's runners, the knowledge functions on the harness. */
    const run = (kind: "runMutation" | "runQuery") => async (reference: unknown, args: Record<string, unknown>) => {
        if (reference === internal.lib.rate_limiter_mutations.applyRateLimit) {
            return { ok: true };
        }

        if (reference === internal.auth.functions.getUserAuthFlagsQuery) {
            return { isAnonymous: false, plan: null, role: null };
        }

        return await harness.run(async (ctx: any) => await ctx[kind](FUNCTIONS.get(reference), args));
    };

    /** The route as `userId` reaches it. */
    const serve = async (bucket: R2UploadBucket, userId: string, request: Request): Promise<Response> => {
        const context = {
            auth: { getIdentity: async () => null, userId },
            forShard: () => {
                return { runMutation: run("runMutation"), runQuery: run("runQuery") };
            },
            scheduler: { runAfter: vi.fn(async () => "job") },
        };

        return await handleUploadRequest(context as never, request, bucket, undefined, { fetch: () => {} });
    };

    const terminate = async (bucket: R2UploadBucket, userId: string, location: string): Promise<Response> =>
        await serve(bucket, userId, new Request(location, { headers: { "Tus-Resumable": "1.0.0" }, method: "DELETE" }));

    /** ALICE's knowledge upload of {@link SIZE} bytes, with `sent` of them written. */
    const startUpload = async (bucket: R2UploadBucket, sent: number) => {
        const bytes = pdf(SIZE);
        const created = await serve(bucket, ALICE, createFor(SIZE, "application/pdf", "knowledge"));
        const location = created.headers.get("Location")!;
        const uploadId = location.split("/").pop()!.split("?", 1)[0]!;

        for (let offset = 0; offset < sent; offset += 5 * MB) {
            await serve(bucket, ALICE, patch(location, offset, bytes.subarray(offset, offset + 5 * MB)));
        }

        return { key: `knowledge/${ALICE}/${uploadId}`, location, uploadId };
    };

    const bytesLeft = async (): Promise<number> => {
        const { bytes } = await harness.run(async (ctx: any) => await ctx.runQuery(knowledgeUploadAllowance, { tier: "free", userId: ALICE }));

        return bytes as number;
    };

    const deletions = () =>
        harness.scheduler.list().filter((job) => job.functionPath === (internal.lib.storage_cleanup.deleteObjects as { __lunoraRef: string }).__lunoraRef);

    const deletedKeys = (): string[] => deletions().flatMap((job) => job.args.keys as string[]);

    it.each([
        ["part-written", 5 * MB],
        ["finished and not yet finalized", SIZE],
    ])("frees the quota of a %s upload at once and schedules its delete", async (_, sent) => {
        const { bucket } = fakeBucket();
        const { key, location, uploadId } = await startUpload(bucket, sent);

        await expect(bytesLeft()).resolves.toBe(FREE - SIZE);

        const response = await terminate(bucket, ALICE, location);

        expect(response.status).toBe(204);
        expect(response.headers.get("Tus-Resumable")).toBe("1.0.0");
        await expect(bytesLeft()).resolves.toBe(FREE);
        // At once, and the object again once a chunk's write lease has run out.
        expect(deletions().map((job) => [job.scheduledFor - job.enqueuedAt, job.args.keys])).toStrictEqual([
            [0, [key, `${uploadStatePrefixFor(ALICE)}${uploadId}.json`]],
            [UPLOAD_LEASE_MS, [key]],
        ]);
    });

    it("keeps the reservation while a chunk is still being written, and drops it once the chunk has let go", async () => {
        const { bucket, objects, uploads } = fakeBucket();
        const { key, location, uploadId } = await startUpload(bucket, 5 * MB);
        let body!: ReadableStreamDefaultController<Uint8Array>;
        const chunk = new Request(location, {
            body: new ReadableStream<Uint8Array>({
                start: (controller) => {
                    body = controller;
                    controller.enqueue(new Uint8Array(1024));
                },
            }),
            duplex: "half",
            headers: { "Content-Type": "application/offset+octet-stream", "Tus-Resumable": "1.0.0", "Upload-Offset": String(5 * MB) },
            method: "PATCH",
        } as RequestInit);
        const writing = serve(bucket, ALICE, chunk);
        const stateKey = `${uploadStatePrefixFor(ALICE)}${uploadId}.json`;

        await vi.waitFor(() => {
            expect(new TextDecoder().decode(objects.get(stateKey)?.bytes)).toContain('"lock"');
        });

        const refused = await terminate(bucket, ALICE, location);

        expect(refused.status).toBe(409);
        await expect(bytesLeft()).resolves.toBe(FREE - SIZE);
        expect(deletedKeys()).toStrictEqual([]);
        // The first part is in the bucket still, so its size has to go on counting.
        expect(uploads.size).toBe(1);

        body.error(new Error("The client went away"));
        await writing;

        const again = await terminate(bucket, ALICE, location);

        expect(again.status).toBe(204);
        expect(uploads.size).toBe(0);
        await expect(bytesLeft()).resolves.toBe(FREE);
        expect(deletedKeys()).toStrictEqual([key, stateKey, key]);
    });

    it("keeps the reservation when the handler's 400 is about something else", async () => {
        const { bucket } = fakeBucket();
        const { location } = await startUpload(bucket, SIZE);

        handlerRefusal.response = Response.json({ error: { message: "Something else is wrong" } }, { status: 400 });

        const response = await terminate(bucket, ALICE, location);

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toStrictEqual({ error: { message: "Something else is wrong" } });
        await expect(bytesLeft()).resolves.toBe(FREE - SIZE);
        expect(deletedKeys()).toStrictEqual([]);
    });

    it("refuses the finalize of a terminated upload as expired, and writes no row", async () => {
        const { bucket } = fakeBucket();
        const { location, uploadId } = await startUpload(bucket, SIZE);

        const terminated = await terminate(bucket, ALICE, location);

        expect(terminated.status).toBe(204);

        const context = { auth: { getIdentity: async () => null }, runMutation: run("runMutation"), runQuery: run("runQuery"), storage: {} };

        await expect(finalizeUploadedDocument(context as never, { tier: "free", userId: ALICE }, { filename: "doc.pdf", uploadId })).rejects.toMatchObject({
            data: { code: CHAT_UPLOAD_EXPIRED },
        });
        await expect(harness.run(async (ctx: any) => await ctx.db.query("knowledgeFiles").collect())).resolves.toStrictEqual([]);
    });

    it("lets the upload's reap run after a terminate without touching anything else", async () => {
        const { bucket } = fakeBucket();
        const { key, location, uploadId } = await startUpload(bucket, SIZE);
        const other = await startUpload(bucket, 5 * MB);

        await terminate(bucket, ALICE, location);

        const before = deletedKeys().length;
        const runAfter = vi.fn(async () => "job");

        // The state went with the terminate, so the reap finds nothing to wait for.
        await (reapKnowledgeUpload as unknown as { handler: (context: unknown, input: unknown) => Promise<null> }).handler(
            { runMutation: run("runMutation"), scheduler: { runAfter }, storage: { head: async () => null } },
            { createdAt: Date.now(), uploadId, userId: ALICE },
        );

        expect(runAfter).not.toHaveBeenCalled();
        expect(deletedKeys().slice(before)).toStrictEqual([key, `${uploadStatePrefixFor(ALICE)}${uploadId}.json`]);
        expect(deletedKeys()).not.toContain(other.key);
        await expect(bytesLeft()).resolves.toBe(FREE - SIZE);
    });

    it("deletes nothing after the finalize, and keeps the row's object", async () => {
        const { bucket, objects } = fakeBucket();
        const { key, location, uploadId } = await startUpload(bucket, SIZE);

        // The insert the finalize ends in: it consumes the reservation.
        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(insertUploadedDocument, {
                    mimeType: "application/pdf",
                    name: "doc.pdf",
                    size: SIZE,
                    storageKey: key,
                    tier: "free",
                    uploadId,
                    userId: ALICE,
                }),
        );

        const response = await terminate(bucket, ALICE, location);

        expect(response.status).toBe(400);
        expect(objects.get(key)?.bytes.byteLength).toBe(SIZE);
        expect(deletedKeys()).toStrictEqual([]);
    });

    it("answers another user's terminate with 404 and keeps the reservation", async () => {
        const { bucket } = fakeBucket();
        const { location } = await startUpload(bucket, SIZE);
        const response = await terminate(bucket, BOB, location);

        expect(response.status).toBe(404);
        await expect(bytesLeft()).resolves.toBe(FREE - SIZE);
        expect(deletedKeys()).toStrictEqual([]);
    });

    it("answers a second terminate with 404 and schedules nothing more", async () => {
        const { bucket } = fakeBucket();
        const { location } = await startUpload(bucket, 5 * MB);

        await terminate(bucket, ALICE, location);

        const again = await terminate(bucket, ALICE, location);

        expect(again.status).toBe(404);
        expect(deletedKeys()).toHaveLength(3);
    });

    it("leaves a chat upload's terminate to the handler", async () => {
        const { bucket, objects } = fakeBucket();
        const created = await serve(bucket, ALICE, create(10, "application/pdf"));
        const response = await terminate(bucket, ALICE, created.headers.get("Location")!);

        expect(response.status).toBe(204);
        expect([...objects.keys()]).toStrictEqual([]);
        expect(deletedKeys()).toStrictEqual([]);
    });
});

/** The storage calls finalize makes, over the same fake bucket the TUS chunks were written to. */
const finalizeContext = (
    bucket: R2UploadBucket,
    objects: Map<string, { bytes: Uint8Array; contentType?: string; customMetadata?: Record<string, string> }>,
) => {
    const r2 = bucket as unknown as { createMultipartUpload: (key: string, options: object) => Promise<unknown> };
    const storage = {
        createMultipartUpload: async (key: string, options: { contentType?: string }) =>
            await r2.createMultipartUpload(key, { httpMetadata: { contentType: options.contentType } }),
        delete: async (key: string) => {
            objects.delete(key);
        },
        download: async (key: string, options?: { range?: { length: number; offset: number } }) => {
            const object = objects.get(key);

            if (!object) {
                return null;
            }

            const { length = object.bytes.byteLength, offset = 0 } = options?.range ?? {};

            return { body: new Blob([object.bytes.slice(offset, offset + length)]).stream(), etag: "etag", size: object.bytes.byteLength };
        },
        getSignedUrl: async (key: string) => `https://files.example/${key}`,
        head: async (key: string) => {
            const object = objects.get(key);

            return (
                object && {
                    customMetadata: object.customMetadata,
                    etag: "etag",
                    httpMetadata: { contentType: object.contentType },
                    size: object.bytes.byteLength,
                }
            );
        },
        store: async (key: string) => {
            return { etag: "etag", httpEtag: '"etag"', key };
        },
    };
    const runMutation = vi.fn(async (reference: unknown) =>
        reference === internal.agent.files.useExistingFile ? null : { fileId: "file-1", storageId: "agent-files/stored" },
    );

    return { runMutation, storage };
};

describe("a reference-media upload, from its create to finalize", () => {
    beforeAll(() => {
        Object.defineProperty(crypto, "DigestStream", { configurable: true, value: DigestStreamShim });
    });

    it.each([
        ["one PATCH", 64 * 1024],
        ["a multipart upload, past one 5 MiB part", 6 * MB],
    ])("writes %s under the reference-media key, and finalize takes that object", async (_, size) => {
        const { bucket, objects } = fakeBucket();
        const bytes = mp4(size);
        const created = await send(bucket, ALICE, createFor(bytes.byteLength, "video/mp4", "reference-media"));

        expect(created.status).toBe(201);

        const location = created.headers.get("Location")!;
        // The continuations name the upload by id alone, and carry no purpose.
        const uploadId = location.split("/").pop()!.split("?", 1)[0]!;
        const key = stagingKeyFor(ALICE, uploadId, "reference-media");

        for (let offset = 0; offset < bytes.byteLength; offset += 5 * MB) {
            expect(await statusOf(bucket, ALICE, patch(location, offset, bytes.subarray(offset, offset + 5 * MB)))).toBe(204);

            const head = await send(bucket, ALICE, new Request(location, { headers: { "Tus-Resumable": "1.0.0" }, method: "HEAD" }));

            expect(head.headers.get("Upload-Offset")).toBe(String(Math.min(offset + 5 * MB, bytes.byteLength)));
        }

        expect(objects.get(key)?.customMetadata).toStrictEqual({ purpose: "reference-media" });
        expect(objects.has(`${stagingPrefixFor(ALICE)}${uploadId}`)).toBe(false);

        const finalized = await finalizeStagedReferenceMedia(finalizeContext(bucket, objects) as never, ALICE, { filename: "clip.mp4", uploadId });

        expect(finalized.fileId).toBe("file-1");
        expect(objects.has(key)).toBe(false);
    });

    it("deletes a part-written reference-media upload by the id its create named, and leaves no object or state under it", async () => {
        const { bucket, objects } = fakeBucket();
        const bytes = mp4(6 * MB);
        const created = await send(bucket, ALICE, createFor(bytes.byteLength, "video/mp4", "reference-media"));
        const location = created.headers.get("Location")!;
        const uploadId = location.split("/").pop()!.split("?", 1)[0]!;

        expect(await statusOf(bucket, ALICE, patch(location, 0, bytes.subarray(0, 5 * MB)))).toBe(204);
        expect(await statusOf(bucket, ALICE, new Request(location, { headers: { "Tus-Resumable": "1.0.0" }, method: "DELETE" }))).toBe(204);

        expect(objects.has(stagingKeyFor(ALICE, uploadId, "reference-media"))).toBe(false);
        expect(objects.has(`${stagingPrefixFor(ALICE)}${uploadId}`)).toBe(false);
        expect([...objects.keys()].filter((key) => key.startsWith(uploadStatePrefixFor(ALICE)))).toStrictEqual([]);
    });
});

describe("a chat document over 25 MB", () => {
    afterEach(() => {
        flagged.clear();
    });

    const createChat = async (bucket: R2UploadBucket, size: number, type: string, bound = true) => {
        const { context, runAfter } = contextFor(ALICE);
        const response = await handleUploadRequest(context as never, createFor(size, type), bucket, undefined, bound ? { fetch: vi.fn() } : undefined);

        return { response, runAfter };
    };

    it.each([
        ["the chat flag and the binding", "documentParserJobs", true, 201],
        ["no flag", undefined, true, 413],
        ["only the knowledge flag", "knowledgeParserJobs", true, 413],
        ["no binding", "documentParserJobs", false, 413],
    ])("is admitted at the create only with %s", async (_, flag, bound, status) => {
        if (flag) {
            flagged.add(`${flag}:${ALICE}`);
        }

        const { response } = await createChat(fakeBucket().bucket, 26 * MB, "application/pdf", bound);

        expect(response.status).toBe(status);
    });

    it.each([
        ["an image", "image/png", 21 * MB, 413],
        ["a video, which a chat does not take", "video/mp4", 26 * MB, 413],
        ["a document nothing reads", "application/javascript", 26 * MB, 413],
    ])("leaves the cap of %s alone", async (_, type, size, status) => {
        flagged.add(`documentParserJobs:${ALICE}`);

        const { response } = await createChat(fakeBucket().bucket, size, type);

        expect(response.status).toBe(status);
    });

    it("may weigh 2 GiB and no more", async () => {
        flagged.add(`documentParserJobs:${ALICE}`);

        const atCap = await createChat(fakeBucket().bucket, MAX_JOB_DOCUMENT_BYTES, "application/pdf");
        const overCap = await createChat(fakeBucket().bucket, MAX_JOB_DOCUMENT_BYTES + 1, "application/pdf");

        expect(atCap.response.status).toBe(201);
        expect(overCap.response.status).toBe(413);
    });

    it("takes its chunks past 50 MiB, and is reaped after a day rather than an hour", async () => {
        flagged.add(`documentParserJobs:${ALICE}`);

        const { bucket, objects } = fakeBucket();
        const bytes = pdf(60 * MB);
        const { response, runAfter } = await createChat(bucket, bytes.byteLength, "application/pdf");

        expect(response.status).toBe(201);
        expect(runAfter).toHaveBeenCalledWith(LARGE_STAGING_TTL_MS, internal.lib.storage_cleanup.deleteObjects, expect.anything());

        const location = response.headers.get("Location")!;

        // A continuation names no purpose and needs no gate: the length was decided at the create.
        for (let offset = 0; offset < bytes.byteLength; offset += 5 * MB) {
            expect(await statusOf(bucket, ALICE, patch(location, offset, bytes.subarray(offset, offset + 5 * MB)))).toBe(204);
        }

        const uploadId = location.split("/").pop()!;

        expect(objects.get(stagingKeyFor(ALICE, uploadId))?.bytes.byteLength).toBe(bytes.byteLength);
    });
});
