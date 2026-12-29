/**
 * Writes a document's text to R2 piece by piece, so a text of 15 million characters is never one string in memory (`agent/extraction-jobs.ts`
 * reads the slices of a document job one at a time and hands each to {@link ExtractedTextWriter#write}).
 *
 * The result has the shape `lib/extracted-text.ts` describes and every reader expects: the whole text in the row when it fits
 * {@link EXTRACTED_TEXT_PREVIEW_BYTES}, else an object in R2 plus a preview of its first 256 KB for the row. R2 multipart parts must all be the
 * same size except the last, so the writer fills one fixed slab and uploads it when it is full; the memory it holds is one slab and the head.
 */
import { DocumentJobError } from "./document-job-error";
import { EXTRACTED_TEXT_PREVIEW_BYTES, MAX_EXTRACTED_TEXT_BYTES, utf8Prefix } from "./extracted-text";

/** One multipart part: 8 MiB, over R2's 5 MiB minimum, and the same for every part but the last. */
const EXTRACTED_TEXT_PART_BYTES = 8 * 1024 * 1024;

/** Characters encoded at a time, so a piece of megabytes is never encoded into one buffer. */
const ENCODE_CHARS = 256 * 1024;

export interface MultipartUploadLike {
    abort: () => Promise<unknown>;
    complete: (parts: { etag: string; partNumber: number }[]) => Promise<unknown>;
    uploadPart: (partNumber: number, bytes: Uint8Array) => Promise<{ etag: string; partNumber: number }>;
}

/** What the writer needs of `ctx.storage`. */
export interface TextObjectStore {
    createMultipartUpload: (key: string, options: { contentType: string }) => Promise<MultipartUploadLike>;
    store: (key: string, body: Uint8Array, options: { contentType: string; maxSize: number }) => Promise<unknown>;
}

export interface WrittenText {
    /** UTF-16 units in the whole text (`chatFiles.extractedChars`). */
    chars: number;
    /** Set when the text went to an object: its key. Absent when the preview is the whole text. */
    key?: string;
    /** The first {@link EXTRACTED_TEXT_PREVIEW_BYTES} bytes, cut on a character (`chatFiles.extractedText`). */
    preview: string;
}

export class ExtractedTextWriter {
    readonly #head: Uint8Array;

    readonly #key: string;

    readonly #maxBytes: number;

    readonly #partBytes: number;

    readonly #parts: { etag: string; partNumber: number }[] = [];

    readonly #slab: Uint8Array;

    readonly #store: TextObjectStore;

    #bytes = 0;

    #chars = 0;

    #filled = 0;

    #headFilled = 0;

    /** Whitespace seen after the last visible character: written only when more text follows, so the text ends on a visible character. */
    #pendingWhitespace = "";

    /** What the whitespace held back takes once written: it counts against the limit while it is held. */
    #pendingBytes = 0;

    #started = false;

    #upload: MultipartUploadLike | undefined;

    public constructor(store: TextObjectStore, key: string, options: { maxBytes?: number; partBytes?: number } = {}) {
        this.#store = store;
        this.#key = key;
        this.#maxBytes = options.maxBytes ?? MAX_EXTRACTED_TEXT_BYTES;
        this.#partBytes = options.partBytes ?? EXTRACTED_TEXT_PART_BYTES;
        this.#slab = new Uint8Array(this.#partBytes);
        this.#head = new Uint8Array(EXTRACTED_TEXT_PREVIEW_BYTES + 4);
    }

    /** Appends `piece`, leaving out whitespace at the start of the whole text and holding back whitespace at its end (`String#trim` of the whole). */
    public async write(piece: string): Promise<void> {
        const text = this.#started ? piece : piece.trimStart();

        if (text === "") {
            return;
        }

        const visible = text.trimEnd();

        if (visible === "") {
            this.#pendingWhitespace += text;
            this.#pendingBytes += new TextEncoder().encode(text).byteLength;
            this.#assertHeldFits();

            return;
        }

        const trailing = text.slice(visible.length);

        await this.#append(this.#pendingWhitespace + visible);
        this.#started = true;
        this.#pendingWhitespace = trailing;
        this.#pendingBytes = new TextEncoder().encode(trailing).byteLength;
        this.#assertHeldFits();
    }

    /** Finishes the text and returns where it is. Nothing is left open: a failure here aborts the upload. */
    public async finish(): Promise<WrittenText> {
        try {
            const preview = utf8Prefix(this.#head.subarray(0, this.#headFilled), EXTRACTED_TEXT_PREVIEW_BYTES);

            if (this.#upload === undefined && this.#bytes <= EXTRACTED_TEXT_PREVIEW_BYTES) {
                return { chars: this.#chars, preview };
            }

            if (this.#upload === undefined) {
                await this.#store.store(this.#key, this.#slab.slice(0, this.#filled), { contentType: "text/plain", maxSize: this.#maxBytes });

                return { chars: this.#chars, key: this.#key, preview };
            }

            if (this.#filled > 0) {
                await this.#uploadPart();
            }

            await this.#upload.complete(this.#parts);
            this.#upload = undefined;

            return { chars: this.#chars, key: this.#key, preview };
        } catch (error) {
            await this.abort();

            throw error;
        }
    }

    /** Gives up the open upload, if any. Never throws: it runs while another error is on its way. */
    public async abort(): Promise<void> {
        const upload = this.#upload;

        this.#upload = undefined;

        if (upload !== undefined) {
            await upload.abort().catch(() => undefined);
        }
    }

    /** Whitespace held back is not yet written, but it would be if text followed, so slices of whitespace alone cannot grow it past the limit. */
    #assertHeldFits(): void {
        if (this.#bytes + this.#pendingBytes > this.#maxBytes) {
            throw new DocumentJobError("too_large", `The extracted text is longer than ${String(this.#maxBytes)} bytes`);
        }
    }

    async #append(text: string): Promise<void> {
        for (let start = 0; start < text.length;) {
            let end = Math.min(text.length, start + ENCODE_CHARS);

            // Never between the two halves of a surrogate pair: each half alone would be encoded as U+FFFD.
            if (end < text.length && (text.codePointAt(end - 1) ?? 0) > 0xff_ff) {
                end -= 1;
            }

            this.#chars += end - start;
            await this.#appendBytes(new TextEncoder().encode(text.slice(start, end)));
            start = end;
        }
    }

    async #appendBytes(bytes: Uint8Array): Promise<void> {
        this.#bytes += bytes.byteLength;

        if (this.#bytes > this.#maxBytes) {
            throw new DocumentJobError("too_large", `The extracted text is longer than ${String(this.#maxBytes)} bytes`);
        }

        if (this.#headFilled < this.#head.byteLength) {
            const room = Math.min(bytes.byteLength, this.#head.byteLength - this.#headFilled);

            this.#head.set(bytes.subarray(0, room), this.#headFilled);
            this.#headFilled += room;
        }

        for (let offset = 0; offset < bytes.byteLength;) {
            const take = Math.min(bytes.byteLength - offset, this.#partBytes - this.#filled);

            this.#slab.set(bytes.subarray(offset, offset + take), this.#filled);
            this.#filled += take;
            offset += take;

            // A full slab goes out; the last, partial one goes in `finish`.
            if (this.#filled === this.#partBytes) {
                await this.#uploadPart();
            }
        }
    }

    async #uploadPart(): Promise<void> {
        this.#upload ??= await this.#store.createMultipartUpload(this.#key, { contentType: "text/plain" });

        const part = await this.#upload.uploadPart(this.#parts.length + 1, this.#slab.subarray(0, this.#filled));

        this.#parts.push({ etag: part.etag, partNumber: part.partNumber });
        this.#filled = 0;
    }
}
