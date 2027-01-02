/**
 * An upload dropped unfinished leaves no parts behind: whatever deletes its state aborts the multipart upload the state names.
 * The state is the one `@lunora/storage`'s real handler writes, over an in-memory bucket.
 */
import type { R2UploadBucket } from "@lunora/storage/upload";
import { describe, expect, it, vi } from "vitest";

import { fakeBucket } from "../../test/fake-upload-bucket";
import { purgeStagedUploads } from "./chat-upload";
import { STAGING_TTL_MS, stagingKeyFor, type UploadPurpose, uploadStateKeyFor } from "./chat-upload-staging";
import { deleteObjects } from "./storage-cleanup";
import { UPLOAD_PATH } from "./upload-paths";
import { createUserUploadHandler } from "./upload-route";

const ALICE = "user-alice";
const MB = 1024 * 1024;

/** The action's `ctx.storage`, as far as a deletion uses it, over the bucket the upload was written to. */
const storageOver = (bucket: R2UploadBucket) => {
    const r2 = bucket as unknown as {
        delete: (key: string) => Promise<void>;
        get: (key: string) => Promise<null | { body: ReadableStream }>;
        list: (options: { prefix: string }) => Promise<{ objects: { key: string; uploaded: Date }[]; truncated: boolean }>;
        resumeMultipartUpload: (key: string, uploadId: string) => { abort: () => Promise<void> };
    };

    return {
        delete: vi.fn(async (key: string) => await r2.delete(key)),
        download: vi.fn(async (key: string) => await r2.get(key)),
        list: async (prefix: string) => await r2.list({ prefix }),
        resumeMultipartUpload: vi.fn((key: string, uploadId: string) => r2.resumeMultipartUpload(key, uploadId)),
    };
};

/** A 6 MB upload of `purpose` with `sent` bytes written, by the real handler: past 5 MiB it holds an open multipart upload. */
const startUpload = async (purpose: UploadPurpose, sent: number) => {
    const fake = fakeBucket();
    const serve = async (request: Request, declared: UploadPurpose | undefined) =>
        await createUserUploadHandler({
            admitCreate: async () => undefined,
            bucket: fake.bucket,
            knowledgeCap: async () => 10 * MB,
            onCreated: async () => {},
            purpose: declared,
            userId: ALICE,
        }).fetch(request);
    const created = await serve(
        new Request(`http://localhost:8788${UPLOAD_PATH}`, {
            headers: { "Tus-Resumable": "1.0.0", "Upload-Length": String(6 * MB), "Upload-Metadata": `filetype ${btoa("application/pdf")}` },
            method: "POST",
        }),
        purpose,
    );
    const location = created.headers.get("Location")!;
    const uploadId = location.split("/").pop()!;

    await serve(
        new Request(location, {
            body: new Uint8Array(sent),
            headers: { "Content-Type": "application/offset+octet-stream", "Tus-Resumable": "1.0.0", "Upload-Offset": "0" },
            method: "PATCH",
        }),
        undefined,
    );

    return { ...fake, key: stagingKeyFor(ALICE, uploadId, purpose), stateKey: uploadStateKeyFor(ALICE, uploadId), storage: storageOver(fake.bucket) };
};

const runDeleteObjects = async (storage: ReturnType<typeof storageOver>, keys: string[]) =>
    await (deleteObjects as unknown as { handler: (context: unknown, input: unknown) => Promise<void> }).handler({ runMutation: vi.fn(), storage }, { keys });

describe("deleteObjects", () => {
    it("aborts the multipart upload of an unfinished upload before its state goes", async () => {
        const { key, objects, stateKey, storage, uploads } = await startUpload("knowledge", 5 * MB);

        expect(uploads.size).toBe(1);

        await runDeleteObjects(storage, [key, stateKey]);

        expect(uploads.size).toBe(0);
        expect(objects.has(stateKey)).toBe(false);
        expect(storage.resumeMultipartUpload).toHaveBeenCalledWith(key, expect.any(String));
        expect(storage.resumeMultipartUpload.mock.invocationCallOrder[0]).toBeLessThan(storage.delete.mock.invocationCallOrder[0]!);
    });

    it("deletes the state even when the abort fails", async () => {
        const { key, objects, stateKey, storage } = await startUpload("knowledge", 5 * MB);

        storage.resumeMultipartUpload.mockReturnValue({
            abort: async () => {
                throw new Error("NoSuchUpload");
            },
        });

        await runDeleteObjects(storage, [key, stateKey]);

        expect(objects.has(stateKey)).toBe(false);
    });

    it("aborts nothing for a finished upload", async () => {
        const { key, stateKey, storage } = await startUpload("knowledge", 6 * MB);

        await runDeleteObjects(storage, [key, stateKey]);

        expect(storage.resumeMultipartUpload).not.toHaveBeenCalled();
    });

    it("reads no object that is not an upload's state", async () => {
        const { key, stateKey, storage } = await startUpload("knowledge", 5 * MB);

        await runDeleteObjects(storage, [key, stateKey.replace(".json", "/segment.json"), "vault/user-alice/file.json"]);

        expect(storage.download).not.toHaveBeenCalled();
    });
});

describe(purgeStagedUploads, () => {
    it.each(["knowledge", "chat"] as const)("aborts the multipart upload of an abandoned %s upload with its state", async (purpose) => {
        const { objects, stateKey, storage, uploads } = await startUpload(purpose, 5 * MB);

        await purgeStagedUploads(storage as never, ALICE, Date.now() + STAGING_TTL_MS + 1000);

        expect(uploads.size).toBe(0);
        expect(objects.has(stateKey)).toBe(false);
    });

    it("leaves an upload still being written", async () => {
        const { objects, stateKey, storage, uploads } = await startUpload("knowledge", 5 * MB);

        await purgeStagedUploads(storage as never, ALICE, Date.now());

        expect(uploads.size).toBe(1);
        expect(objects.has(stateKey)).toBe(true);
    });
});
