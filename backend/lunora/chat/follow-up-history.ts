/**
 * What the chat held when the assistant proposed a follow-up, read by the write that creates it (`chat/follow-ups.ts`): the rows its
 * model could have read, on the path it read them, from saved rows alone.
 *
 * Every read here spends ONE byte budget (`HISTORY_READ_BYTES`), the proposal's lookup, the candidate rows and the walk up the path
 * together, because a transaction may read only so much (32 MiB on a shard) and the write has other reads to make after these (the
 * cap, the summaries, the claim, the insert). Each page asks for no more rows than could not pass the budget even at the largest a
 * row may be (`ROW_MAX_BYTES`), counting the one more row a paginated query reads and meters beyond its page (charged at its real size
 * once the next page shows it, and a maximum row for the last query of a read that stops with rows left: `readNewest`), and a read that
 * cannot finish inside the budget gives up, so the caller refuses with a reason for the
 * person instead of the transaction's own limit being thrown. These are single index reads, never `listMessagesPage`, whose merged
 * streams read up to a thousand rows each whatever the page asks for.
 */
import { approxRowBytes } from "../admin/shard-footprint-logic";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import type { ByteMeter } from "../agent/branch-rows";
import { ROW_MAX_BYTES, walkPath } from "../agent/branch-rows";
import { compareBranchRows } from "../agent/branch-tree";
import { DEFAULT_RECENT_MESSAGES } from "../agent/shared";
import { holdsToolCall } from "./lib/follow-up-context";

/**
 * What the history reads may spend together, counted as `readNewest` and the walk charge it (the rows each query returns, the extra row
 * each paginated query reads, and up to one `ROW_MAX_BYTES` reserved for the last of each of the three reads): half of a shard
 * transaction's 32 MiB, so the rest of the write (the cap count, which reads up to a hundred tasks and watchers, the summary and takeover
 * reads, the claim and the insert) keeps the other half.
 */
export const HISTORY_READ_BYTES = 16 * 1024 * 1024;

/** The most rows scanned, newest first, for the one the call was proposed in: the rows saved since, while the card waited, are before it. */
const PROPOSAL_SCAN_ROWS = 1000;

/** The most path rows the walk visits, from the proposal down to the oldest candidate. */
const PATH_WALK_ROWS = 1000;

type Page = { continueCursor: string | null; isDone: boolean; page: Doc<"messages">[] };

/**
 * Up to `wanted` rows, newest first, in pages sized to the budget left, each row charged as read, with the extra row every paginated
 * query reads (see below). Ends early at `stopAt` (the row that
 * satisfied it is the last). `undefined` when a page read takes the budget past its limit (the whole page is charged first, before any
 * of it can complete the read), or the budget is spent before `wanted` rows or the end of the rows: what was read cannot be trusted to
 * be all there is.
 *
 * The extra row: Lunora reads and meters one more row than a paginated query returns. For every query but the first that row is the
 * next page's first row, so it is charged when that page arrives, at its real size; the last query's is unknown, so a read that stops
 * with rows left is charged one `ROW_MAX_BYTES` for it. At most one such reservation is made per read (three reads, so about 6 MiB of the
 * 16 MiB budget in the worst case, in a long chat), and none when a read runs to the end of the rows.
 */
export const readNewest = async (
    meter: ByteMeter,
    wanted: number,
    readPage: (cursor: string | null, pageSize: number) => Promise<Page>,
    stopAt?: (row: Doc<"messages">) => boolean,
    /** Rows it does not take (charged all the same, they were read): they do not count toward `wanted`. */
    takes: (row: Doc<"messages">) => boolean = () => true,
): Promise<Doc<"messages">[] | undefined> => {
    const rows: Doc<"messages">[] = [];
    let cursor: string | null = null;
    let queries = 0;

    for (;;) {
        if (meter.used >= meter.limit) {
            return undefined;
        }

        // A paginated query reads ONE MORE row than it returns, to know whether another page follows, and meters it. So a page is sized
        // for its rows and that one: worst case, `pageSize + 1` rows of `ROW_MAX_BYTES` fit what is left.
        const pageSize = Math.max(Math.min(wanted - rows.length, Math.floor((meter.limit - meter.used) / ROW_MAX_BYTES) - 1), 1);
        const { continueCursor, isDone, page } = await readPage(cursor, pageSize);

        queries += 1;

        // Every row of the page was read, whichever one satisfies the read: all are charged before any is judged. The extra row the QUERY
        // BEFORE this one read is this page's first row, now seen, so it is charged again, at its real size.
        meter.used += page.reduce((sum, row) => sum + approxRowBytes(row), 0) + (queries > 1 && page.length > 0 ? approxRowBytes(page[0]) : 0);

        const satisfied = page.some((row) => takes(row) && stopAt?.(row) === true);

        for (const row of page) {
            if (!takes(row)) {
                continue;
            }

            rows.push(row);

            if (stopAt?.(row) === true) {
                break;
            }
        }

        const finished = satisfied || rows.length >= wanted || isDone;

        // This query's own extra row is one it never sees when the read ends before the end of the rows: at most one row's maximum.
        if (finished && !isDone) {
            meter.used += ROW_MAX_BYTES;
        }

        // The page bound only keeps one query from being far too much; a total past the limit ends the read, and what is left of the
        // transaction's reads belongs to the writes that follow.
        if (meter.used > meter.limit) {
            return undefined;
        }

        if (finished) {
            return rows;
        }

        cursor = continueCursor;
    }
};

/**
 * The row the call being approved was proposed in, found by the call's id (the SDK's own, never the model's to choose) among the
 * thread's newest rows, whatever their status. The model's read of the run ended at or below it: a continuation after an earlier
 * approval of the same reply saves its rows ABOVE the prompt the run's snapshot still names, so the prompt is no anchor.
 */
const findProposal = async (ctx: MutationCtx, meter: ByteMeter, threadId: Id<"threads">, toolCallId: string): Promise<Doc<"messages"> | undefined> => {
    const rows = await readNewest(
        meter,
        PROPOSAL_SCAN_ROWS,
        async (cursor, pageSize) =>
            await ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
                .order("desc")
                .paginate({ cursor, numItems: pageSize }),
        (row) => holdsToolCall(row.message, toolCallId),
    );
    const last = rows?.at(-1);

    return last !== undefined && holdsToolCall(last.message, toolCallId) ? last : undefined;
};

/** The newest `DEFAULT_RECENT_MESSAGES` successful rows of one kind (tool rows, or the rest) at or below `anchor`'s position. */
const newestOfKind = async (
    ctx: MutationCtx,
    meter: ByteMeter,
    threadId: Id<"threads">,
    anchor: Doc<"messages">,
    tool: boolean,
): Promise<Doc<"messages">[] | undefined> =>
    await readNewest(
        meter,
        DEFAULT_RECENT_MESSAGES,
        async (cursor, pageSize) =>
            await ctx.db
                .query("messages")
                .withIndex("threadId_status_tool_order_stepOrder", (q) =>
                    q.eq("threadId", threadId).eq("status", "success").eq("tool", tool).lte("order", anchor.order),
                )
                .order("desc")
                .paginate({ cursor, numItems: pageSize }),
        undefined,
        // The index bounds `order` only: a later step of the same reply shares the anchor's order, and the model never read it at the
        // anchor. Position is `compareBranchRows`' (order, step, creation, id).
        (row) => compareBranchRows(row, anchor) <= 0,
    );

/**
 * Everything the proposing run read that could be untrusted, on the path it read, from server-owned rows only:
 *
 * 1. its WINDOW, the one `agent/client/search.ts` read when the run began: the newest `DEFAULT_RECENT_MESSAGES` successful rows at or
 *    below the run's prompt, tool rows and the rest MERGED by position. A row in the merged top N is in the top N of its own kind, so
 *    the newest N of each kind apart (anchored at the prompt) can only add rows;
 * 2. every successful row the run saved on the proposal's path after the prompt, up to the proposal: the steps of its own reply, which
 *    the model held in memory rather than read again. These are NOT counted against a window: how many a reply saves is not bounded, and
 *    a web result the model read must not drop out of a newest-100 ranking because later steps pushed it down.
 *
 * Rows saved after the proposal (while the card waited, or a later step of the same reply) are in neither. Rows of an edited-away or
 * regenerated branch are not on the path (`walkPath` from the proposal, as the model's read filters its page by `contextPathIds`).
 *
 * `promptMessageId` is the run's own (`runTurn`, recorded by the server; a continuation's snapshot still names the reply's first prompt,
 * and everything after it on the path is judged). It must be a row of this chat before the proposal and on the proposal's path.
 *
 * Limits: up to 2N rows of the window are judged, so it may refuse for a row the model did not see, never the other way round; it
 * assumes the run's context is the default N (`contextOptions.recentMessages`, which the interactive chat run does not change, and no run
 * turns on the context's text or vector search, whose hits would sit outside both reads); and a chat whose window, or whose rows
 * between the prompt and the proposal, or whose path, cannot be read within `HISTORY_READ_BYTES` answers `undefined`: the caller refuses,
 * never judges part of it.
 */
export const readHistory = async (
    ctx: MutationCtx,
    thread: Doc<"threads">,
    toolCallId: string,
    promptMessageId: Id<"messages">,
): Promise<Doc<"messages">[] | undefined> => {
    const meter: ByteMeter = { limit: HISTORY_READ_BYTES, used: 0 };
    const prompt = await ctx.db.get("messages", promptMessageId);

    if (prompt === null || prompt.threadId !== thread._id) {
        return undefined;
    }

    meter.used += approxRowBytes(prompt);

    const proposal = await findProposal(ctx, meter, thread._id, toolCallId);

    if (proposal === undefined || compareBranchRows(prompt, proposal) >= 0 || meter.used > meter.limit) {
        return undefined;
    }

    const plain = await newestOfKind(ctx, meter, thread._id, prompt, false);
    const tool = plain === undefined ? undefined : await newestOfKind(ctx, meter, thread._id, prompt, true);

    if (plain === undefined || tool === undefined) {
        return undefined;
    }

    const window = [...plain, ...tool];
    const stopBelowOrder = Math.min(prompt.order, ...window.map((row) => row.order));

    // The walk charges the row it starts from, which it does not fetch: the proposal was read, and charged, by `findProposal`.
    meter.used = Math.max(meter.used - approxRowBytes(proposal), 0);

    const { next, rows: path } = await walkPath(ctx, thread._id, proposal, { limit: PATH_WALK_ROWS, meter, stopBelowOrder });

    // A walk reads in batches and charges each row it fetches before it looks at its order, so its last fetch (the row below the oldest
    // one needed) can take the budget past its limit while the path itself looks complete: that read is over budget all the same.
    if (meter.used > meter.limit) {
        return undefined;
    }

    // The path must start at the proposal, reach the prompt, and go down to the oldest row of the window: a walk cut by its row cap or the
    // budget before that has not shown which rows are on it.
    if (path[0]?._id !== proposal._id || (next !== null && next.order >= stopBelowOrder) || path.every((row) => row._id !== prompt._id)) {
        return undefined;
    }

    const onPath = new Set(path.map((row) => row._id as string));
    const ownSteps = path.filter((row) => row.status === "success" && compareBranchRows(row, prompt) > 0);

    return [...window.filter((row) => onPath.has(row._id as string)), ...ownSteps];
};
