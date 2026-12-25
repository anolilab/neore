/**
 * Extracted document text that does not fit a row. A `chatFiles` row holds at most 2 MB, and a dense 25 MB PDF extracts to
 * more, so past {@link EXTRACTED_TEXT_PREVIEW_BYTES} the whole text is an R2 object (`extracted/<fileId>.txt`, in the same
 * private bucket as the file and reached only through `ctx.storage`, never signed or served) and the row keeps a preview.
 *
 * Every reader of the text goes through {@link readDocumentTexts}, so a document of 256 KB to 2 MB reaches the prompt whole,
 * as it did when the row held it, within one byte budget for the whole message.
 */
import type { Id } from "../_generated/dataModel";
import { LunoraError } from "lunorash/server";

import { readStoredText, type StorageReader } from "./storage-read";

/** The most of the text a row keeps (UTF-8 bytes); a longer text is stored whole in R2. */
export const EXTRACTED_TEXT_PREVIEW_BYTES = 256 * 1024;

/** The most of the text an object may hold (UTF-8 bytes): the parser's 32 MB content limit, at up to four bytes a character, with room. */
export const MAX_EXTRACTED_TEXT_BYTES = 64 * 1024 * 1024;

/** The R2 key of a file's extracted text. Kept apart from `agent-files/` so no chat-file key pattern matches it. */
export const extractedTextKeyFor = (fileId: Id<"chatFiles"> | string): string => `extracted/${fileId}.txt`;

const EXTRACTED_KEY = /^extracted\/([^/]+)\.txt$/u;

/** The id of the file whose extracted text `key` is, or `undefined` for any other key. */
export const extractedTextOwner = (key: string): Id<"chatFiles"> | undefined => {
    const match = EXTRACTED_KEY.exec(key);

    return match ? (match[1] as Id<"chatFiles">) : undefined;
};

/** The first `maxBytes` bytes of `bytes` as text, cut on a character boundary. */
export const utf8Prefix = (bytes: Uint8Array, maxBytes: number): string => {
    let end = Math.min(bytes.byteLength, maxBytes);

    // `end` is the first byte left out: while it continues a character (10xxxxxx), that character starts before it and goes too.
    while (end > 0 && end < bytes.byteLength && (bytes[end]! & 0xc0) === 0x80) {
        end -= 1;
    }

    return new TextDecoder().decode(bytes.subarray(0, end));
};

/** The first {@link EXTRACTED_TEXT_PREVIEW_BYTES} bytes of `bytes` as text, cut on a character boundary. */
export const extractedTextPreview = (bytes: Uint8Array): string => utf8Prefix(bytes, EXTRACTED_TEXT_PREVIEW_BYTES);

/**
 * The most document text one message may carry in all (UTF-8 bytes): a message is one row and a row holds at most 2 MB
 * (`MAX_LENGTH.document`), with the person's own words and the labels beside it. Every document shares it.
 */
export const MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES = 1_900_000;

const encoder = new TextEncoder();

/** The UTF-8 bytes of the string `text` fields of `parts`: what a message already carries when documents are added to it. */
export const textBytesOf = (parts: ReadonlyArray<{ text?: unknown }>): number =>
    parts.reduce((sum, part) => sum + (typeof part.text === "string" ? encoder.encode(part.text).byteLength : 0), 0);

/** The columns {@link readDocumentTexts} reads of one attached document. */
export interface ExtractedDocument {
    /** UTF-16 units in the whole text; a text of N units is at least N bytes. */
    extractedChars?: number;
    extractedText?: string;
    extractedTextKey?: string;
    /** The id `readDocument` takes, named in the marker of a cut text so the model can read the rest. Without it the marker has no hint. */
    fileId?: string;
    filename?: string;
}

/** The agent tool that reads a range of an attached document's text (`chat/tools/read-document.ts`). */
export const READ_DOCUMENT_TOOL = "readDocument";

/**
 * Shown to the model where a document's text was cut; English, like the document label (`documentTextPart`). With a `fileId` it
 * says how to get the rest.
 */
export const cutMarker = (filename: string | undefined, shown: number, total: number, fileId?: string): string =>
    `[Only the first ${String(shown)} of ${String(total)} characters of ${filename?.replaceAll(/\s+/gu, " ").trim() || "this document"} are shown.${
        fileId ? ` Call ${READ_DOCUMENT_TOOL} with fileId "${fileId}" and a character range to read more.` : ""
    }]`;

const withCut = (text: string, maxBytes: number, document: ExtractedDocument, total: number): { bytes: number; text: string } => {
    const bytes = new TextEncoder().encode(text);

    if (bytes.byteLength <= maxBytes) {
        return { bytes: bytes.byteLength, text };
    }

    const cut = utf8Prefix(bytes, maxBytes);

    return { bytes: maxBytes, text: `${cut}\n\n${cutMarker(document.filename, cut.length, total, document.fileId)}` };
};

/**
 * The text of each attached document, in order, read one at a time under ONE byte budget for the message
 * ({@link MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES}), so the message row can hold them all. A document whose whole text fits what is left is
 * given whole, from R2 when the row names an object (an object is never downloaded past what is left, and not at all when its
 * character count says it cannot fit). Otherwise the row's preview stands in, cut to what is left, with a marker saying how much of
 * the text it is. An object that cannot be read is logged and treated the same way. `undefined` for a document with no text.
 */
export const readDocumentTexts = async (
    ctx: { storage?: unknown },
    documents: ExtractedDocument[],
    /** Bytes the message's other text (the person's words, page context) already takes of the budget. */
    alreadyUsedBytes = 0,
    /** The most document text this turn carries (UTF-8 bytes), when the model's context takes less than a row (`chat/lib/document-budget.ts`). */
    budgetBytes = MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES,
): Promise<(string | undefined)[]> => {
    let left = Math.max(0, Math.min(budgetBytes, MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES) - alreadyUsedBytes);
    const texts: (string | undefined)[] = [];

    for (const document of documents) {
        const total = document.extractedChars ?? document.extractedText?.length ?? 0;
        // Room for the text itself: what is left, less the marker this document may need (its real length, the file name included).
        const room = Math.max(0, left - encoder.encode(cutMarker(document.filename, total, total, document.fileId)).byteLength - 2);
        let text = document.extractedText;
        let whole = !document.extractedTextKey;

        if (document.extractedTextKey && total <= room) {
            try {
                text = await readStoredText(ctx.storage as StorageReader | undefined, document.extractedTextKey, { maxBytes: room });
                whole = true;
            } catch (error) {
                // Too long for what is left is expected; anything else is worth a log. Either way the preview stands in.
                if (!(error instanceof LunoraError && error.code === "PAYLOAD_TOO_LARGE")) {
                    console.error(`Failed to read extracted text ${document.extractedTextKey}; using the preview:`, error);
                }
            }
        }

        if (text === undefined) {
            texts.push(undefined);
            continue;
        }

        const taken = withCut(text, room, document, whole ? text.length : total);

        // A text read whole that fit has no marker; a preview of a longer text always has one.
        const final = !whole && taken.text === text ? `${text}\n\n${cutMarker(document.filename, text.length, total, document.fileId)}` : taken.text;

        left -= new TextEncoder().encode(final).byteLength;
        texts.push(final);
    }

    return texts;
};

/** The most of one `readDocument` call, in characters. */
export const READ_DOCUMENT_MAX_CHARS = 50_000;

export interface DocumentRange {
    from: number;
    /** Whether text follows `to`. */
    more: boolean;
    text: string;
    /** The offset the text ends at; less than asked when the range was capped or the text ended. */
    to: number;
    total: number;
}

const LEADING_LOW_SURROGATE = /^[\uDC00-\uDFFF]/u;
const TRAILING_HIGH_SURROGATE = /[\uD800-\uDBFF]$/u;

/** A range cut inside a surrogate pair would start or end with half a character: drop the half. */
const dropSplitPair = (text: string): string => {
    let out = text;

    if (LEADING_LOW_SURROGATE.test(out)) {
        out = out.slice(1);
    }

    if (TRAILING_HIGH_SURROGATE.test(out)) {
        out = out.slice(0, -1);
    }

    return out;
};

/**
 * Characters `from` to `to` of a document's text, in the units `extractedChars` counts (UTF-16), exact for any script. One call returns
 * at most {@link READ_DOCUMENT_MAX_CHARS}. A text in R2 is read as a stream of its first `to` x 3 bytes (a UTF-16 unit is at most three
 * UTF-8 bytes; R2 clamps the range to the object) and the stream is dropped once `to` is reached, so a 20 MB text is never held
 * whole: only the requested window is kept. A character offset has no fixed byte offset in UTF-8, so the cost is a read up to `to`.
 * An object that cannot be read falls back to the row's preview, which holds the first part of the text.
 */
export const readDocumentRange = async (ctx: { storage?: unknown }, document: ExtractedDocument, from: number, to: number): Promise<DocumentRange> => {
    const total = document.extractedChars ?? document.extractedText?.length ?? 0;
    const start = Math.min(Math.max(0, Math.floor(from)), total);
    const end = Math.min(Math.floor(to), total, start + READ_DOCUMENT_MAX_CHARS);

    if (end <= start) {
        return { from: start, more: start < total, text: "", to: start, total };
    }

    const storage = ctx.storage as
        | { download?: (key: string, options?: { range?: { length: number; offset: number } }) => Promise<{ body: ReadableStream | null } | null> }
        | undefined;
    const result = (text: string): DocumentRange => {
        const clean = dropSplitPair(text);

        return { from: start, more: start + clean.length < total, text: clean, to: start + clean.length, total };
    };

    if (document.extractedTextKey && storage?.download) {
        try {
            const object = await storage.download(document.extractedTextKey, { range: { length: end * 3, offset: 0 } });

            if (!object?.body) {
                throw new LunoraError("NOT_FOUND", `Stored object not found: ${document.extractedTextKey}`);
            }

            const reader = object.body.getReader();
            const decoder = new TextDecoder();
            let position = 0;
            let taken = "";

            for (;;) {
                const { done, value } = await reader.read();
                const chunk = done ? decoder.decode() : decoder.decode(value, { stream: true });

                if (chunk.length > 0) {
                    if (position + chunk.length > start && position < end) {
                        taken += chunk.slice(Math.max(0, start - position), end - position);
                    }

                    position += chunk.length;
                }

                if (done || position >= end) {
                    break;
                }
            }

            await reader.cancel().catch(() => undefined);

            return result(taken);
        } catch (error) {
            console.error(`Failed to read extracted text ${document.extractedTextKey}; using the preview:`, error);
        }
    }

    return result((document.extractedText ?? "").slice(start, end));
};
