import type { LunoraClient, ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { shardOptionsFor, withUnlockProof } from "@neore/client-runtime";

type ExportPage = ReturnOf<typeof api.chat.functions.getThreadExportPage>;

export type ThreadExport = Pick<ExportPage, "messages" | "thread">;

/**
 * Every page of an export, in the order the server hands them out (newest message first). It answers only after the last page. A
 * page that fails (the chat was deleted or locked meanwhile) rejects the lot, so a short export never looks complete.
 */
export const collectThreadExport = async (readPage: (cursor: string | undefined) => Promise<ExportPage>): Promise<ThreadExport> => {
    const messages: ExportPage["messages"] = [];
    let page = await readPage(undefined);

    messages.push(...page.messages);

    while (!page.isDone) {
        const { continueCursor } = page;

        if (!continueCursor) {
            throw new Error("The export ended before its last page");
        }

        page = await readPage(continueCursor);
        messages.push(...page.messages);
    }

    return { messages, thread: page.thread };
};

/** A whole chat of the signed-in user, for its download or its statistics. An unlocked chat's proof goes along. */
export const loadThreadExport = async (client: LunoraClient, threadId: string): Promise<ThreadExport> =>
    await collectThreadExport(async (cursor) => {
        const args = { threadId: threadId as Id<"threads">, ...(cursor !== undefined && { cursor }) };

        return await client.query(api.chat.functions.getThreadExportPage, withUnlockProof(args), shardOptionsFor(args));
    });
