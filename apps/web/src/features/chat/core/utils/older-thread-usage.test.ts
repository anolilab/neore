import { describe, expect, it } from "vitest";

import { countOlderUsage, MAX_USAGE_PAGES } from "./older-thread-usage";

/** Rows newest first, one token each; a cursor is the index a page starts at. */
const reader = (rows: string[], pageSize: number) => {
    const calls: string[] = [];

    return {
        calls,
        readPage: async ({ cursor, stopAtMessageId }: { cursor: string; stopAtMessageId?: string }) => {
            calls.push(cursor);

            const start = Number(cursor);
            const listed = rows.slice(start, start + pageSize);
            const counted = stopAtMessageId === undefined ? -1 : listed.indexOf(stopAtMessageId);
            const page = counted === -1 ? listed : listed.slice(0, counted);

            return {
                cachedInputTokens: 0,
                continueCursor: String(start + pageSize),
                inputTokens: 0,
                isDone: counted !== -1 || start + pageSize >= rows.length,
                outputTokens: 0,
                reachedCounted: counted !== -1,
                reasoningTokens: 0,
                totalTokens: page.length,
                ...(page[0] !== undefined && { newestMessageId: page[0] }),
            };
        },
    };
};

const rowsFrom = (newest: number): string[] => Array.from({ length: newest }, (_, index) => `m${String(newest - index)}`);

describe(countOlderUsage, () => {
    it("adds only the rows that left the first page since the last count", async () => {
        const first = await countOlderUsage(reader(rowsFrom(50), 20).readPage, "0");

        expect(first).toMatchObject({ newestMessageId: "m50", totals: { totalTokens: 50 } });

        const later = reader(rowsFrom(53), 20);
        const second = await countOlderUsage(later.readPage, "0", first);

        expect(second).toMatchObject({ newestMessageId: "m53", totals: { totalTokens: 53 } });
        expect(later.calls).toHaveLength(1);
        // Nothing new: the count stands.
        const third = await countOlderUsage(reader(rowsFrom(53), 20).readPage, "0", second);

        expect(third).toStrictEqual(second);
    });

    it("counts again from the start when the row it counted last is gone", async () => {
        const first = await countOlderUsage(reader(rowsFrom(50), 20).readPage, "0");
        const withoutIt = rowsFrom(50).filter((id) => id !== "m50");

        expect(await countOlderUsage(reader(withoutIt, 20).readPage, "0", first)).toMatchObject({ newestMessageId: "m49", totals: { totalTokens: 49 } });
    });

    it("stops after its page limit in a very long chat", async () => {
        const long = reader(rowsFrom(10_000), 100);

        expect(await countOlderUsage(long.readPage, "0")).toMatchObject({ totals: { totalTokens: MAX_USAGE_PAGES * 100 } });
        expect(long.calls).toHaveLength(MAX_USAGE_PAGES);
    });
});
