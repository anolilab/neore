import { LunoraError } from "lunorash/server";

import { approxRowBytes } from "../admin/shard-footprint-logic";
import { MAX_LENGTH } from "../lib/validators";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx as QueryContext } from "../_generated/server";
import { BRANCH_ROOT, compareBranchRows } from "./branch-tree";

/**
 * In-thread branching over the DB: the tree of `branch-tree.ts`, read
 * incrementally. Plain read helpers — the procedures are in `branches.ts`.
 *
 * Everything walks through two indexes — the storage order (implicit parents,
 * one batched range read per straight run) and `by_threadId_parentMessageId`
 * (explicit children) — so its cost scales with what it returns, not with the
 * thread. No reader loads the whole thread: every walk has a row, step or byte limit.
 */

type Row = Doc<"messages">;
type Reader = Pick<QueryContext, "db">;

const MAX_BATCH = 100;

/** Parent ids one read of the explicit children names: a statement takes at most 100 bound values. */
const PARENT_IDS_PER_READ = 50;

/** The rows {@link candidatesOnActivePath} walks up from the leaf unless its caller sets a limit. */
export const ACTIVE_PATH_WALK_ROWS = 1000;

/** The most rows walked up from a prompt to find its context window: failed and skipped rows sit between the ones it holds. */
const CONTEXT_WALK_ROWS = 1000;

/** A Durable Object's SQLite row holds at most 2 MB, so no row this walk reads is larger. */
export const ROW_MAX_BYTES = MAX_LENGTH.document;

/**
 * The most stored bytes one fork-end query reads (`forkEndPage`, `resolveForkEnd`): 16 MiB, half of the 32 MiB a transaction may read.
 * The other half is the headroom for what a bounded read cannot count first: the last batch and the row that ends a page (each at most
 * {@link ROW_MAX_BYTES}), and the last step of the leaf descent the first page starts with (about six rows, `descendLeafMetered`; the
 * descent is charged to the same meter and ends its read at the budget). Rows hold up to 2 MB, so 200 of them (a page by rows alone)
 * can read 400 MB; this is what stops a page early.
 */
export const FORK_READ_BYTES = 16 * 1024 * 1024;

/** A running count of the stored bytes read against `limit`; one meter can be shared by the pages of one transaction. */
export type ByteMeter = { limit: number; used: number };

/** How many rows the next read may take without the worst case (every row at the 2 MB maximum) passing the meter's limit: at least one. */
const batchWithin = (meter: ByteMeter | undefined, wanted: number): number =>
    meter === undefined ? wanted : Math.max(Math.min(wanted, Math.floor((meter.limit - meter.used) / ROW_MAX_BYTES)), 1);

const charge = (meter: ByteMeter | undefined, rows: ReadonlyArray<unknown>): void => {
    if (meter !== undefined) {
        meter.used += rows.reduce<number>((sum, row) => sum + approxRowBytes(row), 0);
    }
};

/*
 * The walk reads through the ORM facade, not the legacy `query().withIndex()`
 * builder. Under row-level security the legacy builder used to drop the SQL
 * LIMIT, so each `.first()` below read the rest of the thread (fixed in
 * `@lunora/server@alpha.145`, anolilab/lunora#822).
 * The orderings are the `by_threadId_order_stepOrder` walk spelled out
 * (`chat/read-cost.test.ts` covers the same trap for the thread list). `_id` is the last key, named rather than left to the query
 * layer's default: `beforeInSameOrder` / `afterInSameOrder` compare `_id` the same way, so rows that tie on the other three keys
 * are walked in the order the predicates assume.
 */
const STORAGE_ORDER_DESC = [{ order: "desc" }, { stepOrder: "desc" }, { _creationTime: "desc" }, { _id: "desc" }] as const;
const STORAGE_ORDER_ASC = [{ order: "asc" }, { stepOrder: "asc" }, { _creationTime: "asc" }, { _id: "asc" }] as const;

const isBefore = (a: Row, b: Row): boolean => compareBranchRows(a, b) < 0;

/*
 * A page boundary is a cursor on the whole storage position `(order, stepOrder, _creationTime, _id)`, never on `(order, stepOrder)`
 * alone: a chat import gives consecutive replies the same `order` and `stepOrder`, and a cursor that skips every row sharing the
 * position it stopped at drops the rest of the group. `_creationTime` then `_id` is the tie-break the index itself reads in, so the
 * rows come back in the order a cursor read of the index (the message list, the copy) gives them. No new index: the existing one is
 * read in a range (`order` fixed, then `stepOrder`), and the two tie-break fields are conditions on the rows of that range.
 */

/** The rows of one `order` that sit before `row`, as `where` conditions. */
const beforeInSameOrder = (row: Row) => [
    { stepOrder: { lt: row.stepOrder } },
    { _creationTime: { lt: row._creationTime }, stepOrder: row.stepOrder },
    { _creationTime: row._creationTime, _id: { lt: row._id }, stepOrder: row.stepOrder },
];

/** The rows of one `order` that sit after `row`, as `where` conditions. */
const afterInSameOrder = (row: Row) => [
    { stepOrder: { gt: row.stepOrder } },
    { _creationTime: { gt: row._creationTime }, stepOrder: row.stepOrder },
    { _creationTime: row._creationTime, _id: { gt: row._id }, stepOrder: row.stepOrder },
];

/** Up to `limit` rows strictly before `row` in storage order, newest first. */
export const rowsBefore = async (context: Reader, threadId: Id<"threads">, row: Row, limit: number): Promise<Row[]> => {
    const { page: sameOrder } = await context.db.messages.findMany({
        limit,
        orderBy: [...STORAGE_ORDER_DESC],
        where: { OR: beforeInSameOrder(row), order: row.order, threadId },
    });

    if (sameOrder.length >= limit) {
        return sameOrder as Row[];
    }

    const { page: earlier } = await context.db.messages.findMany({
        limit: limit - sameOrder.length,
        orderBy: [...STORAGE_ORDER_DESC],
        where: { order: { lt: row.order }, threadId },
    });

    return [...sameOrder, ...earlier] as Row[];
};

/**
 * A page of the storage-order path (parents ignored), newest first: `from`, then the rows before it, `limit` rows in all, and `next`,
 * the row the following page starts at (`null` past the top). With a `meter` the page also ends when the stored bytes read pass the
 * meter's limit, whichever comes first, and `next` is then the first row not returned, so no row is skipped.
 */
export const pathPageBefore = async (
    context: Reader,
    threadId: Id<"threads">,
    from: Row,
    { limit, meter }: { limit: number; meter?: ByteMeter },
): Promise<{ next: Row | null; rows: Row[] }> => {
    const rows: Row[] = [from];
    let cursor = from;

    charge(meter, [from]);

    for (;;) {
        // The budget is spent: one more row, the one the next page starts at.
        const spent = meter !== undefined && meter.used >= meter.limit;
        const batch = await rowsBefore(context, threadId, cursor, spent ? 1 : batchWithin(meter, limit - rows.length + 1));

        charge(meter, batch);

        if (batch.length === 0) {
            return { next: null, rows };
        }

        if (spent) {
            return { next: batch[0] ?? null, rows };
        }

        const room = limit - rows.length;

        if (batch.length > room) {
            return { next: batch[room] ?? null, rows: [...rows, ...batch.slice(0, room)] };
        }

        rows.push(...batch);
        cursor = batch.at(-1) as Row;
    }
};

/** The row right after `row` in storage order; the thread's first row for `null`. */
export const rowAfter = async (context: Reader, threadId: Id<"threads">, row: Row | null): Promise<Row | null> => {
    if (!row) {
        return (await context.db.messages.findFirst({ orderBy: [...STORAGE_ORDER_ASC], where: { threadId } })) as Row | null;
    }

    const sameOrder = await context.db.messages.findFirst({
        orderBy: [...STORAGE_ORDER_ASC],
        where: { OR: afterInSameOrder(row), order: row.order, threadId },
    });

    return (sameOrder ??
        (await context.db.messages.findFirst({ orderBy: [...STORAGE_ORDER_ASC], where: { order: { gt: row.order }, threadId } }))) as Row | null;
};

/** `id` as a row of this thread, or `null` — also for an id of another table. */
export const getThreadRow = async (context: Reader, threadId: Id<"threads">, id: string): Promise<Row | null> => {
    try {
        // Read off `messages` alone: an un-hinted `db.get` probes every table.
        return ((await context.db.messages.findFirst({ where: { _id: id as Id<"messages">, threadId } })) as Row | null) ?? null;
    } catch {
        // Not an id of this table at all.
        return null;
    }
};

/**
 * `row`'s explicit parent: a row, `null` for `BRANCH_ROOT`, or `undefined` when
 * the parent is implicit — including a dangling or forward id, which
 * `buildBranchTree` ignores the same way.
 */
const explicitParentOf = async (context: Reader, threadId: Id<"threads">, row: Row, meter?: ByteMeter): Promise<Row | null | undefined> => {
    const id = row.parentMessageId;

    if (!id) {
        return undefined;
    }

    if (id === BRANCH_ROOT) {
        return null;
    }

    const parent = await getThreadRow(context, threadId, id);

    // The parent row was read whether or not it counts as one: a meter charges what the read returned.
    charge(meter, parent ? [parent] : []);

    return parent && isBefore(parent, row) ? parent : undefined;
};

/** `row`'s parent row, `null` at the top level. */
export const parentOf = async (context: Reader, threadId: Id<"threads">, row: Row): Promise<Row | null> => {
    const explicit = await explicitParentOf(context, threadId, row);

    if (explicit !== undefined) {
        return explicit;
    }

    const [previous] = await rowsBefore(context, threadId, row, 1);

    return previous ?? null;
};

/** Children of `parent` (top level for `null`) in storage order, latest last. */
export const childrenOf = async (context: Reader, threadId: Id<"threads">, parent: Row | null): Promise<Row[]> => {
    // `by_threadId_parentMessageId`, unbounded as before: every sibling counts.
    const { page: explicit } = (await context.db.messages.findMany({
        orderBy: [{ _creationTime: "asc" }],
        where: { parentMessageId: parent?._id ?? BRANCH_ROOT, threadId },
    })) as { page: Row[] };
    const children = parent ? explicit.filter((row) => isBefore(parent, row)) : explicit;
    const next = await rowAfter(context, threadId, parent);

    if (next && children.every((row) => row._id !== next._id) && (await explicitParentOf(context, threadId, next)) === undefined) {
        children.push(next);
    }

    return children.toSorted(compareBranchRows);
};

/**
 * Which of `parentIds` (`BRANCH_ROOT` for the top level) at least one row names as its parent: where a page of a path can have
 * alternatives beside the row it shows. One indexed read a chunk, of the rows a regenerate or an edit wrote and no others.
 */
export const parentsWithExplicitChildren = async (context: Reader, threadId: Id<"threads">, parentIds: ReadonlyArray<string>): Promise<Set<string>> => {
    const found = new Set<string>();

    for (let at = 0; at < parentIds.length; at += PARENT_IDS_PER_READ) {
        const { page } = (await context.db.messages.findMany({
            select: ["parentMessageId"],
            where: { parentMessageId: { in: parentIds.slice(at, at + PARENT_IDS_PER_READ) }, threadId },
        })) as { page: Pick<Row, "parentMessageId">[] };

        for (const { parentMessageId } of page) {
            if (parentMessageId) {
                found.add(parentMessageId);
            }
        }
    }

    return found;
};

/** The newest row of the thread in storage order. */
const newestRow = async (context: Reader, threadId: Id<"threads">): Promise<Row | null> =>
    (await context.db.messages.findFirst({ orderBy: [...STORAGE_ORDER_DESC], where: { threadId } })) as Row | null;

/** The steps {@link resolveLeafRow} follows down from a stored leaf that rows were added below. */
export const STALE_LEAF_MAX_STEPS = 50;

/**
 * The displayed leaf: the stored one, descended by latest child. The stored leaf advances as replies land on it
 * (`addMessagesHandler`), so the descent is normally zero steps. More than {@link STALE_LEAF_MAX_STEPS} rows below it are rows
 * written after it one by one, which end at the thread's newest row, so that row is read instead of following them. A leaf that is
 * gone is found from the top as a fork finds it ({@link LEAF_DESCENT_MAX_STEPS}); a thread too long for that opens at its newest
 * row rather than not at all.
 */
export const resolveLeafRow = async (context: Reader, threadId: Id<"threads">, storedLeafId: string): Promise<Row | null> => {
    const stored = await getThreadRow(context, threadId, storedLeafId);

    try {
        const found = await descendLeafMetered(context, threadId, stored, { maxSteps: stored ? STALE_LEAF_MAX_STEPS : LEAF_DESCENT_MAX_STEPS });

        // Without a meter the descent always ends at the leaf.
        return "leaf" in found ? found.leaf : null;
    } catch (error) {
        if (!isPathTooLong(error)) {
            throw error;
        }

        return await newestRow(context, threadId);
    }
};

/** The most steps `resolveLeafRowBounded` takes down from the top of a thread before it gives up (about 3 reads a step). */
export const LEAF_DESCENT_MAX_STEPS = 1000;

/** Explicit children `latestChildOf` looks at: only a row that does not come after its parent is skipped, so a few are plenty. */
const LATEST_CHILD_CANDIDATES = 4;

/** Thrown when a path is longer than a bounded read allows; callers that can answer "unknown" catch it with `isPathTooLong`. */
export const pathTooLongError = (): LunoraError => new LunoraError("PAYLOAD_TOO_LARGE", "This chat is too long to be forked or copied.");

export const isPathTooLong = (error: unknown): boolean => error instanceof LunoraError && error.code === "PAYLOAD_TOO_LARGE";

/**
 * The latest child of `parent` (the top level for `null`) — what `childrenOf(...).at(-1)` returns — read as the one explicit child
 * with the highest storage position plus the implicit next row, never all the siblings.
 */
const latestChildOf = async (context: Reader, threadId: Id<"threads">, parent: Row | null, meter?: ByteMeter): Promise<Row | null> => {
    const { page } = (await context.db.messages.findMany({
        limit: LATEST_CHILD_CANDIDATES,
        orderBy: [...STORAGE_ORDER_DESC],
        // A child never sits before its parent, so the range read leaves out the rows `childrenOf` would drop afterwards.
        where: parent ? { order: { gte: parent.order }, parentMessageId: parent._id, threadId } : { parentMessageId: BRANCH_ROOT, threadId },
    })) as { page: Row[] };

    charge(meter, page);

    const explicit = parent ? page.find((row) => isBefore(parent, row)) : page[0];
    const next = await rowAfter(context, threadId, parent);

    // A row the candidates read is not charged again as the next row.
    charge(meter, next && page.every((row) => row._id !== next._id) ? [next] : []);

    const implicit = next && next._id !== explicit?._id && (await explicitParentOf(context, threadId, next, meter)) === undefined ? next : undefined;

    return (
        [explicit, implicit]
            .filter((row): row is Row => row !== undefined)
            .toSorted(compareBranchRows)
            .at(-1) ?? null
    );
};

/**
 * `resolveLeafRow` for a copy: the same displayed leaf, read a bounded amount at a time. A stored leaf that exists is descended by
 * latest child; one that no longer exists is not answered by loading the whole thread, but found from the top
 * as `resolveActivePath` finds it. Either way a step is one read of the explicit children (at most `LATEST_CHILD_CANDIDATES`), one
 * `rowAfter` and one parent check, so sibling replies and inactive branches are never read, and at most `maxSteps` steps are taken;
 * a longer descent throws `pathTooLongError`.
 *
 * With a `meter` the whole descent is also bounded by the stored bytes it reads, across every step: the stored leaf row and each row a
 * step reads are charged to it, and a descent that has spent it throws `pathTooLongError` instead of reading on. A caller that answers
 * in ONE query cannot hand `resume` to a next read, and the step ceiling bounds the count of reads, not their bytes: rows reach 2 MB,
 * so a chain of them passes a transaction's read limit long before 1000 steps. Without a `meter` only the step ceiling applies. The
 * other readers of the leaf (switch, handoff, context reset) use their own resolver, which this does not touch.
 */
export const resolveLeafRowBounded = async (
    context: Reader,
    threadId: Id<"threads">,
    storedLeafId: string,
    maxSteps: number = LEAF_DESCENT_MAX_STEPS,
    meter?: ByteMeter,
): Promise<Row | null> => {
    // A stored leaf is descended from by the same bounded step as the walk from the top, never by reading every sibling reply
    // under each row on the way down. A gone leaf starts from the top of the thread.
    const from = await getThreadRow(context, threadId, storedLeafId);

    charge(meter, from ? [from] : []);

    const found = await descendLeafMetered(context, threadId, from, { maxSteps, meter });

    // The budget is spent before the leaf was found: a single query cannot continue from `resume`, so the chat is too long for it.
    if ("resume" in found) {
        throw pathTooLongError();
    }

    // Without a meter the descent always ends at the leaf.
    return found.leaf;
};

/** Where a metered descent ended: at the leaf, or at `resume`, the row the next read continues from, `steps` steps in. */
export type LeafDescent = { leaf: Row | null } | { resume: Row; steps: number };

/**
 * The descent of `resolveLeafRowBounded` from `from` (the thread's top for `null`), read within a byte budget as well as the step
 * ceiling. A step reads a few rows (the explicit-child candidates, `rowAfter`, a parent check), at most about six, and each is charged to
 * `meter`; the budget is checked between steps, so a read never starts a step once it is spent, and the descent returns `resume`, the row
 * it stopped at, with the steps taken. A further read continues from there (`steps` carried over, so `maxSteps` stays a total across
 * reads) and finds the same leaf: no row is skipped, since a step only moves to a row it has fully read. Without a `meter` the descent
 * always ends at the leaf. The caller charges `from`, which it read.
 */
export const descendLeafMetered = async (
    context: Reader,
    threadId: Id<"threads">,
    from: Row | null,
    options: { maxSteps?: number; meter?: ByteMeter; steps?: number },
): Promise<LeafDescent> => {
    const { maxSteps = LEAF_DESCENT_MAX_STEPS, meter } = options;
    let current = from;
    let steps = options.steps ?? 0;

    for (;;) {
        // The budget is spent: hand the row over for the next read. A descent from the top (`null`) has read nothing yet and goes on.
        if (current !== null && meter !== undefined && meter.used >= meter.limit) {
            return { resume: current, steps };
        }

        const next: Row | null = await latestChildOf(context, threadId, current, meter);

        if (!next) {
            return { leaf: current };
        }

        if (steps >= maxSteps) {
            throw pathTooLongError();
        }

        current = next;
        steps += 1;
    }
};

/**
 * Walks up from `from` (inclusive), newest first, for at most `limit` rows,
 * stopping before `stopAtId` or before the first row whose `order` is below
 * `stopBelowOrder` (orders never rise going up a path). `next` is where a
 * further walk would resume — the parent of the last row returned — or `null`
 * past the top.
 *
 * With a `meter` the walk is bounded by the stored bytes it reads as well as by `limit`: a read takes only as many rows as could not
 * pass the meter's limit even at the 2 MB row maximum, and once the meter is spent the walk ends early with `next` the first row it
 * did not return, so a further walk from `next` skips nothing.
 */
export const walkPath = async (
    context: Reader,
    threadId: Id<"threads">,
    from: Row,
    options: { limit: number; meter?: ByteMeter; stopAtId?: string; stopBelowOrder?: number },
): Promise<{ next: Row | null; rows: Row[] }> => {
    const { meter } = options;
    const rows: Row[] = [];
    // Rows before `current` in storage order, newest first: its implicit
    // ancestors, as long as no explicit parent jumps elsewhere.
    let before: Row[] = [];
    let current: Row | null = from;

    charge(meter, [from]);

    while (current && rows.length < options.limit && current._id !== options.stopAtId && current.order >= (options.stopBelowOrder ?? -Infinity)) {
        // Past the budget the walk returns what it has: `current` is already read, and is where the next page starts.
        if (meter !== undefined && rows.length > 0 && meter.used >= meter.limit) {
            break;
        }

        rows.push(current);

        // `explicitParentOf` charges the row it read, a forward one that it ignores included, so a valid parent is charged
        // here once and not again when it becomes `current`.
        const explicit = await explicitParentOf(context, threadId, current, meter);

        if (explicit !== undefined) {
            current = explicit;
            before = [];
            continue;
        }

        if (before.length === 0) {
            before = await rowsBefore(context, threadId, current, batchWithin(meter, Math.min(Math.max(options.limit - rows.length, 1), MAX_BATCH)));
            charge(meter, before);
        }

        current = before.shift() ?? null;
    }

    return { next: current, rows };
};

/** The last `limit` rows of the thread's active path, newest first. */
export const loadActivePathTail = async (context: Reader, threadId: Id<"threads">, storedLeafId: string, limit: number): Promise<Row[]> => {
    const leaf = await resolveLeafRow(context, threadId, storedLeafId);

    if (!leaf) {
        return [];
    }

    const { rows } = await walkPath(context, threadId, leaf, { limit });

    return rows;
};

/** The rows a context window counts: what the newest `rows` of a thread's list are filtered down to (`agent/client/search.ts`). */
export interface ContextWindow {
    excludeToolMessages?: boolean;
    /** Successful rows the window holds. */
    rows: number;
}

/**
 * The ids an agent may read as history when generating for `prompt`, top first, as far back as `window` reaches: its caller
 * keeps the newest `window.rows` successful rows of the thread that are on this path, and none of those can sit above the
 * `window.rows`-th successful row of the path itself.
 *
 * Always the prompt's ancestors. A USER prompt stops there: anything already
 * hanging off it is a sibling reply the user asked to replace. Any other
 * prompt (a tool result resumed after approval) also keeps the reply it is
 * continuing — the latest chain below it.
 */
export const contextPathIds = async (context: Reader, threadId: Id<"threads">, prompt: Row, window: ContextWindow): Promise<string[]> => {
    const newestFirst: string[] = [];
    let cursor: Row | null = prompt;
    let counted = 0;

    while (cursor && counted < window.rows && newestFirst.length < CONTEXT_WALK_ROWS) {
        const { next, rows }: { next: Row | null; rows: Row[] } = await walkPath(context, threadId, cursor, {
            limit: Math.min(window.rows - counted, MAX_BATCH),
        });

        newestFirst.push(...rows.map((row) => row._id as string));
        counted += rows.filter((row) => row.status === "success" && !(window.excludeToolMessages === true && row.tool)).length;
        cursor = next;
    }

    const ids = newestFirst.toReversed();

    if ((prompt.message as { role?: string } | undefined)?.role === "user") {
        return ids;
    }

    // The window ends with the prompt's own turn, so the chain below it is followed no further than that.
    let below: Row | null = await latestChildOf(context, threadId, prompt);

    for (let step = 0; below && below.order <= prompt.order && step < LEAF_DESCENT_MAX_STEPS; step += 1) {
        ids.push(below._id);
        below = await latestChildOf(context, threadId, below);
    }

    return ids;
};

/**
 * Which of `candidates` sit on the thread's displayed path. The walk starts at
 * the leaf and ends at the oldest candidate, so it costs what lies between the
 * two rather than the whole thread. `limit` caps it; for a candidate past the cap,
 * `beyond` says what the caller gets: off the path, on it, or a `pathTooLongError`.
 */
export const candidatesOnActivePath = async (
    context: Reader,
    threadId: Id<"threads">,
    storedLeafId: string,
    candidates: ReadonlyArray<{ _id: string; order: number }>,
    { beyond = "off", limit = ACTIVE_PATH_WALK_ROWS }: { beyond?: "off" | "on" | "throw"; limit?: number } = {},
): Promise<Set<string>> => {
    const leaf = candidates.length > 0 ? await resolveLeafRow(context, threadId, storedLeafId) : null;

    if (!leaf) {
        return new Set();
    }

    const oldest = Math.min(...candidates.map((row) => row.order));
    const { next, rows } = await walkPath(context, threadId, leaf, { limit, stopBelowOrder: oldest });
    const walked = new Set(rows.map((row) => row._id as string));
    // The row the walk stopped before, when the cap ended it: candidates at or above it were not looked at.
    const unread = next && next.order >= oldest ? next : undefined;

    if (unread && beyond === "throw") {
        throw pathTooLongError();
    }

    return new Set(candidates.filter((row) => walked.has(row._id) || (beyond === "on" && unread && row.order <= unread.order)).map((row) => row._id));
};
