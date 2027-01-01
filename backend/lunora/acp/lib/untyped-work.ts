import { isContinuePrompt } from "@neore/ai/utils";

import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { leafRowOf } from "../../agent/agent-switch";
import { agentSwitchOf } from "../../agent/agent-switch-logic";
import { type ByteMeter, getThreadRow, pathPageBefore, walkPath } from "../../agent/branch-rows";
import { isContextResetRow } from "../../agent/context-reset-shape";
import { getMaxMessage } from "../../agent/messages";
import { extractText } from "../../agent/shared";
import { promptOriginOf } from "../../chat/lib/attached-text";
import { isUnclaimedByComputer, notTypedMarksOfMessage } from "../../lib/not-typed-text";
import { isNeverSent, isUnreceivedPrompt } from "./unreceived-prompt";

type Row = Doc<"messages">;
type Session = Doc<"acpSessions">;
type Message = Parameters<typeof extractText>[0] & Parameters<typeof promptOriginOf>[0];

/** A chat's sessions read to tell which prompts an agent's own session holds. */
const MAX_SESSIONS = 50;
/** Commands of the agents' own that begin no work: they make room or tell something, and the work before them goes on. */
const NO_WORK = /^\s*\/(?:compact|context|cost|status|usage)(?:\s|$)/iu;
const PAGE_ROWS = 20;
const MAX_PAGES = 10;
/** Of each of the walks below. Rows weigh up to 2 MB, and the same mutation reads more than these. */
const MAX_BYTES = 4 * 1024 * 1024;

/** Whether the last thing the agent worked on, by this row, is what nobody typed. Undefined for a row that does not say. */
const judge = (row: Row): boolean | undefined => {
    const message = row.message as (Message & { role?: string }) | undefined;

    // What is known never to have reached an agent is no work of its. "Unreceived" is less sure, so it lets only a prompt of the person's be passed over.
    if (message?.role !== "user" || isNeverSent(row)) {
        return undefined;
    }

    if (promptOriginOf(message) !== undefined) {
        return true;
    }

    const text = extractText(message) ?? "";

    // Nobody typed a file-event hook's prompt either. It is no stranger's, so it holds nothing, and it ends no hold.
    const isHook = isUnclaimedByComputer(notTypedMarksOfMessage(message));

    return isContinuePrompt(text) || NO_WORK.test(text) || isHook || isUnreceivedPrompt(row) ? undefined : false;
};

/**
 * What the agent's own session holds of the chat's prompts: those sent to it, in any of the chat's sessions that loaded it. An agent the chat comes back to loads the one
 * it had, and never saw what another did meanwhile as its own work. `isWhole`: nothing was in it before this chat, as there is in a fork of another chat's that was not
 * given up for a handoff.
 */
const memoryOf = async (ctx: QueryCtx, session: Session): Promise<{ holds: (row: Row) => boolean; isWhole: boolean; since: number }> => {
    const { page: sessions } = await ctx.db.acpSessions.findMany({
        limit: MAX_SESSIONS,
        orderBy: [{ _creationTime: "desc" }],
        where: { threadId: session.threadId },
    });
    const own = sessions.filter(
        ({ _id, nativeSessionId }) => _id === session._id || (nativeSessionId !== undefined && nativeSessionId === session.nativeSessionId),
    );
    const ownIds = new Set(own.map(({ _id }) => _id));
    const first = own.at(-1);

    return {
        holds: (row) => {
            const sentTo = sessions.find(({ _creationTime }) => _creationTime <= row._creationTime);

            return sentTo !== undefined && ownIds.has(sentTo._id);
        },
        isWhole: first?._id !== sessions.at(-1)?._id || first?.restored !== true || first.forkFallbackAt !== undefined,
        since: first?._creationTime ?? session._creationTime,
    };
};

/** Whether the row is the divider of a switch that handed the agent part of the conversation: all of it, or what it missed while it was away. */
const isHandoff = (row: Row): boolean => {
    const part = agentSwitchOf(row);

    return (part?.mode === "native" ? part.catchUp : part?.handoff) !== undefined;
};

/**
 * Whether "Continue" in this chat goes on with work nobody typed (an API key's, a run's), or with the person's own going on with it: the computer then holds the agent to
 * the mode in which it asks (`holdToAsking`, `docs/agents/acp-key-chats.md`). Read off the saved prompts, so it outlives a restart, another session and another agent.
 *
 * Three orders count, and any is enough: the chat's path, which an agent that takes the chat over is handed; what the agent's own session holds, in the order it was sent,
 * which is what it remembers when the person went back to an earlier prompt or to it from another agent, with what it was handed on the way; and the path the prompt joins, which is the chat they see, when it
 * is sent in the place of another (`parentMessageId`). Where one cannot say, the session's mark does.
 */
export const goesOnWithUntypedWork = async (
    ctx: QueryCtx,
    { parentMessageId, session, threadId }: { parentMessageId?: string; session: Session; threadId: Id<"threads"> },
): Promise<boolean> => {
    const isMarked = session.originPrompted === true;
    const judgeFrom = async (
        start: Row | null,
        read: typeof walkPath,
        {
            answerOf = (row) => (isContextResetRow(row) ? false : judge(row)),
            atTop = isMarked,
        }: {
            answerOf?: (row: Row) => Promise<boolean | undefined> | boolean | undefined;
            atTop?: boolean;
        } = {},
    ): Promise<boolean> => {
        const meter: ByteMeter = { limit: MAX_BYTES, used: 0 };
        let from = start;

        for (let page = 0; from && page < MAX_PAGES && meter.used < meter.limit; page += 1) {
            const { next, rows } = await read(ctx, threadId, from, { limit: PAGE_ROWS, meter });

            for (const row of rows) {
                const answer = await answerOf(row);

                if (answer !== undefined) {
                    return answer;
                }
            }

            from = next;
        }

        return from === null ? atTop : isMarked;
    };
    const thread = await ctx.db.get("threads", threadId);

    if (await judgeFrom(thread && (await leafRowOf(ctx, thread)), walkPath)) {
        return true;
    }

    if (parentMessageId !== undefined && (await judgeFrom(await getThreadRow(ctx, threadId, parentMessageId), walkPath))) {
        return true;
    }

    const { holds, isWhole, since } = await memoryOf(ctx, session);
    const isBefore = isMarked && !isWhole;

    // A `/clear` says nothing here: it can stand on another branch than the one on which the agent's session was loaded again, and the one it opened holds nothing older.
    return await judgeFrom(await getMaxMessage(ctx, threadId), pathPageBefore, {
        answerOf: async (row) => {
            // Nothing older than its first session here is in it, so a long chat is not read to its top for it.
            if (row._creationTime < since) {
                return isBefore;
            }

            if (!holds(row)) {
                return undefined;
            }

            // A session is written right before its divider, so the divider is in the session it opened. What was handed over is the path it stands on, whichever version
            // of the chat the person looks at since.
            return isHandoff(row) && (await judgeFrom(row, walkPath)) ? true : judge(row);
        },
        atTop: isBefore,
    });
};
