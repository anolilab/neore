import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx as QueryContext } from "../_generated/server";
import type { BranchTree } from "./branch-tree";
import { BRANCH_ROOT, buildBranchTree, compareBranchRows, resolveActivePath } from "./branch-tree";

/**
 * In-thread branching over the DB: the tree of `branch-tree.ts`, read
 * incrementally. Plain read helpers — the procedures are in `branches.ts`.
 *
 * Everything walks through two indexes — the storage order (implicit parents,
 * one batched range read per straight run) and `by_threadId_parentMessageId`
 * (explicit children) — so its cost scales with what it returns, not with the
 * thread. `loadBranchTree` reads every row instead, and is only for a stored
 * leaf that no longer exists (a copy uses `resolveLeafRowBounded`).
 */

type Row = Doc<"messages">;
type Reader = Pick<QueryContext, "db">;

const MAX_BATCH = 100;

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

export const loadBranchTree = async (context: Reader, threadId: Id<"threads">): Promise<{ rows: Row[]; tree: BranchTree }> => {
    const rows = await context.db
        .query("messages")
        .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
        .collect();

    return { rows, tree: buildBranchTree(rows) };
};

const isBefore = (a: Row, b: Row): boolean => compareBranchRows(a, b) < 0;

/*
 * A page boundary is a cursor on the whole storage position `(order, stepOrder, _creationTime, _id)`, never on `(order, stepOrder)`
 * alone: a chat import gives consecutive replies the same `order` and `stepOrder`, and a cursor that skips every row sharing the
 * position it stopped at drops the rest of the group. `_creationTime` then `_id` is the tie-break the index itself reads in, so the
 * rows come back in the order a cursor read of the index (`loadActivePath`, the copy) gives them. No new index: the existing one is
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
const explicitParentOf = async (context: Reader, threadId: Id<"threads">, row: Row): Promise<Row | null | undefined> => {
    const id = row.parentMessageId;

    if (!id) {
        return undefined;
    }

    if (id === BRANCH_ROOT) {
        return null;
    }

    const parent = await getThreadRow(context, threadId, id);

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

/** Follows the latest child down from `row` to a leaf. */
export const descendFrom = async (context: Reader, threadId: Id<"threads">, row: Row): Promise<Row> => {
    let current = row;

    for (;;) {
        const children = await childrenOf(context, threadId, current);
        const latest = children.at(-1);

        if (!latest) {
            return current;
        }

        current = latest;
    }
};

/**
 * The displayed leaf: the stored one, descended by latest child. The stored
 * leaf advances as replies land on it (`addMessagesHandler`), so the descent
 * is normally zero steps. A deleted leaf falls back to the whole tree.
 */
export const resolveLeafRow = async (context: Reader, threadId: Id<"threads">, storedLeafId: string): Promise<Row | null> => {
    const stored = await getThreadRow(context, threadId, storedLeafId);

    if (stored) {
        return await descendFrom(context, threadId, stored);
    }

    const { tree } = await loadBranchTree(context, threadId);
    const leafId = resolveActivePath(tree, storedLeafId).at(-1);

    return leafId ? await getThreadRow(context, threadId, leafId) : null;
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
const latestChildOf = async (context: Reader, threadId: Id<"threads">, parent: Row | null): Promise<Row | null> => {
    const { page } = (await context.db.messages.findMany({
        limit: LATEST_CHILD_CANDIDATES,
        orderBy: [...STORAGE_ORDER_DESC],
        // A child never sits before its parent, so the range read leaves out the rows `childrenOf` would drop afterwards.
        where: parent ? { order: { gte: parent.order }, parentMessageId: parent._id, threadId } : { parentMessageId: BRANCH_ROOT, threadId },
    })) as { page: Row[] };
    const explicit = parent ? page.find((row) => isBefore(parent, row)) : page[0];
    const next = await rowAfter(context, threadId, parent);
    const implicit = next && next._id !== explicit?._id && (await explicitParentOf(context, threadId, next)) === undefined ? next : undefined;

    return (
        [explicit, implicit]
            .filter((row): row is Row => row !== undefined)
            .toSorted(compareBranchRows)
            .at(-1) ?? null
    );
};

/**
 * `resolveLeafRow` for a copy: the same displayed leaf, read a bounded amount at a time. A stored leaf that exists is descended by
 * latest child (`descendFrom`'s answer); one that no longer exists is not answered by loading the whole thread, but found from the top
 * as `resolveActivePath` finds it. Either way a step is one read of the explicit children (at most `LATEST_CHILD_CANDIDATES`), one
 * `rowAfter` and one parent check, so sibling replies and inactive branches are never read, and at most `maxSteps` steps are taken;
 * a longer descent throws `pathTooLongError`.
 */
export const resolveLeafRowBounded = async (
    context: Reader,
    threadId: Id<"threads">,
    storedLeafId: string,
    maxSteps: number = LEAF_DESCENT_MAX_STEPS,
): Promise<Row | null> => {
    // A stored leaf is descended from by the same bounded step as the walk from the top: `descendFrom` would read every sibling reply
    // under each row on the way down. A gone leaf starts from the top of the thread.
    let current: Row | null = await getThreadRow(context, threadId, storedLeafId);

    for (let steps = 0; ; steps += 1) {
        const next: Row | null = await latestChildOf(context, threadId, current);

        if (!next) {
            return current;
        }

        if (steps >= maxSteps) {
            throw pathTooLongError();
        }

        current = next;
    }
};

/**
 * Walks up from `from` (inclusive), newest first, for at most `limit` rows,
 * stopping before `stopAtId` or before the first row whose `order` is below
 * `stopBelowOrder` (orders never rise going up a path). `next` is where a
 * further walk would resume — the parent of the last row returned — or `null`
 * past the top.
 */
export const walkPath = async (
    context: Reader,
    threadId: Id<"threads">,
    from: Row,
    options: { limit: number; stopAtId?: string; stopBelowOrder?: number },
): Promise<{ next: Row | null; rows: Row[] }> => {
    const rows: Row[] = [];
    // Rows before `current` in storage order, newest first: its implicit
    // ancestors, as long as no explicit parent jumps elsewhere.
    let before: Row[] = [];
    let current: Row | null = from;

    while (current && rows.length < options.limit && current._id !== options.stopAtId && current.order >= (options.stopBelowOrder ?? -Infinity)) {
        rows.push(current);

        const explicit = await explicitParentOf(context, threadId, current);

        if (explicit !== undefined) {
            current = explicit;
            before = [];
            continue;
        }

        if (before.length === 0) {
            before = await rowsBefore(context, threadId, current, Math.min(Math.max(options.limit - rows.length, 1), MAX_BATCH));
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

/**
 * The ids an agent may read as history when generating for `prompt`, top first.
 *
 * Always the prompt's ancestors. A USER prompt stops there: anything already
 * hanging off it is a sibling reply the user asked to replace. Any other
 * prompt (a tool result resumed after approval) also keeps the reply it is
 * continuing — the latest chain below it.
 */
export const contextPathIds = async (context: Reader, threadId: Id<"threads">, prompt: Row): Promise<string[]> => {
    const { rows: ancestors } = await walkPath(context, threadId, prompt, { limit: Infinity });
    const ids = ancestors.toReversed().map((row) => row._id as string);

    if ((prompt.message as { role?: string } | undefined)?.role === "user") {
        return ids;
    }

    const leaf = await descendFrom(context, threadId, prompt);
    const { rows: continuation } = await walkPath(context, threadId, leaf, { limit: Infinity, stopAtId: prompt._id });

    return [...ids, ...continuation.toReversed().map((row) => row._id as string)];
};

/** The whole displayed path, top first: every row for a thread that never branched. */
export const loadActivePath = async (context: Reader, threadId: Id<"threads">, storedLeafId: string | null | undefined): Promise<Row[]> => {
    if (storedLeafId) {
        const tail = await loadActivePathTail(context, threadId, storedLeafId, Infinity);

        return tail.toReversed();
    }

    return await context.db
        .query("messages")
        .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
        .collect();
};

/**
 * Which of `candidates` sit on the thread's displayed path. The walk starts at
 * the leaf and ends at the oldest candidate, so it costs what lies between the
 * two rather than the whole thread; `limit` caps it, and a candidate past the
 * cap reads as off the path.
 */
export const candidatesOnActivePath = async (
    context: Reader,
    threadId: Id<"threads">,
    storedLeafId: string,
    candidates: ReadonlyArray<{ _id: string; order: number }>,
    { limit = Infinity }: { limit?: number } = {},
): Promise<Set<string>> => {
    const leaf = candidates.length > 0 ? await resolveLeafRow(context, threadId, storedLeafId) : null;

    if (!leaf) {
        return new Set();
    }

    const wanted = new Set(candidates.map((row) => row._id));
    const { rows } = await walkPath(context, threadId, leaf, {
        limit,
        stopBelowOrder: Math.min(...candidates.map((row) => row.order)),
    });

    return new Set(rows.map((row) => row._id as string).filter((id) => wanted.has(id)));
};
