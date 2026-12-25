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
import { READ_DOCUMENT_MAX_CHARS, readDocumentRange } from "../../lib/extracted-text";
import { toolsLogger } from "../../lib/logger";
import toonEncodeOutput from "./toon-encode";

export type ReadDocumentOutput = { found: false; reason: string } | { fileId: string; from: number; more: boolean; text: string; to: number; total: number };

export interface ReadDocumentRun {
    threadId: string;
    userId: string;
}

/** The tool over one run's thread. */
export const readDocumentTool = (ctx: ToolContext, run: ReadDocumentRun) =>
    createTool<{ fileId: string; from: number; to: number }, ReadDocumentOutput, ToolContext>({
        ctx,
        description: `Read part of the text of a document attached to this chat, by its file id and a character range. Use it when a document's text in the conversation was cut ("Only the first N of M characters ... are shown") or when you need a part you were not given. from and to are character offsets in the document's whole text (from inclusive, to exclusive); one call returns at most ${String(READ_DOCUMENT_MAX_CHARS)} characters, and "more" says whether text follows. To read on, call again from the "to" you were given.`,
        execute: async (context, { fileId, from, to }) => {
            const notFound = { found: false as const, reason: "No attached document with text has that file id in this chat." };
            let document;

            try {
                document = await context.runQuery(internal.agent.files.getThreadDocument, {
                    fileId: fileId as Id<"chatFiles">,
                    threadId: run.threadId as Id<"threads">,
                    userId: run.userId,
                });
            } catch (error) {
                // An id that is no id of a file fails its validator; answered as any other file that is not here.
                toolsLogger.info("[readDocument] lookup refused", { reason: error instanceof Error ? error.name : "unknown" });

                return notFound;
            }

            if (!document) {
                return notFound;
            }

            const range = await readDocumentRange(context, document, from, to);

            toolsLogger.info("[readDocument]", { chars: range.text.length, fileId });

            return { fileId, from: range.from, more: range.more, text: range.text, to: range.to, total: range.total };
        },
        inputSchema: z
            .object({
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
