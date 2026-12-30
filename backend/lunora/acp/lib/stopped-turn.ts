/**
 * The turn a coding agent's usage limit stopped, read off the saved rows: what the offer (`acp/usage-limit-offer.ts`) and the job
 * that continues a chat at the reset (`acp/usage-limit-continue.ts`) both judge.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { leafRowOf } from "../../agent/agent-switch";
import { sameAgent } from "../../agent/agent-switch-logic";
import { readAgentSwitch } from "../../agent/agent-switch-shape";
import { extractText } from "../../agent/shared";
import { promptOriginOf, messageCarriesAppWrittenText } from "../../chat/lib/attached-text";
import { draftFromOfMarks, notTypedMarksOfMessage } from "../../lib/not-typed-text";
import { isThreadLocked } from "../../lib/thread-lock";
import type { PromptOrigin } from "../validators";
import { reopenableSession } from "./sessions";
import { readUsageLimit } from "./usage-limit";

/** Rows of one turn read to find its prompt: the prompt is the first of them. */
const TURN_ROWS = 5;

/** Dividers from an agent to itself looked through: a chat whose app stopped again before a message arrived has one for each time. */
const MAX_SELF_SWITCHES = 10;

/** The furthest reset a chat may be set to continue at: a plan's longest window is a month, and the time is the computer's word. */
const MAX_CONTINUE_WAIT_MS = 35 * 24 * 60 * 60 * 1000;

/** A wish this far past its time is over: the reply shows it as failed, so a job that comes this late sends nothing. */
export const CONTINUE_STALE_MS = 15 * 60_000;

const RERUN_PREFIX = "rerun-";

type Row = Doc<"messages">;

/** `leaf`, or the row before the dividers from an agent to itself that end the path; null when none is found. */
const beforeSelfSwitches = async (ctx: QueryCtx, leaf: Row): Promise<Row | null> => {
    let row: Row | null = leaf;

    for (let looked = 0; row && looked < MAX_SELF_SWITCHES; looked += 1) {
        const divider = readAgentSwitch(row);

        if (!divider || !sameAgent(divider.from, divider.to)) {
            return row;
        }

        const before: Id<"messages"> | null = ctx.db.normalizeId("messages", divider.startMessageId);

        row = before && before !== row._id ? await ctx.db.messages.findFirst({ where: { _id: before, threadId: row.threadId } }) : null;
    }

    return null;
};

/** The chat's newest row, looked through the dividers nobody switched away with: where a stop or a switch is read. */
export const newestTurnRow = async (ctx: QueryCtx, thread: Doc<"threads">): Promise<Row | null> => {
    const newest = await leafRowOf(ctx, thread);

    return newest ? await beforeSelfSwitches(ctx, newest) : null;
};

/** The prompt of the turn `stopped` belongs to, with what marks its text as not typed and what sent it when nobody typed it (`origin`); null when the turn has none (the agent began it). */
export const promptOfTurn = async (
    ctx: QueryCtx,
    stopped: Row,
): Promise<{ draftFrom?: ReturnType<typeof draftFromOfMarks>; id: Id<"messages">; origin?: PromptOrigin; text: string } | null> => {
    const { page } = await ctx.db.messages.findMany({
        limit: TURN_ROWS,
        orderBy: [{ stepOrder: "asc" }],
        where: { order: stopped.order, threadId: stopped.threadId },
    });
    const prompt = page.find((row) => (row.message as { role?: string } | undefined)?.role === "user");
    const text = prompt?.message ? extractText(prompt.message as Parameters<typeof extractText>[0]) : "";

    if (!prompt || !text) {
        return null;
    }

    const message = prompt.message as { content?: unknown; role?: unknown };
    // A prompt the app wrote (a pull request's guide) is not typed text on its re-run either.
    const draftFrom = draftFromOfMarks(notTypedMarksOfMessage(message)) ?? (messageCarriesAppWrittenText(message) ? ("assistantText" as const) : undefined);

    const origin = promptOriginOf(message);

    return { id: prompt._id, text, ...(draftFrom !== undefined && { draftFrom }), ...(origin !== undefined && { origin }) };
};

/** One id per stopped prompt and row it is run again after, so two presses (or two runs of a job) send one turn. */
export const rerunIdOf = (promptId: string, afterId: string): string => `${RERUN_PREFIX}${promptId}-${afterId}`;

/** Whether a request is a "Run it again", by its id. */
export const isRerunId = (requestId: string | undefined): requestId is string => requestId?.startsWith(RERUN_PREFIX) === true;

/** The prompt a request runs again, by {@link rerunIdOf}'s id: a message of a chat of the person's own, which can be another chat than the one it goes to. */
export const rerunPromptOf = async (ctx: Pick<QueryCtx, "db">, requestId: string, userId: string): Promise<Row | null> => {
    const ids = isRerunId(requestId) ? requestId.slice(RERUN_PREFIX.length) : "";
    // Two ids of one table, of one length.
    const promptId = ctx.db.normalizeId("messages", ids.slice(0, Math.floor(ids.length / 2)));
    const prompt = promptId === null ? null : await ctx.db.messages.findFirst({ where: { _id: promptId } });
    const thread = prompt && (await ctx.db.threads.findFirst({ where: { _id: prompt.threadId, userId } }));

    return thread ? prompt : null;
};

/**
 * What of the chat and its session keeps the stopped prompt from going out by itself. An ended session goes on only where the app's own
 * stop ended it and its computer can still take the start: the send opens a new one (`session-reopen.ts`).
 */
export const continueBlockOf = async (
    ctx: QueryCtx,
    session: Doc<"acpSessions">,
    thread: Doc<"threads">,
): Promise<"archived" | "locked" | "session_ended" | undefined> => {
    if (thread.status === "archived") {
        return "archived";
    }

    // The job holds no passcode proof.
    if (isThreadLocked(thread)) {
        return "locked";
    }

    const goesOn = session.status !== "ended" || (session.stoppedBy === "app_stopped" && (await reopenableSession(ctx, session)));

    return goesOn ? undefined : "session_ended";
};

/**
 * The reset time of the stop in `reply`, when its chat may be continued there by itself: the agent gave one that is not too far off, there
 * is a prompt to send that no API key wrote, and nothing of the chat or its session is in the way. Whether the time is still ahead is the caller's to judge.
 */
export const continuableResetAt = async (
    ctx: QueryCtx,
    { reply, session, thread }: { reply: Row; session: Doc<"acpSessions">; thread: Doc<"threads"> },
): Promise<number | undefined> => {
    const resetAt = readUsageLimit(reply.providerMetadata)?.resetAt;

    if (resetAt === undefined || resetAt - ctx.now > MAX_CONTINUE_WAIT_MS || (await continueBlockOf(ctx, session, thread)) !== undefined) {
        return undefined;
    }

    const prompt = await promptOfTurn(ctx, reply);

    // What an API key wrote goes out again only by the person's own hand: sent by itself it would be theirs, without the key's origin and its checks.
    return prompt === null || prompt.origin !== undefined ? undefined : resetAt;
};
