/**
 * Knowledge Base Ingestion Pipeline
 *
 * Orchestrates: file read → text extraction → chunking → embedding → storage.
 * Follows the memory/extract.ts pattern for embeddings.
 */
import { browserAction, createBrowserRendererClient } from "@neore/service-sdk/browser-renderer";
import { generateText, Output } from "ai";
import { LunoraError, v } from "lunorash/server";
import z from "zod/v4";

import { internal } from "../_generated/internal";
import type { Doc } from "../_generated/dataModel";
import { type ActionCtx, internalAction } from "../_generated/server";
import { validateVectorDimension, type VectorDimension } from "../agent/vector/tables";
import { reportUnguardedBrowser } from "../chat/tools/browser-node";
import { fetchWithTimeout, isSafeUrl } from "../chat/tools/utilities";
import {
    MARKDOWN_EXTRACTION_MAX_BYTES,
    MAX_EXTRACTION_DOCUMENT_BYTES,
    MAX_EXTRACTION_DOCUMENT_MEGABYTES,
    MAX_EXTRACTION_DOCUMENT_PAGES,
} from "../lib/document-limits";
import { FETCH_TIMEOUT_LONG_MS } from "../lib/fetch-timeout";
import { organizationAllowsEmbeddingsOrThrow } from "../chat/lib/embedding-policy";
import { loadModelFilterRules } from "../chat/lib/model-filter-rules";
import type { PolicySpace } from "../chat/lib/policy-space";
import { knowledgeFileSpace } from "./file-space";
import { gatewayFetch, isServiceBound, serviceFetch, type ServicesContext } from "../lib/services";
import { sha256Hex } from "../lib/crypto";
import { readStoredObject } from "../lib/storage-read";
import {
    type ChunkOptions,
    CHUNK_TARGET_TOKENS,
    chunkText,
    EMBEDDING_INPUT_BUDGET,
    embeddingInput,
    estimateTokens,
    markPage,
    stripPageSentinel,
    type TextChunk,
    withoutPageLines,
} from "./chunking";
import { documentToText, fetchUrlDocument, hasMarkdownStructure, isPagedMimeType, type ParseDocument } from "./sources";

("use node");

export const EMBEDDING_MODEL_NAME = "bge-m3";

/**
 * Bump when what the parser asks for or how the text is chunked changes. A file whose digest then differs is ingested
 * afresh the next time it is ingested; nothing re-ingests the files already indexed.
 */
export const INGEST_PARSER_VERSION = 2;
const EMBEDDING_DIMENSION = 1024;

/** Chunks a document may yield; more fails the file instead of filling the index with one document. */
export const MAX_CHUNKS_PER_DOCUMENT = 5000;
/** Chunks written per mutation. */
const SAVE_BATCH_SIZE = 100;

/** What an ingest read: the source, how it is parsed, and how it is cut. The same digest with its chunks in place means nothing to redo. */
export const ingestDigest = async (source: ArrayBuffer | string, chunking: ChunkOptions): Promise<string> =>
    await sha256Hex(
        `${String(INGEST_PARSER_VERSION)}\u{0}${JSON.stringify([chunking.headings ?? false, chunking.pages ?? false, CHUNK_TARGET_TOKENS, EMBEDDING_MODEL_NAME, EMBEDDING_DIMENSION])}\u{0}${await sha256Hex(
            typeof source === "string" ? source : new Uint8Array(source),
        )}`,
    );
/**
 * A knowledge file is a document sent to extraction, so it shares the parser's
 * cap (`lib/document-limits.ts` — which carries the TODO for larger files).
 */
const MAX_FILE_SIZE = MAX_EXTRACTION_DOCUMENT_BYTES;

/**
 * Runs the chunk save and deletes `embeddingIds` when the chunks were not kept:
 * refused (`false`, the file was removed meanwhile) or thrown (rethrown, for the
 * caller to mark the file failed). A failing cleanup is logged, never allowed to
 * replace the save's own error.
 */
export const keepVectorsOnlyIfSaved = async (
    ctx: Pick<ActionCtx, "runAction">,
    embeddingIds: ReadonlyArray<string>,
    save: () => Promise<boolean>,
): Promise<boolean> => {
    const dropVectors = async (): Promise<void> => {
        if (embeddingIds.length === 0) {
            return;
        }

        try {
            await ctx.runAction(internal.knowledge.delete_embeddings.deleteEmbeddingsBatch, { embeddingIds: [...embeddingIds] });
        } catch (cleanupError) {
            console.error("[knowledge/ingest] Failed to delete orphaned embeddings:", cleanupError);
        }
    };
    let saved: boolean;

    try {
        saved = await save();
    } catch (error) {
        await dropVectors();

        throw error;
    }

    if (!saved) {
        await dropVectors();
    }

    return saved;
};

// ============================================================================
// Services
// ============================================================================

/** What one parser answer, or one slice a document job wrote, says about a document's text. */
export interface ParsedDocument {
    content?: null | string;
    pages?: null | ReadonlyArray<{ content: string; pageNumber: number }>;
    tables: ReadonlyArray<{ markdown: string; pageNumber: number }>;
}

/**
 * The text ingestion reads of a parsed document: its content or its pages under their page lines, with the tables it lacks appended.
 * `tablesBefore` numbers those tables after the ones of the slices before this one.
 */
export const documentTextFrom = (data: ParsedDocument, mimeType: string, tablesBefore = 0): string => {
    // A paged document comes back page by page: joined here, each page under its page line.
    // Plain text is stripped too: a PDF whose Markdown render failed reaches here with its page-less text.
    let text = data.pages ? data.pages.map((page) => markPage(page.pageNumber, page.content)).join("\n\n") : stripPageSentinel(data.content || "");

    // Markdown already carries the tables in place. Append only the ones it
    // lacks, so a table is never indexed twice. On a paged document the table is looked for on its own
    // page: the same Markdown quoted on another page does not stand in for it.
    // Each keeps the number it has in the document, so "Table 2" is still the second table when the first is in place.
    const missingTables = data.tables
        .map((table, index) => {
            return { number: tablesBefore + index + 1, table };
        })
        .filter(({ table }) => {
            const haystack = data.pages?.find((page) => page.pageNumber === table.pageNumber)?.content ?? text;

            return table.markdown && !haystack.includes(table.markdown.trim());
        });

    if (missingTables.length > 0) {
        const isPaged = isPagedMimeType(mimeType);
        const tableMarkdown = missingTables
            .map(({ number, table }) => {
                const section = `### Table ${String(number)}\n\n${stripPageSentinel(table.markdown)}`;

                // A table appended after the last page would inherit that page: mark each with its own.
                return `\n\n${isPaged ? markPage(table.pageNumber, section) : section}`;
            })
            .join("");

        text += `\n\n---\n## Extracted Tables${tableMarkdown}`;
    }

    return text;
};

/** The document-parser Worker as a {@link ParseDocument}, or `undefined` when its binding is absent. */
export const documentParser = (ctx: ServicesContext): ParseDocument | undefined => {
    if (!isServiceBound(ctx, "documentParser")) {
        return undefined;
    }

    return async (bytes, mimeType) => {
        const { createDocumentParserClient, extractDocument } = await import("@neore/service-sdk/document-parser");
        const parserClient = createDocumentParserClient({ fetch: serviceFetch(ctx, "documentParser") });
        // Markdown keeps the headings the chunker's section paths come from, and
        // splits PDF and PPTX content into pages. Only knowledge asks for it.
        const extract = async (asMarkdown: boolean) =>
            await extractDocument({
                body: new Blob([bytes], { type: mimeType }),
                client: parserClient,
                headers: { "content-type": mimeType },
                ...(asMarkdown && { query: { format: "markdown" as const } }),
                signal: AbortSignal.timeout(FETCH_TIMEOUT_LONG_MS),
            });
        const wantsMarkdown = bytes.byteLength <= MARKDOWN_EXTRACTION_MAX_BYTES;
        // The Worker running out of memory or time on a Markdown render is a 5xx, or a rejected call, not a verdict on the file.
        // A failed Markdown render falls back to plain text; a rejected plain attempt propagates.
        const rendered = wantsMarkdown ? await extract(true).catch(() => undefined) : undefined;
        const result = rendered && (rendered.response?.status ?? 500) < 500 ? rendered : await extract(false);

        const { data, error, response } = result;

        if (response?.status === 413) {
            throw new LunoraError(
                "PAYLOAD_TOO_LARGE",
                `Documents can be at most ${String(MAX_EXTRACTION_DOCUMENT_MEGABYTES)} MB to have their text extracted.`,
            );
        }

        // Refused before parsing, and the same on a plain retry: say why instead of a parser status.
        if (response?.status === 422 && error?.reason === "too_many_pages") {
            throw new LunoraError("UNPROCESSABLE", `This document has more than ${String(MAX_EXTRACTION_DOCUMENT_PAGES)} pages. Split it into smaller files.`);
        }

        // A document that reads but holds no text: the same verdict as an empty extraction below.
        if (response?.status === 422 && error?.reason === "no_text") {
            throw new LunoraError("UNPROCESSABLE", "No text content could be extracted from the file");
        }

        if (error || !response?.ok || !data) {
            throw new LunoraError("INTERNAL", `Parser returned ${response?.status ?? "no response"}: ${JSON.stringify(error)}`);
        }

        return documentTextFrom(data, mimeType);
    };
};

/**
 * The Browser Rendering worker: navigate, then extract the rendered text in
 * the same session. `undefined` when its binding is absent — the URL path then
 * fetches the HTML itself.
 */
export const pageRenderer = (ctx: ActionCtx): ((url: string) => Promise<{ content: string; title?: string }>) | undefined => {
    if (!isServiceBound(ctx, "browserRenderer")) {
        return undefined;
    }

    return async (url) => {
        const client = createBrowserRendererClient({ fetch: serviceFetch(ctx, "browserRenderer") });
        const navigated = await browserAction({ body: { action: "navigate", url }, client, signal: AbortSignal.timeout(FETCH_TIMEOUT_LONG_MS) });

        reportUnguardedBrowser(ctx, navigated.response);

        if (navigated.error || !navigated.response?.ok || !navigated.data?.success) {
            throw new LunoraError("INTERNAL", `Browser renderer could not open the page (${String(navigated.response?.status ?? "no response")})`);
        }

        const extracted = await browserAction({
            body: { action: "extract", sessionId: navigated.data.sessionId },
            client,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_LONG_MS),
        });

        reportUnguardedBrowser(ctx, extracted.response);

        if (extracted.error || !extracted.response?.ok || !extracted.data?.success) {
            throw new LunoraError("INTERNAL", `Browser renderer could not read the page (${String(extracted.response?.status ?? "no response")})`);
        }

        return { content: extracted.data.content ?? "", title: extracted.data.title ?? navigated.data.title };
    };
};

/** What the chunker may read in this source's text: headings where it is Markdown, page markers where the parser wrote them. */
export const chunkingFor = (name: string, mimeType: string): ChunkOptions => {
    return { headings: hasMarkdownStructure(name, mimeType), pages: isPagedMimeType(mimeType) };
};

/**
 * The file's text, from wherever it came: a web page (`sourceUrl`), an object
 * stored for a pasted, folder or archive document (`storageKey`), or an upload
 * in the vault (`vaultFileId`). Read through `ctx.storage`, never over HTTP —
 * see `lib/storage-read.ts`. A URL also reports the page title.
 */
const loadSourceText = async (
    ctx: ActionCtx,
    file: Doc<"knowledgeFiles">,
    unchanged: (digest: string) => Promise<boolean>,
): Promise<{ chunking: ChunkOptions; digest: string; text: string; title?: string } | { digest: string; unchanged: true }> => {
    const parse = documentParser(ctx);

    if (file.sourceUrl) {
        const fetched = await fetchUrlDocument(file.sourceUrl, {
            fetch: async (url, init) => await fetchWithTimeout(url, init),
            isSafeUrl,
            parse,
            render: pageRenderer(ctx),
        });
        const chunking = chunkingFor(new URL(fetched.url).pathname, fetched.mimeType);
        const digest = await ingestDigest(fetched.text, chunking);

        return (await unchanged(digest)) ? { digest, unchanged: true } : { chunking, digest, text: fetched.text, title: fetched.title };
    }

    let key = file.storageKey;

    if (!key && file.vaultFileId) {
        const vaultFile = await ctx.runQuery(internal.knowledge.functions.getVaultFile, { vaultFileId: file.vaultFileId });

        key = vaultFile?.key;
    }

    if (!key) {
        throw new LunoraError("NOT_FOUND", "The file's stored content was not found");
    }

    const { bytes } = await readStoredObject(ctx.storage, key, { maxBytes: MAX_FILE_SIZE });
    const chunking = chunkingFor(file.name, file.mimeType);
    // Hashed before parsing: the same bytes need no parse, no chunking and no embedding call.
    const digest = await ingestDigest(bytes, chunking);

    return (await unchanged(digest)) ? { digest, unchanged: true } : { chunking, digest, text: await documentToText(bytes, file.mimeType, parse) };
};

// ============================================================================
// Embedding and summary
// ============================================================================

/**
 * The vectors of `chunks`, via the LLM Gateway. Rules that refuse the embedding model leave the file to keyword search: every vector is
 * `null` and its chunks are saved without one rather than the file failing. A file in a collection shared with an organization is held to
 * its model lists (`space`); an unreadable policy throws, and fails the file.
 */
export const embedChunks = async (
    ctx: ActionCtx,
    { chunks, space, userId }: { chunks: ReadonlyArray<TextChunk>; space: PolicySpace; userId: string },
): Promise<(number[] | null)[]> => {
    const { createGatewayEmbeddingModel, embeddingModelAllowed } = await import("../chat/lib/gateway-embedding-model");
    const modelFilterRules = await loadModelFilterRules(ctx, userId, space);

    if (!embeddingModelAllowed(modelFilterRules) || !(await organizationAllowsEmbeddingsOrThrow(ctx, space, userId))) {
        return chunks.map(() => null);
    }

    const { embedMany } = await import("../agent/client/search");
    const { embeddings } = await embedMany(ctx, {
        embeddingModel: createGatewayEmbeddingModel(gatewayFetch(ctx), { modelFilterRules, userId }),
        threadId: undefined,
        userId,
        values: chunks.map((c) => embeddingInput(c, EMBEDDING_INPUT_BUDGET)),
    });

    return embeddings;
};

/** A two or three sentence summary of a document, or `undefined`: generating one is optional, and never fails the file. */
export const summarizeDocument = async (
    ctx: ActionCtx,
    { name, space, text, userId }: { name: string; space: PolicySpace; text: string; userId: string },
): Promise<string | undefined> => {
    let summary: string | undefined;

    try {
        const { getUtilityModel } = await import("../lib/utility-model");
        const { withUserSensitiveTerms } = await import("../chat/lib/sensitive-terms-read");
        // Attributed to the owner, so the gateway meters it on their account.
        const model = await withUserSensitiveTerms(
            ctx,
            userId,
            await getUtilityModel(gatewayFetch(ctx), { rules: await loadModelFilterRules(ctx, userId, space), userId }),
        );

        const summaryResult = await generateText({
            model,
            output: Output.object({
                schema: z.object({ summary: z.string() }),
            }),
            prompt: `Summarize the following document in 2-3 sentences. Focus on the key topics and content type.

Document title: ${name}
Content (first 3000 chars): ${withoutPageLines(text).slice(0, 3000)}`,
        });

        summary = summaryResult.output?.summary;

        ctx.log.event("knowledge.ingest_summary", {
            inputTokens: summaryResult.usage.inputTokens,
            outputTokens: summaryResult.usage.outputTokens,
            summarized: summary !== undefined,
        });
    } catch {
        // Summary generation is optional
    }

    return summary;
};

// ============================================================================
// Main Ingestion Action
// ============================================================================

export const ingestFile = internalAction
    .input({
        knowledgeFileId: v.id("knowledgeFiles"),
        userId: v.string(),
    })
    .action(async ({ args, ctx }) => {
        try {
            // 1. Claim the file: refused when it was removed (or marked for removal) before its ingest got to run,
            // and when another run is working on it, so a redelivery cannot write a second set of chunks.
            const started = await ctx.runMutation(internal.knowledge.functions.claimFileIngest, { fileId: args.knowledgeFileId });

            if (!started) {
                return;
            }

            // 2. Get the file metadata
            const file = await ctx.runQuery(internal.knowledge.functions.getFile, {
                fileId: args.knowledgeFileId,
            });

            if (!file) {
                throw new LunoraError("NOT_FOUND", "Knowledge file not found");
            }

            if (file.size > MAX_FILE_SIZE) {
                throw new LunoraError("PAYLOAD_TOO_LARGE", `File too large: ${file.size} bytes (max ${MAX_FILE_SIZE})`);
            }

            // 3. The text, from an upload, a stored document or a URL.
            const loaded = await loadSourceText(ctx, file, async (digest) => {
                if (file.ingestDigest !== digest) {
                    return false;
                }

                const expected = file.chunkCount ?? 0;

                return (
                    expected > 0 &&
                    (await ctx.runQuery(internal.knowledge.functions.countFileChunks, { fileId: args.knowledgeFileId, limit: expected + 1 })) === expected
                );
            });

            if ("unchanged" in loaded) {
                // An earlier failed attempt left its message on the row: the file is indexed, so it goes.
                await ctx.runMutation(internal.knowledge.functions.updateFileStatus, { error: "", fileId: args.knowledgeFileId, status: "indexed" });

                return;
            }

            const { chunking, digest, text: extractedText, title } = loaded;

            if (!extractedText.trim()) {
                throw new LunoraError("UNPROCESSABLE", "No text content could be extracted from the file");
            }

            // 4. Chunk the extracted text
            const chunks = chunkText(extractedText, chunking);

            if (chunks.length === 0) {
                throw new LunoraError("UNPROCESSABLE", "No text content could be extracted from the file");
            }

            if (chunks.length > MAX_CHUNKS_PER_DOCUMENT) {
                throw new LunoraError(
                    "UNPROCESSABLE",
                    `This document yields more than ${String(MAX_CHUNKS_PER_DOCUMENT)} passages. Split it into smaller files.`,
                );
            }

            // 5. Generate embeddings for all chunks
            const space = await knowledgeFileSpace(ctx, file);
            const embeddings = await embedChunks(ctx, { chunks, space, userId: args.userId });

            // 6. Store chunks and embeddings
            const dimension = embeddings[0]?.length ?? 1024;

            validateVectorDimension(dimension);

            // Insert embeddings in batch
            const validEmbeddings = embeddings.filter(
                (embedding): embedding is number[] => embedding !== null && embedding !== undefined && embedding.length > 0,
            );
            const embeddingIds =
                validEmbeddings.length > 0
                    ? await ctx.runMutation(internal.agent.vector.insertBatch, {
                          vectorDimension: dimension as VectorDimension,
                          // Explicit `undefined`s — a `v.optional()` nested inside
                          // `v.array(v.object({…}))` renders as a REQUIRED key in the
                          // generated reference.
                          vectors: validEmbeddings.map((vector) => {
                              return {
                                  messageId: undefined,
                                  model: EMBEDDING_MODEL_NAME,
                                  table: "knowledgeChunks",
                                  threadId: undefined,
                                  userId: args.userId,
                                  vector,
                              };
                          }),
                      })
                    : [];

            // Insert chunks with their embedding IDs. Refused when the file was
            // removed while it was embedded: nothing else would ever delete
            // the vectors just written, so they go now.
            // A save that throws leaves the vectors just as orphaned: no chunk row
            // points at them, and file removal follows chunk rows.
            const saved = await keepVectorsOnlyIfSaved(ctx, embeddingIds as string[], async () => {
                // A re-ingest replaces what the file held: its old chunks and vectors go before the new ones are written.
                let cleared: { done: boolean } | undefined;

                do {
                    cleared = await ctx.runMutation(internal.knowledge.functions.clearFileChunks, { fileId: args.knowledgeFileId });
                } while (cleared?.done === false);

                for (let start = 0; start < chunks.length; start += SAVE_BATCH_SIZE) {
                    const kept = await ctx.runMutation(internal.knowledge.functions.saveChunks, {
                        chunks: chunks.slice(start, start + SAVE_BATCH_SIZE).map((chunk, offset) => {
                            return {
                                chunkIndex: chunk.index,
                                content: chunk.content,
                                embeddingId: (embeddingIds[start + offset] as string) ?? undefined,
                                pageNumber: chunk.pageNumber,
                                pageTo: chunk.pageTo,
                                sectionHeading: chunk.sectionHeading,
                                tokenCount: estimateTokens(chunk.content),
                            };
                        }),
                        fileId: args.knowledgeFileId,
                        userId: args.userId,
                    });

                    if (!kept) {
                        return false;
                    }
                }

                return true;
            });

            if (!saved) {
                return;
            }

            // 7. Generate auto-summary
            const summary = await summarizeDocument(ctx, { name: file.name, space, text: extractedText, userId: args.userId });

            // 8. Mark as indexed
            await ctx.runMutation(internal.knowledge.functions.updateFileStatus, {
                chunkCount: chunks.length,
                error: "",
                fileId: args.knowledgeFileId,
                ingestDigest: digest,
                // A page is named by its title and sized by its text once fetched.
                ...(file.sourceUrl && { name: title?.slice(0, 200) || file.name, size: extractedText.length }),
                status: "indexed",
                summary,
            });
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);

            console.error(`[knowledge/ingest] Failed to ingest file ${args.knowledgeFileId}:`, errorMessage);

            await ctx.runMutation(internal.knowledge.functions.updateFileStatus, {
                error: errorMessage,
                fileId: args.knowledgeFileId,
                status: "failed",
            });
        }
    });

export default ingestFile;
