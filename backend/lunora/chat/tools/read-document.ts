/**
 * `readDocument`: reads a range of the extracted text of a document attached to the chat. A turn's prompt carries only a bounded part of a
 * long document (`chat/lib/document-budget.ts`) and says where it was cut, naming the file id; this reads the rest. Built per run over
 * the run's thread and user, and offered only when the thread holds a document with text. The file must be on THIS thread and the caller
 * must be allowed to read it (`agent/files.ts#getThreadDocument`: the same checks as the chat's file readers, locked chats included);
 * anything else is answered alike as not found, so an id from elsewhere is never confirmed.
 */
import z from "zod/v4";

import type { Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { ToolCtx as ToolContext } from "../../agent/client";
import { createTool } from "../../agent/client";
import { decodeCursor, encodeCursor, READ_DOCUMENT_MAX_CHARS, READ_DOCUMENT_RUN_CAP_CHARS, readDocumentRange } from "../../lib/extracted-text";
import { toolsLogger } from "../../lib/logger";
import toonEncodeOutput from "./toon-encode";

export type ReadDocumentOutput = { found: false; reason: string } | { fileId: string; from: number; more: boolean; text: string; to: number; total: number };

export interface ReadDocumentRun {
    threadId: string;
    userId: string;
}

/** The error a Lunora argument validator answers an id that is no id of a file with. */
const isValidationError = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "VALIDATION_ERROR";

/** The tool over one run's thread. The characters it returns are counted per tool, that is per run, against {@link READ_DOCUMENT_RUN_CAP_CHARS}. */
export const readDocumentTool = (ctx: ToolContext, run: ReadDocumentRun) => {
    let spent = 0;

    return createTool<{ cursor?: string; fileId: string; from: number; to: number }, ReadDocumentOutput, ToolContext>({
        ctx,
        description: `Read part of the text of a document attached to this chat, by its file id and a character range. Use it when a document's text in the conversation was cut ("Only the first N of M characters ... are shown") or when you need a part you were not given. from and to are character offsets in the document's whole text (from inclusive, to exclusive); one call returns at most ${String(READ_DOCUMENT_MAX_CHARS)} characters, and "more" says whether text follows. To read on, call again from the "to" you were given and pass the "cursor" the answer carried: that reads on from where it stopped instead of from the start. A run may read a limited amount of document text in all.`,
        execute: async (context, { cursor, fileId, from, to }) => {
            const notFound = { found: false as const, reason: "No attached document with text has that file id in this chat." };
            let document;

            try {
                document = await context.runQuery(internal.agent.files.getThreadDocument, {
                    fileId: fileId as Id<"chatFiles">,
                    threadId: run.threadId as Id<"threads">,
                    userId: run.userId,
                });
            } catch (error) {
                // Only an id that is no id of a file fails its validator and is answered as any other file that is not here;
                // a failed query is an error the run sees.
                if (!isValidationError(error)) {
                    throw error;
                }

                toolsLogger.info("[readDocument] lookup refused", { reason: error instanceof Error ? error.name : "unknown" });

                return notFound;
            }

            if (!document) {
                return notFound;
            }

            const left = READ_DOCUMENT_RUN_CAP_CHARS - spent;

            if (left <= 0) {
                return { found: false, reason: "This run has read all the document text it may. Answer from what you have." };
            }

            const range = await readDocumentRange(context, document, from, Math.min(to, from + left), decodeCursor(fileId, cursor));

            // Never an answer that moves nowhere with text left: the model would ask again for the same range.
            if (range.text.length === 0 && range.from < range.total) {
                return { found: false, reason: "That part of the document could not be read now. Try again later, or answer from what you have." };
            }

            spent += range.text.length;
            toolsLogger.info("[readDocument]", { chars: range.text.length, fileId });

            return {
                ...(range.cursor && { cursor: encodeCursor(fileId, range.cursor) }),
                fileId,
                from: range.from,
                more: range.more,
                text: range.text,
                to: range.to,
                total: range.total,
            };
        },
        inputSchema: z
            .object({
                cursor: z.string().max(300).optional().meta({ description: 'The cursor of the previous answer, when reading on from its "to"' }),
                fileId: z.string().min(1).max(200).meta({ description: "The file id named where the document's text was cut" }),
                from: z.int().min(0).meta({ description: "First character offset to read (inclusive)" }),
                to: z
                    .int()
                    .min(1)
                    .meta({ description: `Character offset to read up to (exclusive); at most ${String(READ_DOCUMENT_MAX_CHARS)} after from` }),
            })
            .strict(),
        title: "Read document",
        toModelOutput: (_context, { output }) => toonEncodeOutput(output),
    });
};
