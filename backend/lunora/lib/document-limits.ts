/**
 * How large a document may be to have its text extracted.
 *
 * One number, enforced at every hop a document crosses on its way to the
 * document-parser Worker: the web upload UI (chat attachments, which import
 * this module through `@neore/backend/document-limits`), the backend before it
 * stores or reads the bytes (`lib/upload-route.ts`, `lib/chat-upload.ts`, `agent/extraction.ts`,
 * `knowledge/ingest.ts`), and the parser itself (`MAX_DOCUMENT_BYTES` in
 * `services/document-parser/src/shape.rs`, which answers 413). Images, audio and
 * video are not extracted and keep their own limits.
 *
 * No imports: the web app bundles this file.
 *
 * A larger chat or knowledge document takes the container reader instead,
 * where that is open for the person ({@link MAX_JOB_DOCUMENT_BYTES}).
 */

/**
 * 25 MiB.
 *
 * TODO: To support documents above 25 MB, move extraction to a Cloudflare
 * Container (xberg native server / Docker image) — a Worker isolate has 128 MB.
 * The file's size is not what fills it: memory follows the extracted text.
 */
export const MAX_EXTRACTION_DOCUMENT_BYTES = 25 * 1024 * 1024;

/** {@link MAX_EXTRACTION_DOCUMENT_BYTES} in whole megabytes, for messages. */
export const MAX_EXTRACTION_DOCUMENT_MEGABYTES = MAX_EXTRACTION_DOCUMENT_BYTES / (1024 * 1024);

/**
 * The most pages the parser reads from a PDF or a presentation (and PPTX or ODP slides); it refuses a longer one at once, as
 * `too_many_pages`, before any text is read. Only those three formats are checked (the parser build has no Keynote or TIFF
 * support). A heuristic against dense text, not a memory bound: 400 very dense pages can still run out of memory, and a
 * sparse document of more than 600 pages that used to read is now refused until large documents move to the container service. Keep it equal to `max_pages` in `services/document-parser/src/lib.rs`.
 *
 * Wasm memory is about 33 bytes per extracted character (measured 2026-12-25), so the 128 MiB isolate fills at about
 * 3.3 million characters, roughly 950 dense pages: a 9 MB, 967-page PDF needs 122 MiB before the request buffer and
 * the JSON response. A file of sparse pages reads far past that, so the file's size alone says little.
 */
export const MAX_EXTRACTION_DOCUMENT_PAGES = 600;

/**
 * Above this size a document is extracted as plain text. Markdown output costs
 * roughly twice the memory of plain on a text-dense PDF (87 MiB against 45 MiB at
 * 6 MB), so past about 9 MB it no longer fits the Worker's 128 MiB. A large file
 * keeps what it could always do and loses only its headings and pages. Plain
 * text is bounded by its characters (about 33 bytes each in wasm) and by
 * {@link MAX_EXTRACTION_DOCUMENT_PAGES}, not by the file's size.
 */
export const MARKDOWN_EXTRACTION_MAX_BYTES = 5 * 1024 * 1024;

const MEDIA_MIME_TYPE = /^(?:image|audio|video)\//u;

/**
 * Whether a file of this MIME type is a DOCUMENT for size purposes — sent to
 * extraction — rather than media. Media is anything `image/*`, `audio/*` or
 * `video/*`; everything else a user can attach is a document.
 */
export const isDocumentMimeType = (mimeType: string): boolean => !MEDIA_MIME_TYPE.test(mimeType.trim().toLowerCase());

/** Whether `bytes` exceeds the document cap. */
export const exceedsDocumentLimit = (bytes: number): boolean => bytes > MAX_EXTRACTION_DOCUMENT_BYTES;

const MEGABYTE = 1024 * 1024;

/** Most files one message may attach. Each is read and checked on both shards before its save (`agent/file-attach-claim.ts`). */
export const MAX_ATTACHED_FILES = 20;

/** The most an image or audio chat attachment may weigh. */
export const MAX_CHAT_MEDIA_BYTES = 20 * MEGABYTE;

/** The one type a voice note is recorded in: every browser can write it, and every model that hears takes it. */
export const VOICE_NOTE_MIME_TYPE = "audio/wav";

/** The longest voice note. */
export const MAX_VOICE_NOTE_SECONDS = 120;

/** What a note of {@link MAX_VOICE_NOTE_SECONDS} weighs at 16 kHz, mono, 16-bit, with room for its header: the server's check of the length. */
export const MAX_VOICE_NOTE_BYTES = (MAX_VOICE_NOTE_SECONDS + 1) * 32_000;

/** The most characters a note's transcript may hold: well past what is said in the longest note, and no way to send a document. */
export const MAX_VOICE_TRANSCRIPT_CHARS = 10_000;

/** The longest recording the phone turns into text for its message box. */
export const MAX_DICTATION_SECONDS = 600;

/** The most a video chat attachment may weigh. */
export const MAX_CHAT_VIDEO_BYTES = 100 * MEGABYTE;

export interface ChatAttachmentLimit {
    /** A document is sent to text extraction; anything else is media. */
    isDocument: boolean;
    maxBytes: number;
}

/**
 * Reference media: the video and audio a workflow node hands to a generation
 * model (`fal-ai/...` reference-to-video inputs). These are NOT chat
 * attachments: they travel the `reference-media` upload purpose
 * (`lib/upload-route.ts`) and are refused by the chat allowlist. The caps are
 * the reference endpoints' documented limits.
 */
export const REFERENCE_VIDEO_MIME_TYPES = ["video/mp4", "video/quicktime"] as const;
export const REFERENCE_AUDIO_MIME_TYPES = ["audio/mpeg", "audio/wav", "audio/x-wav"] as const;
export const REFERENCE_MEDIA_MIME_TYPES: ReadonlyArray<string> = [...REFERENCE_VIDEO_MIME_TYPES, ...REFERENCE_AUDIO_MIME_TYPES];

/** 50 MiB per reference video. */
export const MAX_REFERENCE_VIDEO_BYTES = 50 * MEGABYTE;

/** 15 MiB per reference audio clip. */
export const MAX_REFERENCE_AUDIO_BYTES = 15 * MEGABYTE;

/** The largest reference upload there is: the cap the upload route declares for every purpose. */
export const MAX_REFERENCE_MEDIA_BYTES = MAX_REFERENCE_VIDEO_BYTES;

const REFERENCE_EXTENSION_TYPES: Readonly<Record<string, string>> = {
    mov: "video/quicktime",
    mp3: "audio/mpeg",
    mp4: "video/mp4",
    wav: "audio/wav",
};

/**
 * The reference-media MIME type of a file, or `undefined` when it is not
 * reference media. The declared type wins when it is one of ours; otherwise
 * the extension decides, since browsers report `.wav` under several types and
 * `.mov` under none. The server still checks the real bytes.
 */
export const referenceMediaTypeOf = (fileName: string, declaredType: string): string | undefined => {
    const declared = declaredType.split(";", 1)[0]?.trim().toLowerCase() ?? "";

    if (REFERENCE_MEDIA_MIME_TYPES.includes(declared)) {
        return declared;
    }

    const extension = fileName.includes(".") ? (fileName.split(".").pop()?.toLowerCase() ?? "") : "";

    return REFERENCE_EXTENSION_TYPES[extension];
};

/** The most a reference upload of this MIME type may weigh, or `undefined` when the type is not reference media. */
export const referenceMediaLimitFor = (mimeType: string): number | undefined => {
    if (REFERENCE_VIDEO_MIME_TYPES.includes(mimeType as (typeof REFERENCE_VIDEO_MIME_TYPES)[number])) {
        return MAX_REFERENCE_VIDEO_BYTES;
    }

    if (REFERENCE_AUDIO_MIME_TYPES.includes(mimeType as (typeof REFERENCE_AUDIO_MIME_TYPES)[number])) {
        return MAX_REFERENCE_AUDIO_BYTES;
    }

    return undefined;
};

/**
 * The most a CHAT attachment of this MIME type may weigh — one rule for the
 * composer's pre-check, the upload route that receives the bytes
 * (`lib/upload-route.ts`, which refuses a larger declared size before storing
 * anything) and the finalize step (which checks the bytes that arrived). A document gets the parser's cap
 * ({@link MAX_EXTRACTION_DOCUMENT_BYTES}); video 100 MB; images and audio 20 MB.
 *
 * Whether the type is accepted at all is a separate question — the backend's
 * MIME allowlist (`vault/lib/file-constants.ts#UPLOAD_ALLOWED_MIME`) answers it.
 */
export const chatAttachmentLimit = (mimeType: string): ChatAttachmentLimit => {
    const type = mimeType.trim().toLowerCase();

    if (type.startsWith("video/")) {
        return { isDocument: false, maxBytes: MAX_CHAT_VIDEO_BYTES };
    }

    if (type === VOICE_NOTE_MIME_TYPE) {
        return { isDocument: false, maxBytes: MAX_VOICE_NOTE_BYTES };
    }

    if (!isDocumentMimeType(type || "application/octet-stream")) {
        return { isDocument: false, maxBytes: MAX_CHAT_MEDIA_BYTES };
    }

    return { isDocument: true, maxBytes: MAX_EXTRACTION_DOCUMENT_BYTES };
};

/** The largest document the container reader takes: `MAX_JOB_BYTES` in `services/document-jobs/src/constants.ts`. */
export const MAX_JOB_DOCUMENT_BYTES = 2 * 1024 * MEGABYTE;

/**
 * The PostHog flag that has a person's chat documents read by the container reader (`agent/extraction-jobs.ts`), and so opens chat
 * documents over {@link MAX_EXTRACTION_DOCUMENT_BYTES} to them. `lib/upload-route.ts` and the finalize decide; the web composer reads it
 * only to widen its own check.
 */
export const DOCUMENT_JOBS_FLAG = "documentParserJobs";

/** Chat document types neither reader reads (`agent/extraction.ts#isExtractable`): a larger one would never be read. */
const UNREAD_CHAT_DOCUMENT_TYPES = new Set(["application/javascript", "application/typescript"]);

/**
 * The limit of a chat upload by someone whose documents the container reader reads (`readsLargeDocuments`): a document it reads may
 * then weigh {@link MAX_JOB_DOCUMENT_BYTES}, and everything else keeps {@link chatAttachmentLimit}. So does all that takes the chat's
 * cap without being a chat upload: the canvas download, the workflow bundle, the chat import.
 */
export const chatUploadLimit = (mimeType: string, readsLargeDocuments: boolean): ChatAttachmentLimit => {
    const limit = chatAttachmentLimit(mimeType);

    return readsLargeDocuments && limit.isDocument && !UNREAD_CHAT_DOCUMENT_TYPES.has(mimeType.trim().toLowerCase())
        ? { isDocument: true, maxBytes: MAX_JOB_DOCUMENT_BYTES }
        : limit;
};

/**
 * The ceiling of a `knowledge` upload whose create found the document-jobs path open for the uploader (`lib/upload-route.ts`): such a
 * file is read on a container, in slices (`knowledge/extraction-jobs.ts`).
 */
export const MAX_KNOWLEDGE_JOB_UPLOAD_BYTES = MAX_JOB_DOCUMENT_BYTES;

/**
 * The PostHog flag that opens the document-jobs path for a person's large knowledge uploads. `lib/upload-route.ts` decides on each upload;
 * the web app reads it only to widen what its dropzone takes.
 */
export const KNOWLEDGE_JOBS_FLAG = "knowledgeParserJobs";
