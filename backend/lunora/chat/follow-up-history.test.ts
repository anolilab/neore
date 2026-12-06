/**
 * The reader behind `readHistory`, on its own: it spends one byte budget on every row it fetches, whichever row satisfies it, and on the
 * extra row each paginated query reads beyond its page.
 */
import { describe, expect, it } from "vitest";

import { approxRowBytes } from "../admin/shard-footprint-logic";
import type { Doc } from "../_generated/dataModel";
import { readNewest } from "./follow-up-history";

const BIG_BUDGET = 16 * 1024 * 1024;

const row = (id: string, characters: number): Doc<"messages"> =>
    ({
        _creationTime: 1,
        _id: id,
        message: { content: "x".repeat(characters), role: "user" },
        order: 1,
        status: "success",
        stepOrder: 0,
        threadId: "t",
        tool: false,
    }) as never;

const manyRows = (count: number, characters: number) => Array.from({ length: count }, (_, index) => row(`r${String(index)}`, characters));
const bytesOf = (rows: ReadonlyArray<Doc<"messages">>): number => rows.reduce((sum, each) => sum + approxRowBytes(each), 0);

/**
 * A query source that pages as the database does and meters as Lunora does: it honours the page size asked for, in cursor order, and
 * reads one more row than it returns to find out whether another page follows. `state` is what the database would have metered.
 */
const pager = (rows: Doc<"messages">[]) => {
    const state = { asked: [] as number[], bytes: 0, queries: 0 };
    const readPage = async (cursor: string | null, pageSize: number) => {
        const start = cursor === null ? 0 : Number(cursor);
        const page = rows.slice(start, start + pageSize);
        const probe = rows[start + pageSize];

        state.queries += 1;
        state.asked.push(pageSize);
        state.bytes += bytesOf(page) + (probe === undefined ? 0 : approxRowBytes(probe));

        return { continueCursor: String(start + pageSize), isDone: start + pageSize >= rows.length, page };
    };

    return { readPage, state };
};

describe(readNewest, () => {
    it("charges every row of a page, though the first satisfies the read", async () => {
        const rows = [row("a", 10), row("b", 5000), row("c", 5000)];
        const { readPage, state } = pager(rows);
        const meter = { limit: BIG_BUDGET, used: 0 };

        await expect(readNewest(meter, 10, readPage, (found) => found._id === "a")).resolves.toHaveLength(1);
        // One query, asked for more than one row: the page held all three, and all three were charged.
        expect(state.queries).toBe(1);
        expect(state.asked[0]).toBeGreaterThan(1);
        expect(meter.used).toBe(bytesOf(rows));
    });

    it("answers nothing when a whole page passes the budget, though the row that satisfies the read is the first and small", async () => {
        // A budget that asks for several rows a page: the page holds the small row and a large one, which together pass it.
        const rows = [row("a", 10), row("b", 8_500_000), row("c", 10)];
        const { readPage, state } = pager(rows);

        await expect(readNewest({ limit: 8 * 1024 * 1024, used: 0 }, 10, readPage, (found) => found._id === "a")).resolves.toBeUndefined();
        expect(state.asked[0]).toBeGreaterThan(1);
    });

    it("answers a read that ends exactly at the budget, extra rows included, and not one byte past it", async () => {
        const rows = [row("a", 100), row("b", 100)];
        // One row a page at this budget: the second query's first row is the first query's extra row, charged once more.
        const total = bytesOf(rows) + approxRowBytes(rows[1]!);

        await expect(readNewest({ limit: total, used: 0 }, 10, pager(rows).readPage)).resolves.toHaveLength(2);
        await expect(readNewest({ limit: total - 1, used: 0 }, 10, pager(rows).readPage)).resolves.toBeUndefined();
    });

    it("does not count a row it does not take toward the rows it wants, but charges it", async () => {
        const rows = [row("a", 100), row("b", 100), row("c", 100)];
        const { readPage, state } = pager(rows);
        const meter = { limit: 100_000, used: 0 };
        const taken = await readNewest(meter, 2, readPage, undefined, (found) => found._id !== "a");

        // One row a page at this budget: it is the reader that goes on to the third row, because the first was skipped.
        expect(state.queries).toBe(3);
        expect(taken?.map((each) => each._id)).toEqual(["b", "c"]);
        // The three rows, and the extra row of the first two queries (the second and third rows, read again as the next page's first).
        expect(meter.used).toBe(bytesOf(rows) + approxRowBytes(rows[1]!) + approxRowBytes(rows[2]!));
    });

    describe("the row each paginated query reads beyond its page", () => {
        it("is covered by the meter for every query the read issued, however many pages it took", async () => {
            const { readPage, state } = pager(manyRows(40, 20_000));
            const meter = { limit: BIG_BUDGET, used: 0 };

            // 30 of 40 wanted: the read stops with rows left, so its last query's own extra row is one it never sees.
            await expect(readNewest(meter, 30, readPage)).resolves.toHaveLength(30);
            expect(state.queries).toBeGreaterThan(1);
            expect(meter.used).toBeGreaterThanOrEqual(state.bytes);
        });

        it("is covered when the read runs to the end of the rows too", async () => {
            const { readPage, state } = pager(manyRows(12, 300_000));
            const meter = { limit: BIG_BUDGET, used: 0 };

            await expect(readNewest(meter, 100, readPage)).resolves.toHaveLength(12);
            expect(state.queries).toBeGreaterThan(1);
            expect(meter.used).toBeGreaterThanOrEqual(state.bytes);
        });

        it("refuses a history that fits the budget only when those extra rows are not counted", async () => {
            const rows = manyRows(4, 1_000_000);
            const { readPage, state } = pager(rows);
            // The four rows alone are inside this limit; what the database metered, with its extra rows, is not.
            const meter = { limit: bytesOf(rows) + 500_000, used: 0 };

            await expect(readNewest(meter, 100, readPage)).resolves.toBeUndefined();
            expect(state.bytes).toBeGreaterThan(meter.limit);
        });

        it("still reads an ordinary history, which is a handful of small rows", async () => {
            const { readPage } = pager(manyRows(100, 500));

            await expect(readNewest({ limit: BIG_BUDGET, used: 0 }, 100, readPage)).resolves.toHaveLength(100);
        });
    });
});
