/**
 * Document text extraction — calls the document-parser Cloudflare Worker
 * to extract text, tables, and metadata from uploaded files.
 *
 * Flow:
 *   1. `file.finalizeChatUpload` stores the uploaded file in R2 (`lib/chat-upload.ts`)
 *   2. Scheduler triggers `extractDocumentText` action
 *   3. This action fetches file bytes, sends them to the parser Worker
 *   4. Extracted text is saved back to the `chatFiles` table
 *   5. Chat HTTP action checks `extractedText` when building AI context
 *
 * Behind the PostHog flag `documentParserJobs` (and only where the `documentJobs` binding and its secret are set), step 3 is instead a
 * job on the container-backed Worker, which settles the row later through the `document-extractions` queue (`agent/extraction-jobs.ts`).
 */
import { createDocumentParserClient, extractDocument, type ExtractResponse } from "@neore/service-sdk/document-parser";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction, type ActionCtx as ActionContext } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import { MAX_EXTRACTION_DOCUMENT_BYTES } from "../lib/document-limits";
import { EXTRACTED_TEXT_PREVIEW_BYTES, MAX_EXTRACTED_TEXT_BYTES, extractedTextKeyFor, extractedTextPreview } from "../lib/extracted-text";
import { EXTRACTION_MESSAGES, classifyParserAnswer, type ExtractionReason } from "../lib/extraction-reason";
import { FETCH_TIMEOUT_LONG_MS } from "../lib/fetch-timeout";
import { isServiceBound, serviceFetch } from "../lib/services";
import { readStoredObject } from "../lib/storage-read";
import { submitDocumentJob, type SubmitOutcome } from "./extraction-jobs";

/**
 * MIME types that are worth extracting text from. A list of its own, not `UPLOAD_ALLOWED_MIME`: it says what the parser reads, which
 * includes types that arrive another way (an archive's contents, a URL) and not only what an upload may be.
 * Images are handled natively by vision models, so we skip them.
 * Audio/video don't have extractable text.
 */
const EXTRACTABLE_MIME_TYPES = new Set([
    // E-books
    "application/epub+zip",
    // Data formats
    "application/json",
    "application/msword",
    // Documents
    "application/pdf",
    "application/rtf",
    // Spreadsheets
    "application/vnd.ms-excel",
    // Presentations
    "application/vnd.ms-powerpoint",
    "application/vnd.oasis.opendocument.presentation",
    "application/vnd.oasis.opendocument.spreadsheet",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/xml",
    "application/yaml",
    // Archives (xberg extracts the contained documents)
    "application/zip",
    "text/csv",
    "text/html",
    "text/javascript",
    "text/markdown",
    // Text
    "text/plain",
    "text/tab-separated-values",
    "text/x-c",
    "text/x-java",
    "text/x-python",
    "text/x-typescript",
    "text/xml",
    "text/yaml",
]);

/** The pause before the one retry of a parser that was away. */
export const EXTRACTION_RETRY_DELAY_MS = 2000;

/** Whether `error` is the storage read's size refusal. */
const isTooLarge = (error: unknown): boolean => error instanceof LunoraError && error.code === "PAYLOAD_TOO_LARGE";

/**
 * The error of an attempt that never got an answer: the call threw, or the generated client caught a failed `fetch` (an abort, a refused
 * connection) and returned it as `error` with no `response`.
 */
const transportErrorOf = (answer: unknown): unknown => {
    if (answer instanceof Error) {
        return answer;
    }

    const { error, response } = answer as { error?: unknown; response?: unknown };

    return response ? undefined : (error ?? new Error("no response"));
};

/** An abort or timeout of `AbortSignal.timeout`. */
const isTimeout = (answer: unknown): boolean => {
    const error = transportErrorOf(answer) as { name?: unknown } | undefined;

    return error?.name === "TimeoutError" || error?.name === "AbortError";
};

/** An answer worth one more try: no answer at all (not a timeout, the next would take as long), or a 5xx that names no cause. */
const isRetryable = (answer: unknown): boolean => {
    if (transportErrorOf(answer) !== undefined) {
        return !isTimeout(answer);
    }

    const { error, response } = answer as { error?: unknown; response: { ok: boolean; status: number } };

    return !response.ok && response.status >= 500 && classifyParserAnswer(response.status, error) === "unavailable";
};

/**
 * Check if a MIME type is extractable.
 * Also matches any `text/*` type.
 */
export const isExtractable = (mimeType: string): boolean => {
    if (mimeType.startsWith("text/")) {
        return true;
    }

    return EXTRACTABLE_MIME_TYPES.has(mimeType);
};

/** A parsed document as the model reads it: its main content, then its tables as markdown. */
export const documentTextOf = (result: ExtractResponse): string => {
    const content = result.content || "";
    const tableMarkdown = (result.tables ?? [])
        .map((table, index) => (table.markdown ? `\n\n### Table ${String(index + 1)}\n${table.markdown}` : ""))
        .filter(Boolean)
        .join("");

    return tableMarkdown ? `${content}\n\n---\n## Extracted Tables${tableMarkdown}` : content;
};

export const extractDocumentText = internalAction
    .input({
        fileId: v.id("chatFiles"),
        mediaType: v.string(),
        storageId: v.string(),
        /** The person the flag is read for: the uploader, or whoever asked for the retry. Absent: the file is read with the parser. */
        userId: v.optional(v.string()),
    })
    .action(async ({ args, ctx }) => {
        if (!isServiceBound(ctx, "documentParser")) {
            console.warn("document-parser service binding (SERVICE_DOCUMENT_PARSER) not bound — skipping text extraction");

            return;
        }

        // Check if this file type is extractable
        if (!isExtractable(args.mediaType)) {
            await ctx.runMutation(internal.agent.files.markExtractionUnsupported, {
                fileId: args.fileId,
            });

            return;
        }

        // A job on the container-backed Worker, when the gate passes; it settles the row itself, later. Otherwise this action reads the file as always.
        // A failure of the gate or the submit never costs the file its reading: it is logged and the parser reads it. It reads it only if no job has the
        // row: a gate that failed saw nothing, and a row a job is reading or has read is left alone (`markExtractionProcessing`).
        const gate = await submitDocumentJob(ctx, { fileId: args.fileId, userId: args.userId }).catch((error: unknown): SubmitOutcome => {
            console.error(`Submitting file ${args.fileId} to the document jobs failed; reading it with the parser unless a job has the row:`, error);

            return { handled: false, unavailable: true };
        });

        if (gate.handled) {
            return;
        }

        // Mark as processing, for the job the gate saw on the row (none, or one that failed or is given up). Refused when another one started since (the
        // flag's lookup can take a while), when the row is going, or when a job completed it or (the gate saw nothing) is reading it: the parser reads
        // nothing, and never abandons a job it did not see. The job id the row has now (the parser's own marker, or none) is what every write of this
        // read is conditional on, and nothing else is: a job that takes the row meanwhile owns its result, and what this read finds is dropped.
        const marked = await ctx.runMutation(internal.agent.files.markExtractionProcessing, { expectedJobId: gate.seenJobId, fileId: args.fileId });

        if (!marked.ok) {
            return;
        }

        const ifJobId = marked.jobId;

        const fail = async (reason: ExtractionReason) => {
            console.error(`Text extraction failed for file ${args.fileId}: ${reason}`);

            await ctx.runMutation(internal.agent.files.markExtractionFailed, {
                error: EXTRACTION_MESSAGES[reason],
                fileId: args.fileId,
                ifJobId,
                reason,
            });
        };

        try {
            // Fetch file bytes from storage
            // Through the binding, not over HTTP: `getUrl` is an unsigned URL that
            // nothing serves, and user files are not public (`lib/storage-read.ts`).
            // Capped at the parser's own limit: a larger document is refused here,
            // before its body is read, rather than sent only to come back a 413.
            const { bytes: fileBytes } = await readStoredObject(ctx.storage, args.storageId as string, { maxBytes: MAX_EXTRACTION_DOCUMENT_BYTES });

            // Call the document-parser Worker via typed SDK, over its service binding
            const client = createDocumentParserClient({ fetch: serviceFetch(ctx, "documentParser") });
            const attempt = async () =>
                await extractDocument({
                    body: new Blob([fileBytes], { type: args.mediaType }),
                    client,
                    headers: { "content-type": args.mediaType },
                    signal: AbortSignal.timeout(FETCH_TIMEOUT_LONG_MS),
                });

            let answer = await attempt().catch((error: unknown) => error);

            // One more try after a pause when the parser was away (no answer, or a server error that names no cause): a cold start or a
            // restarted isolate. A timeout is not retried, the next one would take as long.
            if (isRetryable(answer)) {
                await new Promise((resolve) => {
                    setTimeout(resolve, EXTRACTION_RETRY_DELAY_MS);
                });
                answer = await attempt().catch((error: unknown) => error);
            }

            if (isTimeout(answer)) {
                await fail("timeout");

                return;
            }

            // No response: the request never completed (DNS, connect), and the retry did not help.
            if (transportErrorOf(answer) !== undefined) {
                await fail("unavailable");

                return;
            }

            const { data, error, response } = answer as Awaited<ReturnType<typeof attempt>>;

            if (error || !response?.ok || !data) {
                await fail(response ? classifyParserAnswer(response.status, error) : "unavailable");

                return;
            }

            const extractedText = documentTextOf(data).trim();

            if (!extractedText) {
                await fail("no_text");

                return;
            }

            await saveText(ctx, args.fileId, extractedText, ifJobId);
        } catch (error) {
            // Storage's size refusal is the only thrown error with a cause the person can act on; anything else is logged, not shown.
            console.error(`Text extraction failed for file ${args.fileId}:`, error);

            // Only a job reads a file this large: one that could not be started for a passing reason can be asked for again ("Try again").
            if (isTooLarge(error)) {
                await fail(gate.unavailable ? "unavailable" : "too_large");

                return;
            }

            await fail("failed");
        }
    });

/** Keep `text`: in the row when it fits, else whole in R2 with a preview in the row (`lib/extracted-text.ts`). */
const saveText = async (ctx: ActionContext, fileId: Id<"chatFiles">, text: string, ifJobId: null | string): Promise<void> => {
    const bytes = new TextEncoder().encode(text);
    const extractedChars = text.length;

    if (bytes.byteLength <= EXTRACTED_TEXT_PREVIEW_BYTES) {
        await ctx.runMutation(internal.agent.files.saveExtractedText, { extractedChars, extractedText: text, fileId, ifJobId });

        return;
    }

    const key = extractedTextKeyFor(fileId);

    await ctx.storage.store(key, bytes, { allowedContentTypes: ["text/plain"], contentType: "text/plain", maxSize: MAX_EXTRACTED_TEXT_BYTES });

    let saved: boolean;

    try {
        saved = await ctx.runMutation(internal.agent.files.saveExtractedText, {
            extractedChars,
            extractedText: extractedTextPreview(bytes),
            extractedTextKey: key,
            fileId,
            ifJobId,
        });
    } catch (error) {
        // Nothing may name the object now: take it back, then let the failure stand.
        await ctx.storage.delete(key).catch(() => undefined);

        throw error;
    }

    // The file went while this ran: nothing names the object, so it goes too.
    if (!saved) {
        await ctx.storage.delete(key);
    }
};

export default extractDocumentText;
