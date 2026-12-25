import { describe, expect, it } from "vitest";

import type { CollectionRow, ThreadRow } from "@/offline/types";

import type { ListItem } from "./list-items";
import { buildListItems, shownThreadIds } from "./list-items";

const NOW = 1000;

const thread = (id: string, updatedAt: number, overrides: Partial<ThreadRow> = {}): ThreadRow => {
    return { id, status: "finish", syncedAt: NOW, title: `Chat ${id}`, updatedAt, ...overrides };
};

const collection = (id: string, overrides: Partial<CollectionRow> = {}): CollectionRow => {
    return { color: "blue", id, name: `Collection ${id}`, syncedAt: NOW, updatedAt: 1, ...overrides };
};

const build = (threads: ThreadRow[], collections: CollectionRow[], overrides: { collapsed?: string[]; isSnoozedOpen?: boolean; showStatus?: boolean } = {}) =>
    buildListItems({ collapsed: new Set(overrides.collapsed), collections, isSnoozedOpen: overrides.isSnoozedOpen ?? false, now: NOW, showStatus: overrides.showStatus ?? true, threads });

const labelOf = (item: ListItem): string => {
    if (item.kind === "collection") {
        return `[${item.collection.id}]`;
    }

    if (item.kind === "snoozed") {
        return `(${String(item.count)} snoozed)`;
    }

    return item.kind === "thread" ? item.thread.id : item.key;
};

const shape = (items: ListItem[]) => items.map((item) => labelOf(item));

describe("buildListItems", () => {
    it("renders a chat once: inside its collection, and nowhere else", () => {
        const items = build([thread("a", 5, { collectionId: "c1" }), thread("b", 9), thread("c", 7, { collectionId: "c1" })], [collection("c1")]);

        expect(shape(items)).toEqual(["[c1]", "c", "a", "b"]);
        expect(items.filter((item) => item.kind === "thread")).toHaveLength(3);
    });

    it("folds the snoozed chats that are in no collection away, and unfolds them above the others", () => {
        const threads = [thread("a", 9), thread("b", 8, { snoozedUntil: NOW + 1 }), thread("c", 7, { snoozedUntil: NOW }), thread("d", 6, { collectionId: "c1", snoozedUntil: NOW + 1 })];

        const collections = [collection("c1")];
        const folded = build(threads, collections);
        const open = build(threads, collections, { isSnoozedOpen: true });

        expect(shape(folded)).toEqual(["[c1]", "d", "(1 snoozed)", "a", "c"]);
        expect(shape(open)).toEqual(["[c1]", "d", "(1 snoozed)", "b", "a", "c"]);
    });

    it("lists a chat whose collection is not known as a plain row", () => {
        const items = build([thread("a", 5, { collectionId: "gone" }), thread("b", 9)], [collection("c1")]);

        expect(shape(items)).toEqual(["[c1]", "a", "b"]);
    });

    it("puts pinned collections first, then the one with the newest member", () => {
        const items = build(
            [thread("a", 5, { collectionId: "c1" }), thread("b", 9, { collectionId: "c2" }), thread("c", 1, { collectionId: "c3" })],
            [collection("c1"), collection("c2"), collection("c3", { pinnedAt: 3 })],
        );

        expect(shape(items)).toEqual(["[c3]", "c", "[c2]", "b", "[c1]", "a"]);
    });

    it("sorts a snoozed member last and keeps archived members out of the rows but in the header", () => {
        const items = build(
            [
                thread("a", 9, { collectionId: "c1", snoozedUntil: NOW + 5 }),
                thread("b", 5, { collectionId: "c1" }),
                thread("z", 7, { collectionId: "c1", status: "archived" }),
            ],
            [collection("c1")],
        );
        const [header] = items;

        expect(shape(items)).toEqual(["[c1]", "b", "a"]);
        expect(header?.kind === "collection" && header.summary).toMatchObject({ archivedCount: 1, shownCount: 2 });
        expect(items.slice(1)).toMatchObject([
            { isMember: true, isSnoozed: false },
            { isMember: true, isSnoozed: true },
        ]);
    });

    it("keeps a header with no shown members when every member was archived", () => {
        const items = build([thread("a", 9, { collectionId: "c1", status: "archived" })], [collection("c1")]);
        const [header] = items;

        expect(shape(items)).toEqual(["[c1]"]);
        expect(header?.kind === "collection" && header.summary).toMatchObject({ archivedCount: 1, shownCount: 0, status: "none" });
    });

    it("leaves a collapsed collection's members out, and shows its urgent state in the header", () => {
        const items = build([thread("a", 5, { awaitingInput: "question", collectionId: "c1" })], [collection("c1")], { collapsed: ["c1"] });
        const [header] = items;

        expect(shape(items)).toEqual(["[c1]"]);
        expect(header?.kind === "collection" && [header.isCollapsed, header.summary.status, header.summary.waiting]).toEqual([true, "needsYou", 1]);
    });

    it("gives the header no status while the list is the saved copy", () => {
        const [header] = build([thread("a", 5, { awaitingInput: "question", collectionId: "c1" })], [collection("c1")], { showStatus: false });

        expect(header?.kind === "collection" && header.summary.status).toBeUndefined();
    });

    it("lists the chats on screen for select all: a folded collection's members are not among them", () => {
        const items = build([thread("a", 5, { collectionId: "c1" }), thread("b", 9)], [collection("c1")], { collapsed: ["c1"] });

        expect(shownThreadIds(items)).toEqual(["b"]);
    });

    it("drops archived chats that are in no collection", () => {
        const items = build([thread("a", 5, { status: "archived" }), thread("b", 4)], []);

        expect(shape(items)).toEqual(["b"]);
    });
});
