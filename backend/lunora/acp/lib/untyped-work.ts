import { isContinuePrompt } from "@neore/ai/utils";

import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { leafRowOf } from "../../agent/agent-switch";
import { type ByteMeter, getThreadRow, pathPageBefore, walkPath } from "../../agent/branch-rows";
import { isContextResetRow } from "../../agent/context-reset-shape";
import { getMaxMessage } from "../../agent/messages";
import { extractText } from "../../agent/shared";
import { isKeyPrompt, promptOriginOf } from "../../chat/lib/attached-text";
import { isUnclaimedByComputer, type NotTypedMarks, notTypedMarksOfMessage } from "../../lib/not-typed-text";
import { comesFromUntypedChat } from "./source-chat";
import { isNeverSent, isUnreceivedOriginPrompt, isUnreceivedPrompt } from "./unreceived-prompt";

type Row = Doc<"messages">;
type Session = Doc<"acpSessions">;
type Message = Parameters<typeof extractText>[0] & Parameters<typeof promptOriginOf>[0];

/** A chat's sessions read, newest first, to tell which prompts an agent's own session holds. What one before them was sent is not known. */
const MAX_SESSIONS = 50;
/** Commands of the agents' own that begin no work: they make room or tell something, and the work before them goes on. */
const NO_WORK = /^\s*\/(?:compact|context|cost|status|usage)(?:\s|$)/iu;
const PAGE_ROWS = 20;
const MAX_PAGES = 10;
/** Of each of the walks below. Rows weigh up to 2 MB, and the same mutation reads more than these. */
const MAX_BYTES = 4 * 1024 * 1024;

/** What is saved on a prompt that left the agent with work nobody typed ({@link beginsNoWork}): whatever the chat looks like later, an agent that got it has that work. */
export const UNTYPED_WORK = { neore: { untypedWork: true } } as const;

const leftUntypedWork = (row: Row): boolean => (row.providerMetadata as { neore?: { untypedWork?: unknown } } | undefined)?.neore?.untypedWork === true;

/**
 * Whether a prompt leaves the agent with the work it had: "Continue", a command that begins none, or a file-event hook's, which nobody typed either. That one is no
 * stranger's, so it holds nothing, and it ends no hold.
 */
export const beginsNoWork = (text: string, marks: NotTypedMarks): boolean => isContinuePrompt(text) || NO_WORK.test(text) || isUnclaimedByComputer(marks);

/**
 * Whether the last thing the agent worked on, by this row, is what nobody typed. Undefined for a row that does not say. `isSentToAgent`: the row is in this agent's own
 * session. What a command or a hook's prompt brought along reached that agent alone, and says nothing of the chat's path, which shows such work itself.
 * `isKeysAlone`: only an API key's work is asked for. What a row kept of work it brought says nothing of whose it was, so it is looked past to the prompt itself.
 */
const judge = (row: Row, { isKeysAlone = false, isSentToAgent = false }: { isKeysAlone?: boolean; isSentToAgent?: boolean } = {}): boolean | undefined => {
    const message = row.message as (Message & { role?: string }) | undefined;

    if (message?.role !== "user") {
        return undefined;
    }

    // One that no agent got is no work of any. One the person sent again counts all the same: a handoff takes it along (`isUnreceivedOriginPrompt`), and it is what they
    // asked for last. So does one that an agent may have got.
    if (promptOriginOf(message) !== undefined || (isKeysAlone && isKeyPrompt(message))) {
        if (isNeverSent(row) && isUnreceivedOriginPrompt(row)) {
            return undefined;
        }

        return !isKeysAlone || isKeyPrompt(message);
    }

    if (isNeverSent(row)) {
        return undefined;
    }

    const text = extractText(message) ?? "";

    if (!isKeysAlone && leftUntypedWork(row) && (isSentToAgent || isContinuePrompt(text))) {
        return true;
    }

    return beginsNoWork(text, notTypedMarksOfMessage(message)) || isUnreceivedPrompt(row) ? undefined : false;
};

/**
 * What the agent's own session holds of the chat's prompts: those sent to it, in any of the chat's sessions that loaded it. An agent the chat comes back to loads the one
 * it had, and never saw what another did meanwhile as its own work. `isWhole`: nothing was in it before this chat, as there is in a fork of another chat's that was not
 * given up for a handoff. `isCut`: the chat has older sessions than were read, and one of them may have been it. `opensChat`: it is the one the chat began with, so what the chat was made from went to it.
 */
const memoryOf = async (
    ctx: QueryCtx,
    session: Session,
): Promise<{ holds: (row: Row) => boolean; isCut: boolean; isWhole: boolean; opensChat: boolean; since: number }> => {
    const { isDone, page: sessions } = await ctx.db.acpSessions.findMany({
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
        isCut: !isDone,
        isWhole: first?._id !== sessions.at(-1)?._id || first?.restored !== true || first.forkFallbackAt !== undefined,
        opensChat: first?._id === sessions.at(-1)?._id && first?.restored !== true,
        since: first?._creationTime ?? session._creationTime,
    };
};

/**
 * Whether "Continue" in this chat goes on with work nobody typed (an API key's, a run's), or with the person's own going on with it: the computer then holds the agent to
 * the mode in which it asks (`holdToAsking`, `docs/agents/acp-key-chats.md`). Read off the saved prompts, so it outlives a restart, another session and another agent.
 *
 * Three orders count, and any is enough: the chat's path, which an agent that takes the chat over is handed; what the agent's own session holds, in the order it was sent,
 * which is what it remembers when the person went back to an earlier prompt or to it from another agent; and the path the prompt joins, which is the chat they see, when it
 * is sent in the place of another (`parentMessageId`). Where one cannot say, the session's mark does, and above the chat's first row the chat it was made from
 * ({@link comesFromUntypedChat}). An agent is handed work with the first prompt after a switch: one that begins none is judged by the path then, and says so itself
 * from there on ({@link UNTYPED_WORK}).
 * With `isKeysAlone` the work is asked for only where an API key began it: Codex goes on with none of that (`codex-keys.ts`).
 */
export const goesOnWithUntypedWork = async (
    ctx: QueryCtx,
    { isKeysAlone, parentMessageId, session, threadId }: { isKeysAlone?: boolean; parentMessageId?: string; session: Session; threadId: Id<"threads"> },
): Promise<boolean> => {
    const isMarked = session.originPrompted === true;
    let fromUntypedChat: Promise<boolean> | undefined;
    // Read once at most: the source can be as large as the chat itself.
    const isFromUntypedChat = async (): Promise<boolean> => {
        fromUntypedChat ??= comesFromUntypedChat(ctx, threadId, { isKeysAlone });

        return await fromUntypedChat;
    };
    // The session's mark is of anything nobody typed, so it says nothing where only a key's work is asked for.
    const isHandedUntypedWork = async (): Promise<boolean> => (isMarked && !isKeysAlone) || (await isFromUntypedChat());
    const judgeFrom = async (
        start: Row | null,
        read: typeof walkPath,
        {
            answerOf = (row) => (isContextResetRow(row) ? false : judge(row, { isKeysAlone })),
            atTop = isHandedUntypedWork,
        }: {
            /** Undefined: the row does not say. Null: nothing above it counts, as at the top. */
            answerOf?: (row: Row) => boolean | null | undefined;
            atTop?: () => Promise<boolean>;
        } = {},
    ): Promise<boolean> => {
        const meter: ByteMeter = { limit: MAX_BYTES, used: 0 };
        let from = start;

        for (let page = 0; from && page < MAX_PAGES && meter.used < meter.limit; page += 1) {
            const { next, rows } = await read(ctx, threadId, from, { limit: PAGE_ROWS, meter });
            const found = rows.map((row) => answerOf(row)).find((answer) => answer !== undefined);

            if (found !== undefined) {
                return found ?? (await atTop());
            }

            from = next;
        }

        // Not read to the end: what it goes on with is not known, which holds it until the person writes something.
        return from !== null || (await atTop());
    };
    const thread = await ctx.db.get("threads", threadId);

    if (await judgeFrom(thread && (await leafRowOf(ctx, thread)), walkPath)) {
        return true;
    }

    if (parentMessageId !== undefined && (await judgeFrom(await getThreadRow(ctx, threadId, parentMessageId), walkPath))) {
        return true;
    }

    const { holds, isCut, isWhole, opensChat, since } = await memoryOf(ctx, session);
    // What was in the agent's session before this chat is judged by the mark, or for a key's work by the chat it came from.
    const wasBefore = async (): Promise<boolean> => {
        if (isCut || opensChat) {
            return isCut || (await isFromUntypedChat());
        }

        return !isWhole && (isKeysAlone ? await isFromUntypedChat() : isMarked);
    };

    // A `/clear` says nothing here: it can stand on another branch than the one on which the agent's session was loaded again, and the one it opened holds nothing older.
    return await judgeFrom(await getMaxMessage(ctx, threadId), pathPageBefore, {
        answerOf: (row) => {
            // Nothing older than its first session here is in it, so a long chat is not read to its top for it.
            if (row._creationTime < since) {
                return null;
            }

            return holds(row) ? judge(row, { isKeysAlone, isSentToAgent: true }) : undefined;
        },
        atTop: wasBefore,
    });
};
