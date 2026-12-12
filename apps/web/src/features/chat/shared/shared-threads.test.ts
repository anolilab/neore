import { describe, expect, it } from "vitest";

import type { SharedThreadPage } from "./shared-threads";
import { MAX_SHARED_PAGES, readAllPages } from "./shared-threads";

const row = (threadId: string) => {
    return { owner: { name: "Owner" }, ownerId: "o", permission: "read" as const, threadId, via: "invite" as const };
};

/** A list that answers each cursor with the page it was given, in order. */
const listOf =
    (pages: SharedThreadPage[]) =>
    async (_cursor: string | null): Promise<SharedThreadPage> => {
        const next = pages.shift();

        if (next === undefined) {
            throw new Error("read past the end");
        }

        return next;
    };

describe("readAllPages", () => {
    it("is complete when the list says it is done", async () => {
        const read = await readAllPages(
            listOf([
                { continueCursor: "c1", isDone: false, page: [row("a")] },
                { continueCursor: null, isDone: true, page: [row("b")] },
            ]),
        );

        expect(read).toStrictEqual({ incomplete: false, rows: [row("a"), row("b")] });
    });

    it("is incomplete when a page that is not the last has no cursor to go on from", async () => {
        const read = await readAllPages(listOf([{ continueCursor: null, isDone: false, page: [row("a")] }]));

        expect(read).toStrictEqual({ incomplete: true, rows: [row("a")] });
    });

    it("is incomplete when the cursor repeats before the list is done", async () => {
        const read = await readAllPages(
            listOf([
                { continueCursor: "c1", isDone: false, page: [row("a")] },
                { continueCursor: "c1", isDone: false, page: [row("b")] },
            ]),
        );

        expect(read).toStrictEqual({ incomplete: true, rows: [row("a"), row("b")] });
    });

    it("is incomplete at the page cap with more to read", async () => {
        let next = 0;
        const read = await readAllPages(async () => {
            next += 1;

            return { continueCursor: `c${next}`, isDone: false, page: [row(`t${next}`)] };
        });

        expect(read.incomplete).toBe(true);
        expect(read.rows).toHaveLength(MAX_SHARED_PAGES);
    });
});
