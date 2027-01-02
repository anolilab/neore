import { api } from "@neore/backend/api";
import { CHAT_UPLOAD_CONTENT_MISMATCH, CHAT_UPLOAD_EXPIRED, CHAT_UPLOAD_TOO_LARGE, CHAT_UPLOAD_UNSUPPORTED_TYPE } from "@neore/backend/chat-upload-codes";
import { chatUploadLimit, exceedsDocumentLimit, VOICE_NOTE_MIME_TYPE } from "@neore/backend/document-limits";
import { UPLOAD_ALLOWED_MIME } from "@neore/backend/upload-file-types";
import { attachmentContentType } from "@neore/client-runtime";
import { TEXT_PREVIEW_EXTENSIONS } from "@neore/ui/components/file-renderers/file-type-utilities";
import { decodeTextBytes } from "@neore/ui/utils/decode-text";

import { resizesImageAttachments, useUIStateStore } from "@/features/layout/stores/ui-state-store";
import type { LunoraReactClient as LunoraClient } from "@/lib/lunora/crpc";
import { convertHeicToJpeg, hasNativeHeic, willConvertHeic } from "@/lib/upload/heic-convert";
import { HeicConverterUnavailableError } from "@/lib/upload/heic-worker-client";
import { downscaleOversizedImage } from "@/lib/upload/image-downscale";
import type { OriginalImageRefusal } from "@/lib/upload/original-image-limits";
import { ORIGINAL_IMAGE_MAX_BYTES, originalImageRefusal } from "@/lib/upload/original-image-limits";
import { UploadFailedError } from "@/lib/upload/upload-error";
import { uploadFile } from "@/lib/upload/upload-file";

import { AttachmentUploadError } from "./attachment-upload-error";

export type { AttachmentUploadFailure } from "./attachment-upload-error";
export { AttachmentUploadError } from "./attachment-upload-error";

export interface PendingAttachment {
    contentType?: string;
    file: File;
    id: string;
    name: string;
    status: { reason: string; type: "requires-action" } | { type: "running" };
    type: "image" | "document";
}

export interface CompleteAttachment extends Omit<PendingAttachment, "status"> {
    content: ({ image: string; type: "image" } | { text: string; type: "text" })[];
    metadata?: { fileId?: string };
    status: { type: "complete" };
}

export type Attachment = PendingAttachment | CompleteAttachment;

/**
 * Reads the Lunora file id an attachment picked up during upload.
 */
export const getAttachmentFileId = (attachment: Attachment): string | undefined => {
    if (!("metadata" in attachment)) {
        return undefined;
    }

    const fileId = attachment.metadata?.fileId;

    return typeof fileId === "string" ? fileId : undefined;
};

/**
 * What the composer keeps of an uploaded attachment: the file id plus the file and name
 * that were actually sent, which differ from the picked ones when a photo was re-encoded.
 */
export const uploadedAttachment = (attachment: Attachment): { file: File; fileId: string | undefined; name: string } => {
    return { file: attachment.file, fileId: getAttachmentFileId(attachment), name: attachment.name };
};

type ProgressState = { file: File; onProgress?: (progress: number) => void };

export interface AttachmentAdapter {
    accept: string;
    add: (state: ProgressState) => Promise<PendingAttachment>;
    remove: (attachment: Attachment) => Promise<void>;
    send: (attachment: PendingAttachment, onProgress?: (progress: number) => void) => Promise<CompleteAttachment>;

    /**
     * `add` then `send`: validates, uploads, and resolves with the file id in
     * `metadata` — what the composer needs. `add` alone uploads nothing, and the
     * composer used to call only `add`, so no attachment ever reached the backend
     * (its `fileId` was always `undefined` and `/chat/start` got no `fileIds`).
     * Rejects on a refused file or a failed upload.
     */
    upload: (state: ProgressState) => Promise<CompleteAttachment>;
}

const MEGABYTE = 1024 * 1024;

export interface AttachmentSizeLimit {
    /** A document is sent to text extraction; anything else is media. */
    isDocument: boolean;
    maxBytes: number;
}

/** The text previews' extensions, with the dot: `[".jsonl", ".ndjson", ".mermaid", ".mmd", ".csv", ".tsv"]`. */
const TEXT_PREVIEW_SUFFIXES = Object.values(TEXT_PREVIEW_EXTENSIONS)
    .flat()
    .map((extension) => `.${extension}`);

/** A type whose bytes are text: sent inline with the prompt, and counted by the composer. */
export const isTextContentType = (contentType: string | undefined): boolean =>
    Boolean(contentType?.startsWith("text/")) || contentType === "application/json" || contentType === "application/xml";

/**
 * The characters an attachment adds to the prompt as typed text: its size for a text file, nothing for binary.
 * Judged by the type it is uploaded as, not the browser's, which is empty or unlisted for `.jsonl`, `.mmd` and the like.
 * A document over the ordinary cap adds nothing: it is read on the server, and the model gets what fits.
 */
export const attachmentTextChars = (file: Pick<File, "name" | "size" | "type">): number =>
    isTextContentType(attachmentContentType(file)) && !exceedsDocumentLimit(file.size) ? file.size : 0;

/**
 * The most a chat attachment may weigh — the backend's own rule
 * (`chatUploadLimit` in `@neore/backend/document-limits`), which the
 * upload route and the finalize step both enforce. A
 * DOCUMENT gets the document-parser's 25 MB, or 2 GB with `readsLargeDocuments`
 * (the flag `documentParserJobs`, a hint: the server decides); video 100 MB; images and audio 20 MB.
 */
export const attachmentSizeLimit = (file: Pick<File, "name" | "type">, readsLargeDocuments = false): AttachmentSizeLimit =>
    chatUploadLimit(attachmentContentType(file), readsLargeDocuments);

/** Thrown for a file over {@link attachmentSizeLimit}; the composer words it (Lingui). */
export class AttachmentTooLargeError extends Error {
    public readonly fileName: string;

    public readonly isDocument: boolean;

    public readonly maxMegabytes: number;

    /** Set for an image refused with resizing off: the provider limit it is over (`original-image-limits.ts`), which the composer names. */
    public readonly refusal?: OriginalImageRefusal;

    public constructor(fileName: string, limit: AttachmentSizeLimit, refusal?: OriginalImageRefusal) {
        super(
            refusal?.limit === "edge"
                ? `${fileName} is over ${String(refusal.maxEdge)} px on its longest side`
                : `${fileName} exceeds the ${String(limit.maxBytes / MEGABYTE)} MB limit`,
        );
        this.name = "AttachmentTooLargeError";
        this.fileName = fileName;
        this.isDocument = limit.isDocument;
        this.maxMegabytes = Math.floor(limit.maxBytes / MEGABYTE);
        this.refusal = refusal;
    }
}

const serverErrorData = (error: unknown): { code?: unknown; maxBytes?: unknown } | undefined =>
    (error as { data?: { code?: unknown; maxBytes?: unknown } } | null)?.data;

/**
 * Turns a failure of the upload flow into one of the typed errors above, so the
 * composer can word it. An error it does not recognise is returned unchanged.
 */
export const toAttachmentError = (error: unknown, file: Pick<File, "name" | "type">): unknown => {
    if (error instanceof UploadFailedError) {
        switch (error.reason) {
            case "expired": {
                return new AttachmentUploadError(file.name, "expired", error);
            }
            // The create is refused for a document over the ordinary cap where the server does not read large ones: that cap is the one to name.
            case "too-large": {
                return new AttachmentTooLargeError(file.name, attachmentSizeLimit(file));
            }
            case "unsupported": {
                return new AttachmentUploadError(file.name, "unsupported", error);
            }
            default: {
                return new AttachmentUploadError(file.name, "failed", error);
            }
        }
    }

    const data = serverErrorData(error);

    switch (data?.code) {
        case CHAT_UPLOAD_CONTENT_MISMATCH: {
            return new AttachmentUploadError(file.name, "content-mismatch", error);
        }
        case CHAT_UPLOAD_EXPIRED: {
            return new AttachmentUploadError(file.name, "expired", error);
        }
        case CHAT_UPLOAD_TOO_LARGE: {
            const limit = attachmentSizeLimit(file);

            return new AttachmentTooLargeError(file.name, typeof data.maxBytes === "number" ? { ...limit, maxBytes: data.maxBytes } : limit);
        }
        case CHAT_UPLOAD_UNSUPPORTED_TYPE: {
            return new AttachmentUploadError(file.name, "unsupported", error);
        }
        default: {
            return error;
        }
    }
};

/** Share of the progress bar the byte transfer fills; finalize (hash, dedupe, grant) is the rest. */
const TRANSFER_SHARE = 95;

/**
 * Uploads one chat attachment: the bytes go to the backend's TUS upload route
 * with progress (`uploadFile`), then `file.finalizeChatUpload` turns the upload
 * into the `chatFiles` id `/chat/start` takes. Failures are thrown as
 * {@link AttachmentTooLargeError} / {@link AttachmentUploadError} where they are
 * recognised.
 *
 * The bytes never ride in an RPC body: Lunora caps that at 1 MiB, which is
 * what made every attachment over ~750 KB fail before.
 */
export const uploadChatAttachment = async (
    lunora: LunoraClient,
    file: File,
    options: { onProgress?: (progress: number) => void; signal?: AbortSignal } = {},
): Promise<{ fileId: string; url: string }> => {
    const contentType = attachmentContentType(file);

    try {
        const uploadId = await uploadFile(file, {
            contentType,
            onProgress: options.onProgress && ((percent) => options.onProgress?.(Math.round((percent * TRANSFER_SHARE) / 100))),
            signal: options.signal,
        });

        return await lunora.action(api.file.finalizeChatUpload, { filename: file.name, uploadId });
    } catch (error) {
        throw toAttachmentError(error, file);
    }
};

const fileToBase64DataURL = async (file: File): Promise<string> =>
    await new Promise((resolve, reject) => {
        const reader = new FileReader();

        reader.addEventListener("load", () => {
            resolve(reader.result as string);
        });
        reader.addEventListener("error", reject);
        reader.readAsDataURL(file);
    });

const getFileLabel = (isVideo: boolean | undefined, isAudio: boolean | undefined): string => {
    if (isVideo) {
        return "Video";
    }

    if (isAudio) {
        return "Audio";
    }

    return "Document";
};

/**
 * The types a chat attachment may be: the server's allowlist (`UPLOAD_ALLOWED_MIME`, the one list) and the voice note's own type.
 * Images, video and audio are judged by their kind in `add`, so a photo or clip of a format the list does not name still gets
 * its own message from the server.
 */
export const ATTACHMENT_ALLOWED_TYPES: ReadonlySet<string> = new Set<string>([...UPLOAD_ALLOWED_MIME, VOICE_NOTE_MIME_TYPE]);

/**
 * Extensions the picker names beside the types, for the browsers that report no type for these files (`.md` on most systems,
 * the OpenDocument and e-book formats on many): each is uploaded as a type of {@link ATTACHMENT_ALLOWED_TYPES} (`attachmentContentType`).
 */
export const ATTACHMENT_DOCUMENT_SUFFIXES: ReadonlyArray<string> = [
    ".md",
    ...TEXT_PREVIEW_SUFFIXES,
    ".txt",
    ".docx",
    ".doc",
    ".xls",
    ".xlsx",
    ".ppt",
    ".pptx",
    ".odt",
    ".ods",
    ".odp",
    ".rtf",
    ".epub",
];

// What the file picker offers: every type the server's list names, so it offers nothing the server would refuse and hides nothing it takes.
// The voice note's type is not offered: only a recording in its exact format is taken, and an ordinary `.wav` is not one.
// The images are `image/*`, whatever the list names. HEIC is not named: with `image/*` alone the iOS photo picker hands over JPEG itself,
// and macOS lists HEIC photos under `image/*` already. The composer's file picker uses the same list.
export const ATTACHMENT_ACCEPT = ["image/*", ...UPLOAD_ALLOWED_MIME.filter((type) => !type.startsWith("image/")), ...ATTACHMENT_DOCUMENT_SUFFIXES].join(",");

/**
 * What the file picker takes in this browser: {@link ATTACHMENT_ACCEPT}, and HEIC by its extension where the browser has no HEIC of its
 * own. Windows and Linux do not count such a photo as `image/*`, so the picker would grey it out. Asked when the picker opens: it reads
 * the user agent, which the server's render does not have.
 */
export const attachmentAcceptHere = (): string => (hasNativeHeic() ? ATTACHMENT_ACCEPT : `${ATTACHMENT_ACCEPT},.heic,.heif`);

/**
 * The largest HEIC file that is opened for conversion. A photo's JPEG is judged by the image size limit once converted,
 * so this only keeps a huge file from being decoded at all: iPhone photos are a few megabytes.
 */
const HEIC_SOURCE_MAX_BYTES = 40 * 1024 * 1024;

/**
 * A closure rather than a class: two of the three adapter members never touched
 * the instance, so `this` was buying nothing.
 */
export const createLunoraAttachmentAdapter = (
    lunora: LunoraClient,
    currentUserId: () => string | undefined = () => undefined,
    readsLargeDocuments: () => boolean = () => false,
): AttachmentAdapter => {
    const add = async (state: ProgressState): Promise<PendingAttachment> => {
        // A HEIC/HEIF photo this browser converts is refused before any decode when it is over the source ceiling.
        if (willConvertHeic(state.file) && state.file.size > HEIC_SOURCE_MAX_BYTES) {
            throw new AttachmentTooLargeError(state.file.name, { isDocument: false, maxBytes: HEIC_SOURCE_MAX_BYTES });
        }

        let source: File;

        try {
            source = await convertHeicToJpeg(state.file);
        } catch (error) {
            // Without the converter the photo was not even read: that is a failed upload to try again, not a photo of the wrong kind.
            throw new AttachmentUploadError(state.file.name, error instanceof HeicConverterUnavailableError ? "failed" : "unsupported", error);
        }

        const contentType = attachmentContentType(source);
        const isImage = contentType.startsWith("image/");
        const isVideo = contentType.startsWith("video/");
        const isAudio = contentType.startsWith("audio/");

        if (!isImage && !isVideo && !isAudio && !ATTACHMENT_ALLOWED_TYPES.has(contentType)) {
            throw new AttachmentUploadError(source.name, "unsupported");
        }

        // Read per file, so a switch flipped in the settings applies to the next photo. It is the signed-in account's own choice.
        const resize = resizesImageAttachments(useUIStateStore.getState().preferences, currentUserId());

        // With resizing off nothing shrinks the photo, so a provider's limits are checked on it as it is. A converted HEIC photo
        // too: converting its format is not resizing it.
        if (isImage && !resize) {
            const refusal = await originalImageRefusal(source);

            if (refusal) {
                throw new AttachmentTooLargeError(source.name, { isDocument: false, maxBytes: ORIGINAL_IMAGE_MAX_BYTES }, refusal);
            }
        }

        const limit = attachmentSizeLimit(source, readsLargeDocuments());

        // Before any decode: a file over the cap is refused without being opened as an image. A converted photo is the exception:
        // its JPEG can be over the cap while the downscaler brings it under, so it is judged after the downscale below.
        const converted = source !== state.file;

        if (!converted && source.size > limit.maxBytes) {
            throw new AttachmentTooLargeError(source.name, limit);
        }

        // A 12 MB photo is shrunk to fit the provider, not refused for its weight; the result is never larger than the original.
        const file = resize ? await downscaleOversizedImage(source) : source;

        if (file.size > limit.maxBytes) {
            throw new AttachmentTooLargeError(source.name, limit);
        }

        return {
            contentType: attachmentContentType(file),
            file,
            id: crypto.randomUUID(),
            name: file.name,
            status: { reason: "composer-send", type: "requires-action" },
            type: isImage ? "image" : "document",
        };
    };

    /** Uploads; a failure REJECTS (the composer marks the attachment failed) rather than resolving with an error text. */
    const send = async (attachment: PendingAttachment, onProgress?: (progress: number) => void): Promise<CompleteAttachment> => {
        const { fileId } = await uploadChatAttachment(lunora, attachment.file, { onProgress });
        const isImage = attachment.contentType?.startsWith("image/");

        // Images: a data URL for immediate display; the backend has the bytes.
        if (isImage) {
            return {
                ...attachment,
                content: [{ image: await fileToBase64DataURL(attachment.file), type: "image" }],
                metadata: { fileId },
                status: { type: "complete" },
            };
        }

        // Text files: the content inline as well. Not one over the ordinary cap, which would be read whole into the page.
        if (isTextContentType(attachment.contentType) && !exceedsDocumentLimit(attachment.file.size)) {
            const textContent = decodeTextBytes(new Uint8Array(await attachment.file.arrayBuffer()));

            return {
                ...attachment,
                content: [{ text: `<attachment name="${attachment.name}">\n${textContent}\n</attachment>`, type: "text" }],
                metadata: { fileId },
                status: { type: "complete" },
            };
        }

        // Anything else (PDF, DOCX, video, audio): the filename.
        const fileLabel = getFileLabel(attachment.contentType?.startsWith("video/"), attachment.contentType?.startsWith("audio/"));

        return {
            ...attachment,
            content: [{ text: `[${fileLabel}: ${attachment.name}]`, type: "text" }],
            metadata: { fileId },
            status: { type: "complete" },
        };
    };

    const upload = async (state: ProgressState): Promise<CompleteAttachment> => await send(await add(state), state.onProgress);

    const remove = async (_attachment: Attachment): Promise<void> => {};

    return { accept: ATTACHMENT_ACCEPT, add, remove, send, upload };
};
