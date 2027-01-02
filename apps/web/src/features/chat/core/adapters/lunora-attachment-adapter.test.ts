import { api } from "@neore/backend/api";
import { UPLOAD_ALLOWED_MIME } from "@neore/backend/upload-file-types";
import { attachmentContentType } from "@neore/client-runtime";
import { TEXT_PREVIEW_EXTENSIONS } from "@neore/ui/components/file-renderers/file-type-utilities";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { HeicConverterUnavailableError } from "@/lib/upload/heic-worker-client";
import { ORIGINAL_IMAGE_MAX_BYTES, ORIGINAL_IMAGE_MAX_EDGE } from "@/lib/upload/original-image-limits";
import { UploadFailedError } from "@/lib/upload/upload-error";

import {
    ATTACHMENT_ACCEPT,
    ATTACHMENT_ALLOWED_TYPES,
    ATTACHMENT_DOCUMENT_SUFFIXES,
    attachmentSizeLimit,
    attachmentTextChars,
    AttachmentTooLargeError,
    AttachmentUploadError,
    createLunoraAttachmentAdapter,
    uploadChatAttachment,
    uploadedAttachment,
} from "./lunora-attachment-adapter";

const { downscaleOversizedImage, uploadFile } = vi.hoisted(() => {
    return { downscaleOversizedImage: vi.fn(async (file: File) => file), uploadFile: vi.fn() };
});

vi.mock(import("@/lib/upload/image-downscale"), async (importOriginal) => {
    return { ...(await importOriginal()), downscaleOversizedImage };
});

vi.mock(import("@/lib/upload/upload-file"), () => {
    return { uploadFile };
});

const { heicToJpegBlob, isSafariUserAgent } = vi.hoisted(() => {
    return {
        heicToJpegBlob: vi.fn(async () => new Blob(["jpeg bytes"], { type: "image/jpeg" })),
        isSafariUserAgent: vi.fn(() => true),
    };
});

vi.mock("@/lib/upload/heic-decode", () => {
    return { heicToJpegBlob };
});

vi.mock("@/features/local-models/lib/local-errors", () => {
    return { isSafariUserAgent };
});

const MB = 1024 * 1024;
const UPLOAD_ID = "upload-1";

/** A Lunora client whose finalize action answers like the backend. */
const client = (overrides: { finalize?: () => Promise<unknown> } = {}) => {
    const action = vi.fn(async (reference: unknown) => {
        if (reference === api.file.finalizeChatUpload) {
            return await (overrides.finalize?.() ?? { fileId: "file-1", url: "http://localhost:8788/agent-files/h?sig=r" });
        }

        throw new Error("unexpected action");
    });

    return { action, lunora: { action } as never };
};

const serverError = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), { data: { code, ...extra } });

beforeEach(() => {
    uploadFile.mockReset();
    uploadFile.mockImplementation(async (_file: File, options: { onProgress?: (percent: number) => void }) => {
        options.onProgress?.(50);
        options.onProgress?.(100);

        return UPLOAD_ID;
    });
    isSafariUserAgent.mockReturnValue(true);
});

afterEach(() => {
    vi.unstubAllGlobals();
    useUIStateStore.setState((state) => {
        return { preferences: { ...state.preferences, resizeOffUsers: undefined } };
    });
});

describe(uploadChatAttachment, () => {
    it("uploads the bytes to the upload route with progress, then finalizes the upload id", async () => {
        const { action, lunora } = client();
        const file = new File(["%PDF-1.7"], "report.pdf", { type: "application/pdf" });
        const progress: number[] = [];

        await expect(
            uploadChatAttachment(lunora, file, {
                onProgress: (percent) => {
                    progress.push(percent);
                },
            }),
        ).resolves.toStrictEqual({
            fileId: "file-1",
            url: expect.any(String),
        });

        expect(uploadFile).toHaveBeenCalledWith(file, expect.objectContaining({ contentType: "application/pdf" }));
        expect(action).toHaveBeenCalledOnce();
        expect(action).toHaveBeenCalledWith(api.file.finalizeChatUpload, { filename: "report.pdf", uploadId: UPLOAD_ID });
        // The transfer fills the bar to 95%; finalize is the rest.
        expect(progress).toStrictEqual([48, 95]);
    });

    it("never sends the bytes through an RPC", async () => {
        const { action, lunora } = client();

        await uploadChatAttachment(lunora, new File(["x".repeat(2 * MB)], "big.txt", { type: "text/plain" }));

        for (const [, args] of action.mock.calls as unknown as [unknown, Record<string, unknown>][]) {
            expect(Object.values(args).some((value) => value instanceof ArrayBuffer || value instanceof Blob)).toBe(false);
        }
    });

    it.each([
        [new UploadFailedError("expired", 404), AttachmentUploadError, "expired"],
        [new UploadFailedError("unsupported", 415), AttachmentUploadError, "unsupported"],
        [new UploadFailedError("network", 0), AttachmentUploadError, "failed"],
        [new UploadFailedError("rejected", 500), AttachmentUploadError, "failed"],
    ])("words a failed upload (%s)", async (failure, type, reason) => {
        uploadFile.mockRejectedValueOnce(failure);

        const error = await uploadChatAttachment(client().lunora, new File(["x"], "a.pdf", { type: "application/pdf" })).catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(type);
        expect(error).toMatchObject({ fileName: "a.pdf", reason });
    });

    it("turns a 413 from the upload route into the too-large error with the kind's limit", async () => {
        uploadFile.mockRejectedValueOnce(new UploadFailedError("too-large", 413));

        const error = await uploadChatAttachment(client().lunora, new File(["x"], "a.pdf", { type: "application/pdf" })).catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(AttachmentTooLargeError);
        expect(error).toMatchObject({ isDocument: true, maxMegabytes: 25 });
    });

    it.each([
        ["CHAT_UPLOAD_EXPIRED", "expired"],
        ["CHAT_UPLOAD_UNSUPPORTED_TYPE", "unsupported"],
        ["CHAT_UPLOAD_CONTENT_MISMATCH", "content-mismatch"],
    ])("words the backend's %s", async (code, reason) => {
        const { lunora } = client({
            finalize: async () => {
                throw serverError(code);
            },
        });
        const error = await uploadChatAttachment(lunora, new File(["x"], "a.pdf", { type: "application/pdf" })).catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(AttachmentUploadError);
        expect(error).toMatchObject({ reason });
    });

    it("words the backend's too-large refusal with the limit it names", async () => {
        const { lunora } = client({
            finalize: async () => {
                throw serverError("CHAT_UPLOAD_TOO_LARGE", { maxBytes: 20 * MB });
            },
        });
        const error = await uploadChatAttachment(lunora, new File(["x"], "a.png", { type: "image/png" })).catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(AttachmentTooLargeError);
        expect(error).toMatchObject({ isDocument: false, maxMegabytes: 20 });
    });
});

describe(createLunoraAttachmentAdapter, () => {
    it("refuses an oversized document before uploading anything", async () => {
        const { action, lunora } = client();
        const adapter = createLunoraAttachmentAdapter(lunora);
        const file = new File(["x"], "huge.pdf", { type: "application/pdf" });

        Object.defineProperty(file, "size", { value: 25 * MB + 1 });

        await expect(adapter.upload({ file })).rejects.toBeInstanceOf(AttachmentTooLargeError);
        expect(uploadFile).not.toHaveBeenCalled();
        expect(action).not.toHaveBeenCalled();
    });

    it("converts a HEIC photo to JPEG before it is decoded and uploaded, in Safari", async () => {
        isSafariUserAgent.mockReturnValue(true);
        const adapter = createLunoraAttachmentAdapter(client().lunora);
        const file = new File(["heic"], "IMG_9.HEIC", { type: "image/heic" });

        await adapter.upload({ file });

        expect(downscaleOversizedImage).toHaveBeenCalledWith(expect.objectContaining({ name: "IMG_9.jpg", type: "image/jpeg" }));
        expect(uploadFile).toHaveBeenCalledWith(expect.objectContaining({ name: "IMG_9.jpg", type: "image/jpeg" }), expect.anything());
    });

    it("downscales a converted photo that is over the cap, rather than refusing its JPEG before the downscaler runs", async () => {
        isSafariUserAgent.mockReturnValue(true);
        heicToJpegBlob.mockResolvedValueOnce(new Blob([new Uint8Array(21 * MB)], { type: "image/jpeg" }));
        downscaleOversizedImage.mockResolvedValueOnce(new File(["small"], "IMG_11.jpg", { type: "image/jpeg" }));
        const adapter = createLunoraAttachmentAdapter(client().lunora);
        const file = new File(["heic"], "IMG_11.HEIC", { type: "image/heic" });

        await expect(adapter.upload({ file })).resolves.toBeDefined();
        expect(downscaleOversizedImage).toHaveBeenCalledWith(expect.objectContaining({ name: "IMG_11.jpg" }));
    });

    it("sends a HEIC photo unchanged in a browser that can neither decode it nor run our decoder, and the server's refusal rejects the upload", async () => {
        isSafariUserAgent.mockReturnValue(false);
        heicToJpegBlob.mockClear();
        const { lunora } = client({
            finalize: async () => {
                throw serverError("CHAT_UPLOAD_UNSUPPORTED_TYPE");
            },
        });
        const adapter = createLunoraAttachmentAdapter(lunora);
        const file = new File(["heic"], "IMG_10.HEIC", { type: "image/heic" });

        const error = await adapter.upload({ file }).catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(AttachmentUploadError);
        expect(error).toMatchObject({ fileName: "IMG_10.HEIC", reason: "unsupported" });
        expect(heicToJpegBlob).not.toHaveBeenCalled();
        expect(uploadFile).toHaveBeenCalledWith(file, expect.objectContaining({ contentType: "image/heic" }));
    });

    it("refuses a HEIC photo over the source ceiling before it is decoded", async () => {
        heicToJpegBlob.mockClear();
        const adapter = createLunoraAttachmentAdapter(client().lunora);
        const file = new File(["heic"], "huge.heic", { type: "image/heic" });

        Object.defineProperty(file, "size", { value: 60 * MB });

        await expect(adapter.upload({ file })).rejects.toBeInstanceOf(AttachmentTooLargeError);
        expect(heicToJpegBlob).not.toHaveBeenCalled();
    });

    it("refuses a HEIC photo the decoder cannot read as an unsupported attachment", async () => {
        heicToJpegBlob.mockRejectedValueOnce(new Error("broken"));
        const adapter = createLunoraAttachmentAdapter(client().lunora);

        await expect(adapter.upload({ file: new File(["x"], "broken.heic", { type: "image/heic" }) })).rejects.toBeInstanceOf(AttachmentUploadError);
    });

    it("asks for another try when the converter itself could not be loaded", async () => {
        heicToJpegBlob.mockRejectedValueOnce(new HeicConverterUnavailableError("offline"));
        const adapter = createLunoraAttachmentAdapter(client().lunora);

        await expect(adapter.upload({ file: new File(["x"], "photo.heic", { type: "image/heic" }) })).rejects.toMatchObject({ reason: "failed" });
    });

    it("refuses an image over the cap before it is decoded", async () => {
        const adapter = createLunoraAttachmentAdapter(client().lunora);
        const file = new File(["x"], "huge.png", { type: "image/png" });

        Object.defineProperty(file, "size", { value: 25 * MB });

        await expect(adapter.upload({ file })).rejects.toBeInstanceOf(AttachmentTooLargeError);
        expect(downscaleOversizedImage).not.toHaveBeenCalled();
    });

    it("hands an image within the cap to the downscaler", async () => {
        const adapter = createLunoraAttachmentAdapter(client().lunora);
        const file = new File(["x"], "photo.jpg", { type: "image/jpeg" });

        await adapter.upload({ file });

        expect(downscaleOversizedImage).toHaveBeenCalledWith(file);
    });

    describe("with image resizing switched off", () => {
        const USER = "user-1";

        /** An adapter for the signed-in `USER`: the account's own choice is the one it reads. */
        const asUser = (userId: string | null = USER) => createLunoraAttachmentAdapter(client().lunora, () => userId ?? undefined);

        const switchOff = () => {
            useUIStateStore.setState((state) => {
                return { preferences: { ...state.preferences, resizeOffUsers: { [USER]: true } } };
            });
        };

        /** A PNG of the given pixel size: the signature and an IHDR chunk, then `bytes` of filler (judged by header and weight alone). */
        const pngOf = (width: number, height: number, bytes = 64): File => {
            const data = new Uint8Array(Math.max(bytes, 33));
            const view = new DataView(data.buffer);

            data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
            view.setUint32(16, width);
            view.setUint32(20, height);

            return new File([data], "photo.png", { type: "image/png" });
        };

        /** An opaque PNG: its first chunks end at the image data, so the resizer would re-encode it when it is heavy enough. */
        const opaquePngOf = (width: number, height: number, bytes: number): File => {
            const data = new Uint8Array(bytes);
            const view = new DataView(data.buffer);

            data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
            view.setUint32(8, 13);
            data.set([...new TextEncoder().encode("IHDR")], 12);
            view.setUint32(16, width);
            view.setUint32(20, height);
            data[24] = 8;
            data[25] = 2;
            view.setUint32(33, bytes - 45);
            data.set([...new TextEncoder().encode("IDAT")], 37);

            return new File([data], "photo.png", { type: "image/png" });
        };

        it("still downscales when the setting was never touched", async () => {
            const adapter = asUser();
            const file = pngOf(4000, 3000);

            await adapter.upload({ file });

            expect(downscaleOversizedImage).toHaveBeenCalledWith(file);
        });

        it("uploads the original and never calls the downscaler", async () => {
            switchOff();

            const adapter = asUser();
            const file = pngOf(1600, 1200);

            await adapter.upload({ file });

            expect(downscaleOversizedImage).not.toHaveBeenCalled();
            expect(uploadFile).toHaveBeenCalledWith(file, expect.anything());
        });

        it("reads the setting when the photo is added, not when the adapter was built", async () => {
            const adapter = asUser();

            switchOff();
            await adapter.upload({ file: pngOf(800, 600) });

            expect(downscaleOversizedImage).not.toHaveBeenCalled();
        });

        it("refuses an image over the provider weight limit and names that limit", async () => {
            switchOff();

            const adapter = asUser();
            const error = await adapter.upload({ file: pngOf(1000, 1000, ORIGINAL_IMAGE_MAX_BYTES + 1) }).catch((error_: unknown) => error_);

            expect(error).toBeInstanceOf(AttachmentTooLargeError);
            expect(error).toMatchObject({ fileName: "photo.png", refusal: { limit: "bytes", maxBytes: ORIGINAL_IMAGE_MAX_BYTES } });
            expect(uploadFile).not.toHaveBeenCalled();
            expect(downscaleOversizedImage).not.toHaveBeenCalled();
        });

        it("refuses an image over the provider side limit and names that limit", async () => {
            switchOff();

            const adapter = asUser();
            const error = await adapter.upload({ file: pngOf(ORIGINAL_IMAGE_MAX_EDGE + 1, 800) }).catch((error_: unknown) => error_);

            expect(error).toBeInstanceOf(AttachmentTooLargeError);
            expect(error).toMatchObject({ refusal: { limit: "edge", maxEdge: ORIGINAL_IMAGE_MAX_EDGE } });
            expect(uploadFile).not.toHaveBeenCalled();
        });

        it("accepts an image exactly at both limits", async () => {
            switchOff();

            const adapter = asUser();

            await expect(adapter.upload({ file: pngOf(ORIGINAL_IMAGE_MAX_EDGE, 100, ORIGINAL_IMAGE_MAX_BYTES) })).resolves.toBeDefined();
        });

        it("applies the limits to an image whose header cannot be read only by weight", async () => {
            switchOff();

            const adapter = asUser();

            await expect(adapter.upload({ file: new File(["not an image header"], "odd.png", { type: "image/png" }) })).resolves.toBeDefined();
        });

        it("still converts a HEIC photo, then judges the JPEG by the same limits without shrinking it", async () => {
            isSafariUserAgent.mockReturnValue(true);
            heicToJpegBlob.mockResolvedValueOnce(new Blob([new Uint8Array(ORIGINAL_IMAGE_MAX_BYTES + 1)], { type: "image/jpeg" }));
            switchOff();

            const adapter = asUser();
            const error = await adapter.upload({ file: new File(["heic"], "IMG_12.HEIC", { type: "image/heic" }) }).catch((error_: unknown) => error_);

            expect(heicToJpegBlob).toHaveBeenCalledOnce();
            expect(error).toBeInstanceOf(AttachmentTooLargeError);
            expect(error).toMatchObject({ fileName: "IMG_12.jpg" });
            expect(downscaleOversizedImage).not.toHaveBeenCalled();
        });

        it("keeps resizing on for another account on the same browser, and for no signed-in account", async () => {
            switchOff();

            await asUser("user-2").upload({ file: pngOf(800, 600) });
            await asUser(null).upload({ file: pngOf(800, 600) });

            expect(downscaleOversizedImage).toHaveBeenCalledTimes(2);
        });

        it("sends a 4032 px photo as it is, as resizing on does for one under the resize threshold", async () => {
            switchOff();

            const file = pngOf(4032, 3024);

            await asUser().upload({ file });

            expect(uploadFile).toHaveBeenCalledWith(file, expect.anything());
        });

        it("tells a refusal that resizing cannot fix from one it can", async () => {
            switchOff();
            vi.stubGlobal("createImageBitmap", vi.fn());

            const gif = new File([new Uint8Array(ORIGINAL_IMAGE_MAX_BYTES + 1)], "loop.gif", { type: "image/gif" });
            const photo = opaquePngOf(1000, 1000, ORIGINAL_IMAGE_MAX_BYTES + 1);

            await expect(asUser().upload({ file: gif })).rejects.toMatchObject({ refusal: { limit: "bytes", resizable: false } });
            await expect(asUser().upload({ file: photo })).rejects.toMatchObject({ refusal: { limit: "bytes", resizable: true } });
        });

        it("leaves documents alone", async () => {
            switchOff();

            const adapter = asUser();
            const file = new File(["%PDF-1.7"], "report.pdf", { type: "application/pdf" });

            Object.defineProperty(file, "size", { value: ORIGINAL_IMAGE_MAX_BYTES + 1 });

            await expect(adapter.upload({ file })).resolves.toBeDefined();
        });
    });

    it("offers the text-preview suffixes in the accept list the composer's file picker uses", () => {
        const accept = ATTACHMENT_ACCEPT.split(",");

        expect(createLunoraAttachmentAdapter(client().lunora).accept).toBe(ATTACHMENT_ACCEPT);

        for (const extension of Object.values(TEXT_PREVIEW_EXTENSIONS).flat()) {
            expect(accept).toContain(`.${extension}`);
            // The shared rule keeps its own list: a preview added here must be added there, or its file is refused.
            expect(attachmentContentType({ name: `a.${extension}`, type: "" })).toBe("text/plain");
        }
    });

    it("offers every type the server takes, so the picker greys out nothing it would accept", () => {
        const accept = ATTACHMENT_ACCEPT.split(",");

        for (const type of UPLOAD_ALLOWED_MIME) {
            expect(accept).toContain(type.startsWith("image/") ? "image/*" : type);
        }

        // A voice note is recorded in the app; an ordinary `.wav` is refused by the server, so the picker does not offer one.
        expect(accept).not.toContain("audio/wav");
        // The server's own note on HEIC: it is not named, `image/*` covers the photo pickers.
        expect(accept).not.toContain("image/heic");
        expect(new Set(accept).size).toBe(accept.length);
    });

    it("names an extension for each document type a browser may report without a type, each uploaded as a type the server takes", () => {
        const accept = ATTACHMENT_ACCEPT.split(",");

        for (const suffix of ATTACHMENT_DOCUMENT_SUFFIXES) {
            expect(accept).toContain(suffix);
            expect(ATTACHMENT_ALLOWED_TYPES.has(attachmentContentType({ name: `a${suffix}`, type: "" }))).toBe(true);
        }
    });

    it.each([
        ["report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
        ["budget.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
        ["deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
        ["old.doc", "application/msword"],
        ["old.xls", "application/vnd.ms-excel"],
        ["old.ppt", "application/vnd.ms-powerpoint"],
        ["letter.odt", "application/vnd.oasis.opendocument.text"],
        ["rows.ods", "application/vnd.oasis.opendocument.spreadsheet"],
        ["talk.odp", "application/vnd.oasis.opendocument.presentation"],
        ["note.rtf", "application/rtf"],
        ["book.epub", "application/epub+zip"],
        // Sent as text: the chat previews a delimited file by its name, and a Windows browser calls a `.csv` Excel.
        ["rows.csv", "text/plain"],
    ])("attaches %s as %s, whether the browser names its type or not", async (name, type) => {
        const adapter = createLunoraAttachmentAdapter(client().lunora);

        await expect(adapter.add({ file: new File(["x"], name, { type: "" }) })).resolves.toMatchObject({ contentType: type, type: "document" });
        await expect(adapter.add({ file: new File(["x"], name, { type }) })).resolves.toMatchObject({ contentType: type, type: "document" });
    });

    it("refuses a type it does not attach, as a typed error", async () => {
        const adapter = createLunoraAttachmentAdapter(client().lunora);

        await expect(adapter.upload({ file: new File(["x"], "a.exe", { type: "application/x-msdownload" }) })).rejects.toMatchObject({ reason: "unsupported" });
    });

    it("accepts a dropped JSON Lines file whose browser type is empty, and uploads it as text", async () => {
        const adapter = createLunoraAttachmentAdapter(client().lunora);
        const result = await adapter.upload({ file: new File(['{"a":1}\n'], "rows.jsonl", { type: "" }) });

        expect(result.metadata?.fileId).toBe("file-1");
        expect(uploadFile).toHaveBeenLastCalledWith(expect.any(File), expect.objectContaining({ contentType: "text/plain" }));
    });

    it("passes progress through and returns the file id", async () => {
        const adapter = createLunoraAttachmentAdapter(client().lunora);
        const progress: number[] = [];
        const result = await adapter.upload({
            file: new File(["%PDF-1.7"], "r.pdf", { type: "application/pdf" }),
            onProgress: (p) => {
                progress.push(p);
            },
        });

        expect(result.metadata?.fileId).toBe("file-1");
        expect(progress.at(-1)).toBe(95);
    });
});

describe(attachmentSizeLimit, () => {
    it("sizes a document by the backend's 25 MB rule", () => {
        expect(attachmentSizeLimit({ name: "a.pdf", type: "application/pdf" })).toStrictEqual({ isDocument: true, maxBytes: 25 * MB });
        expect(attachmentSizeLimit({ name: "a.png", type: "image/png" })).toStrictEqual({ isDocument: false, maxBytes: 20 * MB });
    });
});

describe("a document over 25 MB", () => {
    /** A file that reports `size` without holding it, and counts a read of its bytes. */
    const sized = (name: string, type: string, size: number) => {
        const file = new File(["%PDF-1.7"], name, { type });
        const arrayBuffer = vi.fn(async () => new ArrayBuffer(0));

        Object.defineProperties(file, { arrayBuffer: { value: arrayBuffer }, size: { value: size } });

        return { arrayBuffer, file };
    };

    it.each([
        ["on", true, 2048 * MB],
        ["off", false, 25 * MB],
        ["still loading", undefined, 25 * MB],
    ])("is limited by the flag (%s)", (_, flag, maxBytes) => {
        expect(attachmentSizeLimit({ name: "a.pdf", type: "application/pdf" }, flag)).toStrictEqual({ isDocument: true, maxBytes });
    });

    it("keeps an image's limit with the flag on", () => {
        expect(attachmentSizeLimit({ name: "a.png", type: "image/png" }, true)).toStrictEqual({ isDocument: false, maxBytes: 20 * MB });
    });

    it("is attached with the flag on, and refused with the old words without it", async () => {
        const { file } = sized("big.pdf", "application/pdf", 42 * MB);
        const withFlag = createLunoraAttachmentAdapter(
            client().lunora,
            () => undefined,
            () => true,
        );

        await expect(withFlag.add({ file })).resolves.toMatchObject({ name: "big.pdf" });
        await expect(createLunoraAttachmentAdapter(client().lunora).add({ file })).rejects.toMatchObject({ isDocument: true, maxMegabytes: 25 });
    });

    it("names the 25 MB limit when the server refuses the upload", async () => {
        uploadFile.mockRejectedValueOnce(new UploadFailedError("too-large", 413));

        const { file } = sized("big.pdf", "application/pdf", 42 * MB);

        await expect(uploadChatAttachment(client().lunora, file)).rejects.toMatchObject({ isDocument: true, maxMegabytes: 25 });
    });

    it("is not read into the page as text, nor counted as typed text", async () => {
        const { arrayBuffer, file } = sized("big.txt", "text/plain", 42 * MB);
        const adapter = createLunoraAttachmentAdapter(
            client().lunora,
            () => undefined,
            () => true,
        );

        const sent = await adapter.upload({ file });

        expect(arrayBuffer).not.toHaveBeenCalled();
        expect(sent.content).toStrictEqual([{ text: "[Document: big.txt]", type: "text" }]);
        expect(attachmentTextChars(file)).toBe(0);
    });
});

describe(attachmentTextChars, () => {
    it.each([
        [{ name: "rows.jsonl", size: 120, type: "" }, 120],
        [{ name: "rows.ndjson", size: 90, type: "application/x-ndjson" }, 90],
        [{ name: "flow.mmd", size: 40, type: "" }, 40],
        [{ name: "flow.mermaid", size: 41, type: "application/octet-stream" }, 41],
        [{ name: "data.csv", size: 300, type: "text/csv" }, 300],
        [{ name: "data.tsv", size: 301, type: "" }, 301],
        [{ name: "notes.md", size: 50, type: "" }, 50],
        [{ name: "config.json", size: 60, type: "application/json" }, 60],
        [{ name: "photo.png", size: 5000, type: "image/png" }, 0],
        [{ name: "report.pdf", size: 5000, type: "application/pdf" }, 0],
        [{ name: "blob.bin", size: 5000, type: "" }, 0],
    ])("%o adds %i characters to the prompt", (file, expected) => {
        expect(attachmentTextChars(file)).toBe(expected);
    });
});

describe(uploadedAttachment, () => {
    it("carries the file and name that were sent, not the ones picked", () => {
        const sent = new File(["jpeg"], "photo.jpg", { type: "image/jpeg" });

        expect(
            uploadedAttachment({
                content: [],
                contentType: "image/jpeg",
                file: sent,
                id: "a",
                metadata: { fileId: "file-1" },
                name: "photo.jpg",
                status: { type: "complete" },
                type: "image",
            }),
        ).toStrictEqual({ file: sent, fileId: "file-1", name: "photo.jpg" });
    });
});
