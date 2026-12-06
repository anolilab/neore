/**
 * The reader behind `readHistory`, on its own: it spends one byte budget on every row it fetches, whichever row satisfies it.
 */
import { describe, expect, it } from "vitest";

import { approxRowBytes } from "../admin/shard-footprint-logic";
import type { Doc } from "../_generated/dataModel";
import { readNewest } from "./follow-up-history";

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

const pageOf = (rows: Doc<"messages">[]) => async () => {
    return { continueCursor: null, isDone: true, page: rows };
};

describe(readNewest, () => {
    it("charges every row of a page, though the first satisfies the read", async () => {
        const rows = [row("a", 10), row("b", 5000), row("c", 5000)];
        const meter = { limit: 100_000, used: 0 };

        await expect(readNewest(meter, 10, pageOf(rows), (found) => found._id === "a")).resolves.toHaveLength(1);
        expect(meter.used).toBe(rows.reduce((sum, each) => sum + approxRowBytes(each), 0));
    });

    it("answers nothing when a whole page passes the budget, though the row that satisfies the read is the first and small", async () => {
        const rows = [row("a", 10), row("b", 5000), row("c", 5000)];

        await expect(readNewest({ limit: 6000, used: 0 }, 10, pageOf(rows), (found) => found._id === "a")).resolves.toBeUndefined();
    });

    it("answers a page that ends exactly at the budget, and not one byte past it", async () => {
        const rows = [row("a", 100), row("b", 100)];
        const total = rows.reduce((sum, each) => sum + approxRowBytes(each), 0);

        await expect(readNewest({ limit: total, used: 0 }, 10, pageOf(rows))).resolves.toHaveLength(2);
        await expect(readNewest({ limit: total - 1, used: 0 }, 10, pageOf(rows))).resolves.toBeUndefined();
    });

    it("does not count a row it does not take toward the rows it wants, but charges it", async () => {
        const rows = [row("a", 100), row("b", 100), row("c", 100)];
        const meter = { limit: 100_000, used: 0 };
        const taken = await readNewest(meter, 2, pageOf(rows), undefined, (found) => found._id !== "a");

        expect(taken?.map((each) => each._id)).toEqual(["b", "c"]);
        expect(meter.used).toBe(rows.reduce((sum, each) => sum + approxRowBytes(each), 0));
    });
});
