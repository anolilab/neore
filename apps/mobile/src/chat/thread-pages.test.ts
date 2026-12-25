import { describe, expect, it, vi } from "vitest";

import type { ThreadPage } from "@/offline/thread-list";
import type { ThreadRow } from "@/offline/types";

import { readPagesUntilListed } from "./thread-pages";
import { isListed } from "./thread-removals";

const row = (id: string, status: ThreadRow["status"] = "idle"): ThreadRow => {
    return { id, status, syncedAt: 1, title: id, updatedAt: 1 };
};

const page = (rows: ThreadRow[], continueCursor: string, isDone = false): ThreadPage => {
    return { continueCursor, isDone, lockedIds: new Set(), rows };
};

/** A fake server: the pages in order, asked for by the cursor the one before it gave. */
const server = (pages: Record<string, ThreadPage>) => vi.fn(async (cursor: string | null) => pages[cursor ?? "first"] as ThreadPage);

describe(readPagesUntilListed, () => {
    it("reads on past pages made only of archived chats, until one shows a chat", async () => {
        const fetchPage = server({
            c1: page([row("b", "archived")], "c2"),
            c2: page([row("c")], "c3"),
            c3: page([row("d")], "c4"),
            first: page([row("a", "archived")], "c1"),
        });
        const show = vi.fn();

        await readPagesUntilListed({ cursor: null, fetchPage, isCurrent: () => true, isShown: isListed, maxPages: 5, show });

        expect(fetchPage.mock.calls.map(([cursor]) => cursor)).toStrictEqual([null, "c1", "c2"]);
        expect(show).toHaveBeenCalledTimes(3);
    });

    it("stops after the pages it may read when every one is archived", async () => {
        const fetchPage = server({
            c1: page([row("b", "archived")], "c2"),
            c2: page([row("c", "archived")], "c3"),
            first: page([row("a", "archived")], "c1"),
        });

        await readPagesUntilListed({ cursor: null, fetchPage, isCurrent: () => true, isShown: isListed, maxPages: 2, show: vi.fn() });

        expect(fetchPage).toHaveBeenCalledTimes(2);
    });

    it("stops at the end of the list", async () => {
        const fetchPage = server({ first: page([row("a", "archived")], "c1", true) });

        await readPagesUntilListed({ cursor: null, fetchPage, isCurrent: () => true, isShown: isListed, maxPages: 5, show: vi.fn() });

        expect(fetchPage).toHaveBeenCalledTimes(1);
    });

    it("stops once the list was read again meanwhile", async () => {
        const fetchPage = server({ c1: page([row("b")], "c2"), first: page([row("a", "archived")], "c1") });

        await readPagesUntilListed({ cursor: null, fetchPage, isCurrent: () => false, isShown: isListed, maxPages: 5, show: vi.fn() });

        expect(fetchPage).toHaveBeenCalledTimes(1);
    });
});
