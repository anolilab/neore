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
    filename?: string;
}

/** Shown to the model where a document's text was cut; English, like the document label (`documentTextPart`). */
const cutMarker = (filename: string | undefined, shown: number, total: number): string =>
    `[Only the first ${String(shown)} of ${String(total)} characters of ${filename?.replaceAll(/\s+/gu, " ").trim() || "this document"} are shown.]`;

const withCut = (text: string, maxBytes: number, document: ExtractedDocument, total: number): { bytes: number; text: string } => {
    const bytes = new TextEncoder().encode(text);

    if (bytes.byteLength <= maxBytes) {
        return { bytes: bytes.byteLength, text };
    }

    const cut = utf8Prefix(bytes, maxBytes);

    return { bytes: maxBytes, text: `${cut}\n\n${cutMarker(document.filename, cut.length, total)}` };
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
): Promise<(string | undefined)[]> => {
    let left = Math.max(0, MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES - alreadyUsedBytes);
    const texts: (string | undefined)[] = [];

    for (const document of documents) {
        const total = document.extractedChars ?? document.extractedText?.length ?? 0;
        // Room for the text itself: what is left, less the marker this document may need (its real length, the file name included).
        const room = Math.max(0, left - encoder.encode(cutMarker(document.filename, total, total)).byteLength - 2);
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
        const final = !whole && taken.text === text ? `${text}\n\n${cutMarker(document.filename, text.length, total)}` : taken.text;

        left -= new TextEncoder().encode(final).byteLength;
        texts.push(final);
    }

    return texts;
};
