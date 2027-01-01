import { isContinuePrompt } from "@neore/ai/utils";

import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { leafRowOf } from "../../agent/agent-switch";
import { type ByteMeter, getThreadRow, pathPageBefore, walkPath } from "../../agent/branch-rows";
import { isContextResetRow } from "../../agent/context-reset-shape";
import { getMaxMessage } from "../../agent/messages";
import { extractText } from "../../agent/shared";
import { promptOriginOf } from "../../chat/lib/attached-text";
import { isNeverSent, isUnreceivedPrompt } from "./unreceived-prompt";

type Row = Doc<"messages">;
type Message = Parameters<typeof extractText>[0] & Parameters<typeof promptOriginOf>[0];

const PAGE_ROWS = 20;
const MAX_PAGES = 10;
/** Of each of the walks below. Rows weigh up to 2 MB, and the same mutation reads more than these. */
const MAX_BYTES = 4 * 1024 * 1024;

/** Whether the last thing the agent worked on, by this row, is what nobody typed. Undefined for a row that does not say. */
const judge = (row: Row): boolean | undefined => {
    if (isContextResetRow(row)) {
        return false;
    }

    const message = row.message as (Message & { role?: string }) | undefined;

    // What is known never to have reached an agent is no work of its. "Unreceived" is less sure, so it lets only a prompt of the person's be passed over.
    if (message?.role !== "user" || isNeverSent(row)) {
        return undefined;
    }

    if (promptOriginOf(message) !== undefined) {
        return true;
    }

    return isContinuePrompt(extractText(message) ?? "") || isUnreceivedPrompt(row) ? undefined : false;
};

/**
 * Whether "Continue" in this chat goes on with work nobody typed (an API key's, a run's), or with the person's own going on with it: the computer then holds the agent to
 * the mode in which it asks (`holdToAsking`, `docs/agents/acp-key-chats.md`). Read off the saved prompts, so it outlives a restart, another session and another agent.
 *
 * Three orders count, and any is enough: the chat's path, which an agent that takes the chat over is handed; the order in which the prompts were sent, which is what an
 * agent that stayed remembers when the person went back to an earlier prompt; and the path the prompt joins, which is the chat they see, when it is sent in the place of
 * another (`parentMessageId`). Where one does not say, the session's mark does.
 */
export const goesOnWithUntypedWork = async (
    ctx: QueryCtx,
    { parentMessageId, session, threadId }: { parentMessageId?: string; session: Pick<Doc<"acpSessions">, "originPrompted">; threadId: Id<"threads"> },
): Promise<boolean> => {
    const judgeFrom = async (start: Row | null, read: typeof walkPath): Promise<boolean> => {
        const meter: ByteMeter = { limit: MAX_BYTES, used: 0 };
        let from = start;

        for (let page = 0; from && page < MAX_PAGES && meter.used < meter.limit; page += 1) {
            const { next, rows } = await read(ctx, threadId, from, { limit: PAGE_ROWS, meter });
            const found = rows.map((row) => judge(row)).find((answer) => answer !== undefined);

            if (found !== undefined) {
                return found;
            }

            from = next;
        }

        return session.originPrompted === true;
    };
    const thread = await ctx.db.get("threads", threadId);

    return (
        (await judgeFrom(thread && (await leafRowOf(ctx, thread)), walkPath)) ||
        (await judgeFrom(await getMaxMessage(ctx, threadId), pathPageBefore)) ||
        (parentMessageId !== undefined && (await judgeFrom(await getThreadRow(ctx, threadId, parentMessageId), walkPath)))
    );
};
