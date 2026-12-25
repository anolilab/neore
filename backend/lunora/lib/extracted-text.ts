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
    /** The id `readDocument` takes, named in the marker of a cut text so the model can read the rest when the run offers the tool. */
    fileId?: string;
    filename?: string;
}

/** The agent tool that reads a range of an attached document's text (`chat/tools/read-document.ts`). */
export const READ_DOCUMENT_TOOL = "readDocument";

/**
 * Told to the model in the system prompt of a run that offers `readDocument` (`chat/execute.ts`), and only then: the marker below is
 * saved with the message, before any tool exists, so it names the file id but never promises a tool a run may not have (a group turn,
 * a model without tools, a bot or skill that excludes it, a locked chat).
 */
export const READ_DOCUMENT_NOTE = `Attached document text can end with a line "[Only the first N of M characters of <file> are shown (file id "<id>").]". Read the rest with the ${READ_DOCUMENT_TOOL} tool: pass that file id and a character range starting at N. Pass the cursor of the previous call to read on cheaply.`;

/** Shown to the model where a document's text was cut; English, like the document label (`documentTextPart`). With a `fileId` it names the file. */
export const cutMarker = (filename: string | undefined, shown: number, total: number, fileId?: string): string =>
    `[Only the first ${String(shown)} of ${String(total)} characters of ${filename?.replaceAll(/\s+/gu, " ").trim() || "this document"} are shown${
        fileId ? ` (file id "${fileId}")` : ""
    }.]`;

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

/** The most one run reads through `readDocument`, in characters: what the model can use, and what a loop of calls may cost. */
export const READ_DOCUMENT_RUN_CAP_CHARS = 400_000;

/** Where a range ended in the stored bytes, so the next call reads on from there instead of from the start. */
export interface DocumentCursor {
    bytes: number;
    chars: number;
}

export interface DocumentRange {
    /** The position after `to` in the object, when it is known. */
    cursor?: DocumentCursor;
    from: number;
    /** Whether text follows `to`. */
    more: boolean;
    text: string;
    /** The offset the text ends at; less than asked when the range was capped or the text ended. */
    to: number;
    total: number;
}

/** A cursor as the model carries it. Bound to the file; a cursor that does not fit the request is ignored, and the range is read from the start. */
export const encodeCursor = (fileId: string, cursor: DocumentCursor): string => `${fileId}.${String(cursor.chars)}.${String(cursor.bytes)}`;

export const decodeCursor = (fileId: string, value: string | undefined): DocumentCursor | undefined => {
    if (!value?.startsWith(`${fileId}.`)) {
        return undefined;
    }

    const [chars, bytes, ...rest] = value.slice(fileId.length + 1).split(".");
    const parsed = { bytes: Number(bytes), chars: Number(chars) };

    // A UTF-16 unit is one to three UTF-8 bytes.
    return rest.length === 0 &&
        Number.isSafeInteger(parsed.chars) &&
        Number.isSafeInteger(parsed.bytes) &&
        parsed.chars <= parsed.bytes &&
        parsed.bytes <= parsed.chars * 3
        ? parsed
        : undefined;
};

const LEADING_LOW_SURROGATE = /^[\uDC00-\uDFFF]/u;
const TRAILING_HIGH_SURROGATE = /[\uD800-\uDBFF]$/u;

type Download = (key: string, options?: { range?: { length: number; offset: number } }) => Promise<{ body: ReadableStream | null; size?: number } | null>;

/**
 * `take` units of the stored text, after skipping `skip` of them, from the bytes at `offset`. Streamed and dropped once taken, so only
 * the window is kept. `bytesBefore` is the size of the skipped part. `undefined` when `offset` is inside a character.
 */
const streamWindow = async (
    download: Download,
    key: string,
    window: { length: number; offset: number; skip: number; take: number },
): Promise<{ bytesBefore: number; text: string } | undefined> => {
    const object = await download(key, { range: { length: window.length, offset: window.offset } });

    if (!object?.body) {
        throw new LunoraError("NOT_FOUND", `Stored object not found: ${key}`);
    }

    const reader = object.body.getReader();
    const decoder = new TextDecoder();
    const utf8 = new TextEncoder();
    const stop = window.skip + window.take;
    let position = 0;
    let bytesBefore = 0;
    let text = "";
    let first = window.offset > 0;

    for (;;) {
        const { done, value } = await reader.read();

        if (first && value && value.byteLength > 0) {
            first = false;

            // A continuation byte first: the offset is in the middle of a character.
            if ((value[0]! & 0xc0) === 0x80) {
                await reader.cancel().catch(() => undefined);

                return undefined;
            }
        }

        const chunk = done ? decoder.decode() : decoder.decode(value, { stream: true });

        if (chunk.length > 0) {
            if (position < window.skip) {
                bytesBefore += utf8.encode(chunk.slice(0, window.skip - position)).byteLength;
            }

            if (position + chunk.length > window.skip && position < stop) {
                text += chunk.slice(Math.max(0, window.skip - position), stop - position);
            }

            position += chunk.length;
        }

        if (done || position >= stop) {
            break;
        }
    }

    await reader.cancel().catch(() => undefined);

    return { bytesBefore, text };
};

/**
 * Characters `from` to `to` of a document's text, in the units `extractedChars` counts (UTF-16), exact for any script. One call returns
 * at most {@link READ_DOCUMENT_MAX_CHARS}, and never fewer than the two units that keep a surrogate pair whole.
 *
 * A text in R2 is streamed from a ranged read and dropped once the range is reached, so a 20 MB text is never held whole. A character
 * offset has no fixed byte offset, so without a `cursor` the read starts at byte 0 and costs a read up to `to`; with the cursor an earlier
 * call returned for this very offset (`chars` equal to `from`), it is a ranged read from that byte, so paging through a document costs
 * the document once. A cursor in the middle of a character, or one that does not fit, is ignored. An object that cannot be read falls
 * back to the row's preview, which holds the first part of the text.
 */
export const readDocumentRange = async (
    ctx: { storage?: unknown },
    document: ExtractedDocument,
    from: number,
    to: number,
    cursor?: DocumentCursor,
): Promise<DocumentRange> => {
    const total = document.extractedChars ?? document.extractedText?.length ?? 0;
    const start = Math.min(Math.max(0, Math.floor(from)), total);

    if (start >= total) {
        return { from: start, more: false, text: "", to: start, total };
    }

    // At least two units, so one of them inside a surrogate pair still leaves a character.
    const end = Math.min(Math.max(Math.floor(to), start + 2), total, start + READ_DOCUMENT_MAX_CHARS);
    const want = end - start;
    const finish = (taken: string, source: { bytesBefore: number; offset: number } | undefined): DocumentRange => {
        // One unit more was read: it completes a pair cut at `end`, and is dropped otherwise.
        // A code point above the BMP read at `want - 1` is a whole pair spanning `end`.
        let text = taken.length > want && (taken.codePointAt(want - 1) ?? 0) > 0xff_ff ? taken.slice(0, want + 1) : taken.slice(0, want);
        const lead = LEADING_LOW_SURROGATE.test(text) ? 1 : 0;

        text = text.slice(lead);

        if (TRAILING_HIGH_SURROGATE.test(text)) {
            text = text.slice(0, -1);
        }

        const next = start + lead + text.length;

        return {
            // The byte position is known only from a read that began on a character and skipped none of a pair.
            ...(source &&
                lead === 0 &&
                next < total && { cursor: { bytes: source.offset + source.bytesBefore + new TextEncoder().encode(text).byteLength, chars: next } }),
            from: start + lead,
            more: next < total,
            text,
            to: next,
            total,
        };
    };
    const download = (ctx.storage as { download?: Download } | undefined)?.download?.bind(ctx.storage);

    if (document.extractedTextKey && download) {
        const key = document.extractedTextKey;
        const fromStart = async () => {
            const read = await streamWindow(download, key, { length: (end + 1) * 3, offset: 0, skip: start, take: want + 1 });

            return read && { ...read, offset: 0 };
        };

        try {
            // A bad cursor is not an error: the range is read from the start.
            const fromCursor =
                cursor?.chars === start
                    ? await streamWindow(download, key, { length: (want + 1) * 3, offset: cursor.bytes, skip: 0, take: want + 1 }).then(
                          (read) => read && { ...read, offset: cursor.bytes },
                      )
                    : undefined;
            const read = fromCursor ?? (await fromStart());

            if (read) {
                return finish(read.text, read);
            }
        } catch (error) {
            console.error(`Failed to read extracted text ${key}; using the preview:`, error);
        }
    }

    return finish((document.extractedText ?? "").slice(start, end + 1), undefined);
};
