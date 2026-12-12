import { describe, expect, it } from "vitest";

import type { ThreadRow } from "@/offline/types";

import { isListed, markRemoved, splitRemoved } from "./thread-removals";

const row = (id: string, syncedAt: number, status: ThreadRow["status"] = "idle"): ThreadRow => {
    return { id, status, syncedAt, title: id, updatedAt: 0 };
};

describe(splitRemoved, () => {
    const removedAt = new Map([["gone", 100]]);

    it("drops a chat removed after the read started, and names it so its saved copy can go", () => {
        const { removed, shown } = splitRemoved([row("gone", 99), row("kept", 99)], removedAt);

        expect(shown.map((thread) => thread.id)).toStrictEqual(["kept"]);
        expect(removed).toStrictEqual(["gone"]);
    });

    it("keeps a chat whose read started at or after the removal, as the server had already dropped it or brought it back", () => {
        expect(splitRemoved([row("gone", 100)], removedAt).shown).toHaveLength(1);
        expect(splitRemoved([row("gone", 101)], removedAt).shown).toHaveLength(1);
        expect(splitRemoved([row("gone", 101)], removedAt).removed).toStrictEqual([]);
    });

    it("shows every row when nothing was removed", () => {
        expect(splitRemoved([row("a", 1), row("b", 2)], new Map()).shown).toHaveLength(2);
    });
});

describe(isListed, () => {
    it("holds back archived chats only", () => {
        expect(isListed(row("a", 1, "archived"))).toBe(false);
        expect(isListed(row("a", 1))).toBe(true);
    });
});

describe(markRemoved, () => {
    it("stamps every chat with the time of the removal", () => {
        const removedAt = new Map<string, number>();
        const before = Date.now();

        markRemoved(removedAt, ["a", "b"]);

        expect([...removedAt].map(([id]) => id)).toStrictEqual(["a", "b"]);
        expect(removedAt.get("a")).toBeGreaterThanOrEqual(before);
        expect(removedAt.get("b")).toBe(removedAt.get("a"));
    });
});
