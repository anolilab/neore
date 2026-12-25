/**
 * A page of ONE thread's messages narrowed by status or tool flag, in storage order, read a bounded number of rows at a time.
 *
 * No index covers "some statuses, in thread order", so each (status, tool) pair is its own index stream
 * (`threadId_status_tool_order_stepOrder`) and the page is their merge. The streams are read lazily, a few rows each, and the
 * cursor is the storage position of the page's last row: the next page starts every stream right after it. So a page costs about
 * what it returns however long the thread is and however far back the page sits, and no row past a fixed fetch is ever cut off.
 */
import type { PaginationResult } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx as QueryContext } from "../_generated/server";
import { scopeOf } from "../lib/rls/scope";
import { admittedThreadMessages } from "./admitted-thread-db";
import { compareBranchRows } from "./branch-tree";
import type { MessageStatus } from "./validators";

type Row = Doc<"messages">;
type Order = "asc" | "desc";

/** Rows all streams together may hold beyond the page: each stream reads its share of it at a time. */
const LOOKAHEAD_ROWS = 20;

const CURSOR_PREFIX = "after:";

/** A row's place in storage order: what the index sorts by, with its two tie-breaks (an import can share `order` and `stepOrder`). */
type Position = Pick<Row, "_creationTime" | "_id" | "order" | "stepOrder">;

const encodeCursor = (row: Position): string => `${CURSOR_PREFIX}${JSON.stringify([row.order, row.stepOrder, row._creationTime, row._id])}`;

/** The position a cursor names, or `undefined` for a cursor this reader did not write. */
const decodeCursor = (cursor: string): Position | undefined => {
    if (!cursor.startsWith(CURSOR_PREFIX)) {
        return undefined;
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(cursor.slice(CURSOR_PREFIX.length));
    } catch {
        return undefined;
    }

    if (!Array.isArray(parsed) || parsed.length !== 4) {
        return undefined;
    }

    const [order, stepOrder, creationTime, id] = parsed as unknown[];

    if (typeof order !== "number" || typeof stepOrder !== "number" || typeof creationTime !== "number" || typeof id !== "string") {
        return undefined;
    }

    return { _creationTime: creationTime, _id: id as Id<"messages">, order, stepOrder };
};

/** The rows past `position` in the reading direction. `order` is bounded on its own too, so the index range starts at the position. */
const pastPosition = (position: Position, order: Order) => {
    const past = <T>(value: T) => (order === "desc" ? { lt: value } : { gt: value });

    return {
        OR: [
            { order: past(position.order) },
            { order: position.order, stepOrder: past(position.stepOrder) },
            { _creationTime: past(position._creationTime), order: position.order, stepOrder: position.stepOrder },
            { _creationTime: position._creationTime, _id: past(position._id), order: position.order, stepOrder: position.stepOrder },
        ],
        order: order === "desc" ? { lte: position.order } : { gte: position.order },
    };
};

interface Stream {
    buffer: Row[];
    exhausted: boolean;
    position: Position | undefined;
    status: MessageStatus;
    tool: boolean;
}

export const filteredMessagesPage = async (
    context: Pick<QueryContext, "db">,
    args: {
        cursor: string | null;
        numItems: number;
        order: Order;
        statuses: ReadonlyArray<MessageStatus>;
        threadId: Id<"threads">;
        tools: ReadonlyArray<boolean>;
        /** The last `order` (a whole turn) the page may hold. */
        upToOrder?: number;
    },
): Promise<PaginationResult<Row>> => {
    const start = args.cursor === null ? undefined : decodeCursor(args.cursor);

    // A cursor of another shape (one written before this reader) names no position: the list ends, it never starts over.
    if (args.cursor !== null && start === undefined) {
        return { continueCursor: "", isDone: true, page: [] };
    }

    const scope = scopeOf(context);
    const isGuarded = scope !== undefined && !scope.admin && !scope.threads.levels.has(args.threadId);
    const { messages } = (isGuarded ? context : admittedThreadMessages(context, args.threadId)).db;
    const streams: Stream[] = args.tools.flatMap((tool) =>
        args.statuses.map((status) => {
            return { buffer: [], exhausted: false, position: start, status, tool };
        }),
    );
    // One stream needs no merge: its read is the page.
    const chunk = streams.length === 1 ? args.numItems + 1 : Math.max(Math.floor(LOOKAHEAD_ROWS / Math.max(streams.length, 1)), 1);
    const direction = args.order;

    const refill = async (stream: Stream): Promise<void> => {
        const { page } = await messages.findMany({
            limit: chunk,
            orderBy: [{ order: direction }, { stepOrder: direction }, { _creationTime: direction }, { _id: direction }],
            where: {
                status: stream.status,
                threadId: args.threadId,
                tool: stream.tool,
                ...(args.upToOrder !== undefined && { AND: [{ order: { lte: args.upToOrder } }] }),
                ...(stream.position && pastPosition(stream.position, direction)),
            },
        });

        stream.buffer = page as Row[];
        stream.exhausted = page.length < chunk;
        stream.position = stream.buffer.at(-1) ?? stream.position;
    };

    /** The stream whose next row comes first, `undefined` when every stream is at its end. */
    const nextStream = async (): Promise<Stream | undefined> => {
        await Promise.all(streams.filter((stream) => stream.buffer.length === 0 && !stream.exhausted).map(async (stream) => await refill(stream)));

        let first: Stream | undefined;

        for (const stream of streams) {
            const [row] = stream.buffer;
            const [incumbent] = first?.buffer ?? [];

            if (row && (!incumbent || (direction === "desc" ? compareBranchRows(row, incumbent) > 0 : compareBranchRows(row, incumbent) < 0))) {
                first = stream;
            }
        }

        return first;
    };

    const page: Row[] = [];
    let next = await nextStream();

    while (next && page.length < args.numItems) {
        page.push(next.buffer.shift() as Row);
        next = await nextStream();
    }

    const last = page.at(-1);

    return { continueCursor: last ? encodeCursor(last) : (args.cursor ?? ""), isDone: next === undefined, page };
};
