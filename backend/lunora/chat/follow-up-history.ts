/**
 * What the chat held when the assistant proposed a follow-up, read by the write that creates it (`chat/follow-ups.ts`): the rows its
 * model could have read, on the path it read them, from saved rows alone.
 *
 * Every read here spends ONE byte budget (`HISTORY_READ_BYTES`), the proposal's lookup, the candidate rows and the walk up the path
 * together, because a transaction may read only so much (32 MiB on a shard) and the write has other reads to make after these (the
 * cap, the summaries, the claim, the insert). Each page asks for no more rows than could not pass the budget even at the largest a
 * row may be (`ROW_MAX_BYTES`), and a read that cannot finish inside the budget gives up, so the caller refuses with a reason for the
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
 * What the history reads may spend together: half of a shard transaction's 32 MiB, so the rest of the write (the cap count, which reads
 * up to a hundred tasks and watchers, the summary and takeover reads, the claim and the insert) keeps the other half.
 */
export const HISTORY_READ_BYTES = 16 * 1024 * 1024;

/** The most rows scanned, newest first, for the one the call was proposed in: the rows saved since, while the card waited, are before it. */
const PROPOSAL_SCAN_ROWS = 1000;

/** The most path rows the walk visits, from the proposal down to the oldest candidate. */
const PATH_WALK_ROWS = 1000;

type Page = { continueCursor: string | null; isDone: boolean; page: Doc<"messages">[] };

/**
 * Up to `wanted` rows, newest first, in pages sized to the budget left, each row charged as read. Ends early at `stopAt` (the row that
 * satisfied it is the last). `undefined` when a row read takes the budget past its limit (checked as each row is charged, before it
 * can complete the read), or the budget is spent before `wanted` rows or the end of the rows: what was read cannot be trusted to be
 * all there is.
 */
const readNewest = async (
    meter: ByteMeter,
    wanted: number,
    readPage: (cursor: string | null, pageSize: number) => Promise<Page>,
    stopAt?: (row: Doc<"messages">) => boolean,
    /** Rows it does not take (charged all the same, they were read): they do not count toward `wanted`. */
    takes: (row: Doc<"messages">) => boolean = () => true,
): Promise<Doc<"messages">[] | undefined> => {
    const rows: Doc<"messages">[] = [];
    let cursor: string | null = null;

    for (;;) {
        if (meter.used >= meter.limit) {
            return undefined;
        }

        const pageSize = Math.max(Math.min(wanted - rows.length, Math.floor((meter.limit - meter.used) / ROW_MAX_BYTES)), 1);
        const { continueCursor, isDone, page } = await readPage(cursor, pageSize);

        for (const row of page) {
            meter.used += approxRowBytes(row);

            // A row that takes the budget past its limit ends the read, whatever it was for: the page bound only keeps one row from being
            // far too much, and what is left of the transaction's reads belongs to the writes that follow.
            if (meter.used > meter.limit) {
                return undefined;
            }

            if (!takes(row)) {
                continue;
            }

            rows.push(row);

            if (stopAt?.(row) === true) {
                return rows;
            }
        }

        if (rows.length >= wanted || isDone) {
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

/** The newest `DEFAULT_RECENT_MESSAGES` successful rows of one kind (tool rows, or the rest) at or below the proposal's order. */
const newestOfKind = async (
    ctx: MutationCtx,
    meter: ByteMeter,
    threadId: Id<"threads">,
    proposal: Doc<"messages">,
    tool: boolean,
): Promise<Doc<"messages">[] | undefined> =>
    await readNewest(
        meter,
        DEFAULT_RECENT_MESSAGES,
        async (cursor, pageSize) =>
            await ctx.db
                .query("messages")
                .withIndex("threadId_status_tool_order_stepOrder", (q) =>
                    q.eq("threadId", threadId).eq("status", "success").eq("tool", tool).lte("order", proposal.order),
                )
                .order("desc")
                .paginate({ cursor, numItems: pageSize }),
        undefined,
        // The index bounds `order` only: a later step of the same reply (a result another tool saved while the card waited) shares the
        // proposal's order, and the model that proposed it never read that row. Position is `compareBranchRows`' (order, step, creation, id).
        (row) => compareBranchRows(row, proposal) <= 0,
    );

/**
 * The candidates that lie on the path the run read: the proposal's ancestors (the prompt's and the chain of the reply that led to the
 * proposal), as the model's own read filters its page (`agent/client/search.ts`, `contextPathIds`). A chat that was never branched has
 * every row on its one path. Rows of an edited-away or regenerated branch are not on it, so what an abandoned branch fetched or who
 * wrote there cannot refuse a follow-up proposed on the branch the person kept. `undefined` when the path cannot be established (the
 * proposal is not found at the top of the walk, or the walk was cut by its row cap or the shared budget before the oldest candidate).
 */
const candidatesOnPath = async (
    ctx: MutationCtx,
    meter: ByteMeter,
    thread: Doc<"threads">,
    proposal: Doc<"messages">,
    candidates: Doc<"messages">[],
): Promise<Doc<"messages">[] | undefined> => {
    if (!thread.activeLeafMessageId || candidates.length === 0) {
        return candidates;
    }

    const stopBelowOrder = Math.min(...candidates.map((row) => row.order));

    // The walk charges the row it starts from, which it does not fetch: the proposal was read, and charged, by `findProposal`.
    meter.used = Math.max(meter.used - approxRowBytes(proposal), 0);

    const { next, rows } = await walkPath(ctx, thread._id, proposal, { limit: PATH_WALK_ROWS, meter, stopBelowOrder });

    if (rows[0]?._id !== proposal._id || (next !== null && next.order >= stopBelowOrder)) {
        return undefined;
    }

    const onPath = new Set(rows.map((row) => row._id as string));

    return candidates.filter((row) => onPath.has(row._id as string));
};

/**
 * A superset of the rows the model's recent context held when it proposed the call, on the path it read, from server-owned rows only.
 * The model reads the newest `DEFAULT_RECENT_MESSAGES` successful rows up to its own latest row with tool-result rows and the rest
 * MERGED by position, so a row it saw can rank below 100 once the proposal's own rows are saved (the proposal shares the prompt's
 * position). A row in the merged top N is in the top N of its own kind, so reading the newest N of each kind apart can only add rows.
 * Limits: up to 2N rows are judged, so it may refuse for a row the model did not see, never the other way round; it assumes the run's
 * context is the default N (`contextOptions.recentMessages`, which the interactive chat run does not change, and no run turns on the
 * context's text or vector search, whose hits would sit outside both reads); and a chat whose rows, or whose path, cannot be read
 * within `HISTORY_READ_BYTES` (a few hundred long pastes) answers `undefined`: the caller refuses, never judges part of it.
 */
export const readHistory = async (ctx: MutationCtx, thread: Doc<"threads">, toolCallId: string): Promise<Doc<"messages">[] | undefined> => {
    const meter: ByteMeter = { limit: HISTORY_READ_BYTES, used: 0 };
    const proposal = await findProposal(ctx, meter, thread._id, toolCallId);

    if (proposal === undefined) {
        return undefined;
    }

    const plain = await newestOfKind(ctx, meter, thread._id, proposal, false);
    const tool = plain === undefined ? undefined : await newestOfKind(ctx, meter, thread._id, proposal, true);

    if (plain === undefined || tool === undefined) {
        return undefined;
    }

    return await candidatesOnPath(
        ctx,
        meter,
        thread,
        proposal,
        [...plain, ...tool].toSorted((a, b) => a.order - b.order || a.stepOrder - b.stepOrder),
    );
};
