import { afterEach, describe, expect, it, vi } from "vitest";

import type { UploadInput } from "./upload-file";
import { CREATE_TIMEOUT_MS, uploadChatFile, uploadFailureOf } from "./upload-file";

const FILE = { name: "Bericht März.pdf", size: 12, type: "application/pdf", uri: "file:///cache/file" };

const inputOf = (overrides: Partial<UploadInput> = {}) => {
    return {
        fetch: vi.fn(async (_url: string, _init?: RequestInit) => new Response(undefined, { headers: { Location: "https://elsewhere.example/uploads/up-1?x=1" }, status: 201 })),
        file: FILE,
        finalize: vi.fn(async () => {
            return { fileId: "file-1" };
        }),
        jwt: "jwt",
        lunoraUrl: "https://lunora.example",
        sendBytes: vi.fn(async (_input: Parameters<UploadInput["sendBytes"]>[0]) => {
            return { status: 204 };
        }),
        signal: new AbortController().signal,
        ...overrides,
    };
};

afterEach(() => {
    vi.useRealTimers();
});

describe(uploadChatFile, () => {
    it("declares the file, sends its bytes from disk to the app's own backend, and finalizes it", async () => {
        const input = inputOf();

        await expect(uploadChatFile(input)).resolves.toBe("file-1");

        expect(input.fetch).toHaveBeenCalledWith("https://lunora.example/uploads", expect.objectContaining({
            headers: { Authorization: "Bearer jwt", "Tus-Resumable": "1.0.0", "Upload-Length": "12", "Upload-Metadata": `mimeType ${btoa("application/pdf")}` },
            method: "POST",
        }));
        // The token never follows the address the answer named.
        expect(input.sendBytes).toHaveBeenCalledWith(expect.objectContaining({
            headers: { Authorization: "Bearer jwt", "Content-Type": "application/offset+octet-stream", "Tus-Resumable": "1.0.0", "Upload-Offset": "0" },
            uri: FILE.uri,
            url: "https://lunora.example/uploads/up-1",
        }));
        expect(input.finalize).toHaveBeenCalledWith({ filename: "Bericht März.pdf", uploadId: "up-1" });
    });

    it.each([
        { reason: "refused", status: 415 },
        { reason: "refused", status: 413 },
        { reason: "failed", status: 429 },
    ])("ends as $reason on a $status, before any bytes go out", async ({ reason, status }) => {
        const input = inputOf({ fetch: async () => new Response(undefined, { status }) });

        await expect(uploadChatFile(input)).rejects.toMatchObject({ reason });
        expect(input.sendBytes).not.toHaveBeenCalled();
    });

    it("gives up on a create that never answers", async () => {
        vi.useFakeTimers();

        const input = inputOf({
            fetch: async (_url, init) => await new Promise<never>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => {
                    reject(new Error("aborted"));
                });
            }),
        });
        const failed = expect(uploadChatFile(input)).rejects.toThrow("aborted");

        await vi.advanceTimersByTimeAsync(CREATE_TIMEOUT_MS);
        await failed;
    });

    it("finalizes nothing that did not arrive", async () => {
        const input = inputOf({ sendBytes: async () => {
            return { status: 500 };
        } });

        await expect(uploadChatFile(input)).rejects.toThrow("failed");
        expect(input.finalize).not.toHaveBeenCalled();
    });

    it("reads a finalize the server refused for the file itself as refused", () => {
        expect(uploadFailureOf({ data: { code: "CHAT_UPLOAD_CONTENT_MISMATCH" } })).toBe("refused");
        expect(uploadFailureOf({ data: { code: "CHAT_UPLOAD_EXPIRED" } })).toBe("failed");
    });
});
