/**
 * One page of the sharing history, newest first, read from one or several indexes at once.
 *
 * A person's own view has no single index: they are the actor, the subject or the owner. Each source is read on its own index with
 * the same order `(at, _id)` descending and the same bound, the pages are merged, and the page's last row is the next bound. A row
 * named by two sources is kept once. Because every source starts strictly after the bound in one total order, no row is repeated and
 * none is skipped, however many share an `at`.
 */
import { LunoraError } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

export const HISTORY_PAGE = 50;

type Reader = Pick<QueryCtx, "db">["db"];

export type HistoryRow = Doc<"sharingEvents">;

interface Bound {
    at: number;
    id: string;
}

const CURSOR_SEPARATOR = ":";

const encodeCursor = (row: HistoryRow): string => `${row.at}${CURSOR_SEPARATOR}${row._id}`;

const decodeCursor = (cursor: string): Bound => {
    const split = cursor.indexOf(CURSOR_SEPARATOR);
    const at = Number(cursor.slice(0, split));
    const id = cursor.slice(split + 1);

    if (split < 1 || !Number.isFinite(at) || id.length === 0) {
        throw new LunoraError("BAD_REQUEST", "Invalid cursor");
    }

    return { at, id };
};

const newestFirst = (a: HistoryRow, b: HistoryRow): number => {
    if (a.at !== b.at) {
        return b.at - a.at;
    }

    if (a._id === b._id) {
        return 0;
    }

    return a._id < b._id ? 1 : -1;
};

/**
 * The rows that match ANY of `sources` and ALL of `filters`, newest first. `db` decides who may see them: the guarded `ctx.db` for a
 * person's own views, so the table's policy still applies, and `systemDb` only for a view whose role the caller has already proven.
 */
export const readHistoryPage = async (
    db: Reader,
    { cursor, filters, limit, sources }: { cursor: string | null; filters: ReadonlyArray<object>; limit: number; sources: ReadonlyArray<object> },
): Promise<{ continueCursor: string | null; rows: HistoryRow[] }> => {
    const bound = cursor === null ? undefined : decodeCursor(cursor);
    const after = bound === undefined ? [] : [{ OR: [{ at: { lt: bound.at } }, { _id: { lt: bound.id }, at: bound.at }] }];
    const pages = await Promise.all(
        sources.map(async (source) => {
            const { page } = await db.sharingEvents.findMany({
                consistency: "primary",
                // One past the page, so an answer can say whether there is more.
                limit: limit + 1,
                orderBy: [{ at: "desc" }, { _id: "desc" }],
                where: { AND: [source, ...filters, ...after] } as never,
            });

            return page;
        }),
    );
    const merged = [...new Map(pages.flat().map((row) => [row._id, row])).values()].toSorted(newestFirst);
    const rows = merged.slice(0, limit);
    const last = rows.at(-1);

    return { continueCursor: merged.length > limit && last !== undefined ? encodeCursor(last) : null, rows };
};
