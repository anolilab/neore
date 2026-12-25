/**
 * Extracted document text that does not fit a row. A `chatFiles` row holds at most 2 MB, and a dense 25 MB PDF extracts to
 * more, so past {@link EXTRACTED_TEXT_PREVIEW_BYTES} the whole text is an R2 object (`extracted/<fileId>.txt`, in the same
 * private bucket as the file and reached only through `ctx.storage`, never signed or served) and the row keeps a preview.
 *
 * Every reader of the text goes through {@link readExtractedText}, so a document of 256 KB to 2 MB reaches the prompt whole,
 * as it did when the row held it.
 */
import type { Id } from "../_generated/dataModel";
import { readStoredText, type StorageReader } from "./storage-read";

/** The most of the text a row keeps (UTF-8 bytes); a longer text is stored whole in R2. */
export const EXTRACTED_TEXT_PREVIEW_BYTES = 256 * 1024;

/** The most of the text an object may hold (UTF-8 bytes): the parser's 32 MB content limit, at up to four bytes a character, with room. */
export const MAX_EXTRACTED_TEXT_BYTES = 64 * 1024 * 1024;

/** The R2 key of a file's extracted text. Kept apart from `agent-files/` so no chat-file key pattern matches it. */
export const extractedTextKeyFor = (fileId: Id<"chatFiles"> | string): string => `extracted/${fileId}.txt`;

/** The first {@link EXTRACTED_TEXT_PREVIEW_BYTES} bytes of `bytes` as text, cut on a character boundary. */
export const extractedTextPreview = (bytes: Uint8Array): string => {
    let end = Math.min(bytes.byteLength, EXTRACTED_TEXT_PREVIEW_BYTES);

    // `end` is the first byte left out: while it continues a character (10xxxxxx), that character starts before it and goes too.
    while (end > 0 && end < bytes.byteLength && (bytes[end]! & 0xc0) === 0x80) {
        end -= 1;
    }

    return new TextDecoder().decode(bytes.subarray(0, end));
};

/**
 * The most text a message may carry from one document (UTF-8 bytes): a message is one row, and a row holds at most 2 MB
 * (`MAX_LENGTH.document`), so a longer text could not be saved with the message that attaches it. Past this the reader answers nothing,
 * and the caller sends the file itself, as it did when such a text could not be kept at all.
 */
export const MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES = 1_900_000;

/** The columns {@link readExtractedText} reads. */
export interface ExtractedTextColumns {
    extractedText?: string;
    extractedTextKey?: string;
}

/**
 * The full extracted text of a file: from R2 when the row names an object, else the row's own text. An object that cannot be read
 * is logged and the row's preview stands in, so a send is never refused for it. A text too long for a message row
 * ({@link MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES}) is `undefined`.
 */
export const readExtractedText = async (ctx: { storage?: unknown }, file: ExtractedTextColumns): Promise<string | undefined> => {
    if (!file.extractedTextKey) {
        return file.extractedText;
    }

    try {
        const text = await readStoredText(ctx.storage as StorageReader | undefined, file.extractedTextKey, { maxBytes: MAX_EXTRACTED_TEXT_BYTES });

        return new TextEncoder().encode(text).byteLength > MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES ? undefined : text;
    } catch (error) {
        console.error(`Failed to read extracted text ${file.extractedTextKey}; using the preview:`, error);

        return file.extractedText;
    }
};
