/**
 * What the sidebar learns about a chat that waits for the person (`getWaitingDetails`): since when, how many requests, and, for a
 * question, the question itself.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { isThreadLocked } from "../../lib/thread-lock";
import { pendingApprovalCutoff } from "./tool-approval-cleanup";

/**
 * Most pending request rows one read takes. Each row holds the paused run's snapshot (its system prompt and settings), so the read is
 * kept small: past it the answer says it was cut short (`complete: false`) and carries no preview.
 */
export const WAITING_DETAILS_READ_LIMIT = 20;

export interface WaitingRequestRow {
    createdAt: number;
    /** The pause the request was asked in. Rows written before pause ids share a creation time instead. */
    pauseId?: string;
    preview?: string;
    threadId: string;
}

export interface WaitingChat {
    /** Waiting requests: one card with four questions is one. A lower bound while the read was cut short. */
    count: number;
    /** Only when every request of the pause is a question with a preview; never for a locked chat or a cut read. */
    preview?: string;
    /** When the chat's newest pause asked its oldest request. */
    since: number;
}

/** Which pause of its chat a request belongs to. */
const pauseOf = (row: WaitingRequestRow): string => row.pauseId ?? `at:${row.createdAt}`;

/**
 * Groups pending requests by chat, oldest first, and keeps those of each chat's newest pause: an answer resumes the run, so a request
 * left over from an earlier pause can no longer be answered (`claimToolApproval`), though its row stays pending until it expires. A
 * chat's preview is its oldest kept request's, and only when each of them is a question with a stored preview (a row without one is an
 * approval, a secret card, a sign-in, or a question the text of which was withheld: nothing says which, so it counts against showing
 * text). `showPreview` decides per chat at read time. A cut read gives no preview at all: a request not read may be an approval.
 */
export const collectWaitingChats = (
    rows: ReadonlyArray<WaitingRequestRow>,
    options: { complete: boolean; showPreview: (threadId: string) => boolean },
): Map<string, WaitingChat> => {
    const chats = new Map<string, WaitingChat & { allQuestions: boolean; pause: string }>();

    for (const row of rows) {
        const chat = chats.get(row.threadId);
        const pause = pauseOf(row);

        if (chat?.pause !== pause) {
            chats.set(row.threadId, {
                allQuestions: row.preview !== undefined,
                count: 1,
                pause,
                ...(row.preview !== undefined && { preview: row.preview }),
                since: row.createdAt,
            });
            continue;
        }

        chat.count += 1;
        chat.since = Math.min(chat.since, row.createdAt);

        if (row.preview === undefined) {
            chat.allQuestions = false;
        }
    }

    return new Map(
        [...chats].map(([threadId, { allQuestions, count, preview, since }]) => {
            const shown = options.complete && allQuestions && preview !== undefined && options.showPreview(threadId);

            return [threadId, { count, ...(shown && { preview }), since }] as const;
        }),
    );
};

/** The lead chat of each sub-agent run the rows belong to, by run id (`undefined`: the run is gone). */
const leadChatsOf = async (ctx: Pick<QueryCtx, "db">, rows: Doc<"toolApprovalRuns">[]): Promise<Map<string, string | undefined>> => {
    const runIds = rows.map((row) => row.config.subAgentRunId).filter((runId) => runId !== undefined);
    const leads = new Map<string, string | undefined>();
    const unique = new Set(runIds);

    for (const runId of unique) {
        const run = await ctx.db.get("subAgentRuns", runId);

        leads.set(runId, run?.parentThreadId);
    }

    return leads;
};

/**
 * The caller's waiting chats, from their own pending requests only (`by_userId_status_createdAt`, the newest inside the answer
 * window), at most `WAITING_DETAILS_READ_LIMIT` rows and one more to learn the read was cut short. Every chat is re-read here and must
 * be the caller's own, not deleted and not being deleted. The lock is asked from the chat rows as they are now, since it can arrive
 * after the request: a locked chat gets no text, and neither does a sub-agent's chat whose lead chat is locked (locking a chat does
 * not reach its children, and the child's question is about the lead's delegated work).
 *
 * `commandWaits` is how many more of their chats wait only for a background command on their computer (`threads.inputNeededUntil`),
 * at most `WAITING_DETAILS_READ_LIMIT`: such a chat has no request, so it is counted and not listed.
 */
export const loadWaitingDetails = async (
    ctx: Pick<QueryCtx, "db">,
    userId: string,
    now: number,
): Promise<{ chats: (WaitingChat & { threadId: string })[]; commandWaits: number; complete: boolean }> => {
    const read = await ctx.db
        .query("toolApprovalRuns")
        .withIndex("by_userId_status_createdAt", (q) => q.eq("userId", userId).eq("status", "pending").gte("createdAt", pendingApprovalCutoff(now)))
        .order("desc")
        .take(WAITING_DETAILS_READ_LIMIT + 1);
    const complete = read.length <= WAITING_DETAILS_READ_LIMIT;
    // Newest first, so a cut read loses old requests and not the pause a chat waits on now; then back to oldest first.
    const rows = read.slice(0, WAITING_DETAILS_READ_LIMIT).toReversed();
    const leads = await leadChatsOf(ctx, rows);
    const leadIds = [...leads.values()].filter((id) => id !== undefined);
    const threadIds = new Set([...rows.map((row) => row.threadId), ...leadIds]);
    const threads = new Map(
        await Promise.all([...threadIds].map(async (threadId) => [threadId, await ctx.db.get("threads", threadId as Id<"threads">)] as const)),
    );
    // A chat that cannot be read is treated as locked: nothing is said about it.
    const isLocked = (threadId: string | undefined): boolean => {
        const thread = threadId === undefined ? undefined : threads.get(threadId);

        return !thread || isThreadLocked(thread);
    };
    const withheld = new Set<string>();
    const listed = rows.filter((row) => {
        const thread = threads.get(row.threadId);

        return thread?.userId === userId && thread.deleted !== true && thread.deletingAt === undefined;
    });

    for (const row of listed) {
        const { subAgentRunId } = row.config;

        if (isLocked(row.threadId) || (subAgentRunId !== undefined && isLocked(leads.get(subAgentRunId)))) {
            withheld.add(row.threadId);
        }
    }

    const chats = collectWaitingChats(listed, { complete, showPreview: (threadId) => !withheld.has(threadId) });

    const marked = await ctx.db
        .query("threads")
        .withIndex("by_user_and_inputNeededUntil", (q) => q.eq("userId", userId).gt("inputNeededUntil", now))
        .take(WAITING_DETAILS_READ_LIMIT);

    return {
        chats: [...chats].map(([threadId, chat]) => {
            return { ...chat, threadId };
        }),
        commandWaits: marked.filter((thread) => thread.deleted !== true && thread.deletingAt === undefined && !chats.has(thread._id)).length,
        complete,
    };
};
