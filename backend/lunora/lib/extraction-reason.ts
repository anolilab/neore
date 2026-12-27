/**
 * Why a chat attachment's text could not be read (`chatFiles.extractionReason`), and how each reason is worded for the
 * person. The parser's own answers (status codes, xberg's wording) never reach a row or a screen: `classifyParserAnswer`
 * turns one into a reason here, and everything the person sees is chosen from these tables.
 *
 * Only imports the document limits, which import nothing.
 */
import { hasLiveDocumentJob } from "./document-job-id";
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
    "cancelled",
] as const;

export type ExtractionReason = (typeof EXTRACTION_REASONS)[number];

/** Reasons a second attempt can fix: the parser was slow or away, the file is fine, or the person stopped the read. */
export const RETRYABLE_EXTRACTION_REASONS: ReadonlySet<ExtractionReason> = new Set<ExtractionReason>(["cancelled", "timeout", "unavailable"]);

/** One sentence for the attachment chip, for a person. */
export const EXTRACTION_MESSAGES: Record<ExtractionReason, string> = {
    cancelled: "Reading this document was stopped.",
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

/** What the document-jobs Worker reads (`services/document-jobs/README.md`, "Limits"): its failures say these, not the parser's. */
export const MAX_JOB_DOCUMENT_GIB = 2;
export const MAX_JOB_DOCUMENT_PAGES = 20_000;

const JOB_EXTRACTION_MESSAGES: Partial<Record<ExtractionReason, string>> = {
    too_large: `This document is larger than ${String(MAX_JOB_DOCUMENT_GIB)} GB, so its text could not be read.`,
    too_many_pages: `This document has more than ${String(MAX_JOB_DOCUMENT_PAGES)} pages, so its text could not be read. Split it into smaller files.`,
};

/** The sentence stored with a failed row. A failure of the document jobs words its own limits, never the Worker parser's. */
export const extractionMessageFor = (reason: ExtractionReason, fromJob: boolean): string =>
    (fromJob ? JOB_EXTRACTION_MESSAGES[reason] : undefined) ?? EXTRACTION_MESSAGES[reason];

/** The reason in a clause that follows "<file> could not be read:", for the note a message carries to the model. */
const EXTRACTION_CLAUSES: Record<ExtractionReason, string> = {
    cancelled: "reading it was stopped",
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

/** The limits of the Worker parser are not the document jobs' (2 GB, 20,000 pages): for a row a job read, the clause names no number. */
const JOB_EXTRACTION_CLAUSES: Partial<Record<ExtractionReason, string>> = {
    too_large: "it is too large",
    too_many_pages: "it has too many pages",
};

/** The note that stands in for a document the model cannot be given as text or as a file it reads. `fromJob`: a document job read the row. */
export const extractionFailureNote = (filename: string | undefined, reason: unknown, fromJob = false): string => {
    const known = extractionReasonOf(reason);
    const clause = (fromJob ? JOB_EXTRACTION_CLAUSES[known] : undefined) ?? EXTRACTION_CLAUSES[known];

    return `${filename?.replaceAll(/\s+/gu, " ").trim() || "The attached document"} could not be read: ${clause}`;
};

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

/**
 * A job row (`extractionJobId` set) that has had no sign of life this long reads as failed. Generous on purpose: a document that is not a PDF is
 * one slice, a slice may take 120 s with nothing sent, and the reconcile (`agent/extraction-jobs.ts`) asks the job itself and refreshes the
 * row while it still runs.
 */
export const STALE_JOB_MS = 20 * 60 * 1000;

interface StaleCandidate {
    extractionJobId?: string;
    extractionPendingAt?: number;
    extractionProgress?: { updatedAt: number };
    extractionStatus?: string;
}

/** The last sign of life of a job row: its latest progress, else the time it was started. */
export const jobLastSeenAt = (file: StaleCandidate): number | undefined => file.extractionProgress?.updatedAt ?? file.extractionPendingAt;

/**
 * A row whose run is lost: a `pending` one past {@link STALE_PENDING_MS}, or a `processing` job past {@link STALE_JOB_MS} with no progress. A
 * job is judged by its progress, never by how long it has run, so a long document that keeps reporting is never shown as failed.
 */
export const isStalePending = (file: StaleCandidate, now: number): boolean => {
    if (file.extractionStatus === "processing" && hasLiveDocumentJob(file)) {
        const seen = jobLastSeenAt(file);

        return seen !== undefined && now - seen > STALE_JOB_MS;
    }

    return file.extractionStatus === "pending" && file.extractionPendingAt !== undefined && now - file.extractionPendingAt > STALE_PENDING_MS;
};

/**
 * What the document-jobs Worker's `reason` becomes for a row (`services/document-jobs/README.md`, "API"). Its wording never reaches a row or a
 * screen, and a code this does not know reads as a plain `failed`. The reasons a second try can fix map to `unavailable` or `timeout`, so the
 * chip offers it.
 */
const JOB_REASONS: Readonly<Record<string, ExtractionReason>> = {
    cancelled: "cancelled",
    container_failed: "unavailable",
    cpu_limit: "failed",
    empty: "no_text",
    job_timeout: "timeout",
    memory_limit: "failed",
    no_text: "no_text",
    timeout: "timeout",
    too_large: "too_large",
    too_many_ocr_pages: "too_many_pages",
    too_many_pages: "too_many_pages",
    unreadable: "unreadable",
    unsupported_format: "unsupported",
};

export const jobReasonOf = (reason: unknown): ExtractionReason =>
    typeof reason === "string" && Object.hasOwn(JOB_REASONS, reason) ? JOB_REASONS[reason]! : "failed";
