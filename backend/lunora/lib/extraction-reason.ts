/**
 * Why a chat attachment's text could not be read (`chatFiles.extractionReason`), and how each reason is worded for the
 * person. The parser's own answers (status codes, xberg's wording) never reach a row or a screen: `classifyParserAnswer`
 * turns one into a reason here, and everything the person sees is chosen from these tables.
 *
 * Only imports the document limits, which import nothing.
 */
import { MAX_EXTRACTION_DOCUMENT_MEGABYTES, MAX_EXTRACTION_DOCUMENT_PAGES } from "./document-limits";

export const EXTRACTION_REASONS = [
    "too_large",
    "too_many_pages",
    "unsupported",
    "unreadable",
    "no_text",
    "scanned",
    "timeout",
    "unavailable",
    "failed",
] as const;

export type ExtractionReason = (typeof EXTRACTION_REASONS)[number];

/** Reasons a second attempt can fix: the parser was slow or away, the file is fine. */
export const RETRYABLE_EXTRACTION_REASONS: ReadonlySet<ExtractionReason> = new Set<ExtractionReason>(["timeout", "unavailable"]);

/** One sentence for the attachment chip, for a person. */
export const EXTRACTION_MESSAGES: Record<ExtractionReason, string> = {
    failed: "This document could not be read.",
    no_text: "No text was found in this document.",
    scanned: "This looks like a scan without a text layer, so it could not be read.",
    timeout: "Reading this document took too long.",
    too_large: `This document is larger than ${String(MAX_EXTRACTION_DOCUMENT_MEGABYTES)} MB, so its text could not be read.`,
    too_many_pages: `This document has more than ${String(MAX_EXTRACTION_DOCUMENT_PAGES)} pages, so its text could not be read. Split it into smaller files.`,
    unavailable: "The document reader is not available right now.",
    unreadable: "This document could not be read. It may be damaged or protected.",
    unsupported: "This file type is not supported, so its text could not be read.",
};

/** The reason in a clause that follows "<file> could not be read:", for the note a message carries to the model. */
const EXTRACTION_CLAUSES: Record<ExtractionReason, string> = {
    failed: "reading it failed",
    no_text: "it contains no text",
    scanned: "it is a scan without a text layer",
    timeout: "reading it took too long",
    too_large: `it is larger than ${String(MAX_EXTRACTION_DOCUMENT_MEGABYTES)} MB`,
    too_many_pages: `it has more than ${String(MAX_EXTRACTION_DOCUMENT_PAGES)} pages`,
    unavailable: "the document reader was not available",
    unreadable: "it may be damaged or protected",
    unsupported: "this file type is not supported",
};

const isExtractionReason = (value: unknown): value is ExtractionReason => EXTRACTION_REASONS.includes(value as ExtractionReason);

/** The reason of a failed row; a row from before reasons existed (or an unknown value) is a plain `failed`. */
export const extractionReasonOf = (value: unknown): ExtractionReason => (isExtractionReason(value) ? value : "failed");

/** The note that stands in for a document the model cannot be given as text or as a file it reads. */
export const extractionFailureNote = (filename: string | undefined, reason: unknown): string =>
    `${filename?.replaceAll(/\s+/gu, " ").trim() || "The attached document"} could not be read: ${EXTRACTION_CLAUSES[extractionReasonOf(reason)]}`;

const field = (body: unknown, key: string): unknown => (typeof body === "object" && body !== null ? (body as Record<string, unknown>)[key] : undefined);

/** The parser's error body as one lower-case string to look for its wording in. */
const wordingOf = (body: unknown): string =>
    [field(body, "error"), field(body, "details")]
        .filter((part): part is string => typeof part === "string")
        .join(" ")
        .toLowerCase();

/**
 * The reason for a parser answer that was not a success, by status first and by the body's own wording where the status
 * is not specific (today's parser answers every failure with a 500 and a `details` line).
 */
export const classifyParserAnswer = (status: number, body: unknown): ExtractionReason => {
    if (status === 413) {
        // A text file within the size cap, but not once it is decoded: "larger than 25 MB" would be false.
        return field(body, "reason") === "text_too_large" ? "failed" : "too_large";
    }

    if (status === 422 && field(body, "reason") === "too_many_pages") {
        return "too_many_pages";
    }

    if (status === 415) {
        return "unsupported";
    }

    const wording = wordingOf(body);

    if (status === 422 && field(body, "reason") === "no_text") {
        return field(body, "scanned") === true ? "scanned" : "no_text";
    }

    if (wording.includes("unsupported format")) {
        return "unsupported";
    }

    if (status === 422 || wording.includes("could not parse")) {
        return "unreadable";
    }

    return status >= 500 ? "unavailable" : "failed";
};

/** A `pending` row this old has lost its job (a commit that failed after the global write): the chip says so and offers "Try again". */
export const STALE_PENDING_MS = 5 * 60 * 1000;

export const isStalePending = (file: { extractionPendingAt?: number; extractionStatus?: string }, now: number): boolean =>
    file.extractionStatus === "pending" && file.extractionPendingAt !== undefined && now - file.extractionPendingAt > STALE_PENDING_MS;
