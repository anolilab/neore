import { describe, expect, it, vi } from "vitest";

import type { SharedItem, SharedItemsPage } from "./shared-item";
import { groupShares, readSharedItems } from "./shared-item";

// The unit-test transform does not compile Lingui macros.
vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray) => strings.join("") };
});

const share = (kind: SharedItem["kind"], shareId: string, fields: Partial<SharedItem> = {}): SharedItem => {
    return { itemId: "item", kind, shareId, ...fields };
};

describe("the headings of the list", () => {
    it("put each share where the most people it reaches are, widest first, and the newest first", () => {
        const items = [
            share("page_invite", "i"),
            share("chat_person", "p1", { sharedAt: 1 }),
            share("chat_person", "p2", { sharedAt: 2 }),
            share("skill", "org", { audience: "organization" }),
            share("skill", "all", { audience: "anyone" }),
            share("chat_snapshot", "frozen", { audience: "organization" }),
            share("chat_organization", "o"),
            share("chat_guest_link", "g"),
        ];

        expect(groupShares(items).map(({ group, items: shares }) => [group, shares.map((item) => item.shareId)])).toStrictEqual([
            ["anyone", ["all", "g"]],
            ["organization", ["org", "frozen", "o"]],
            ["people", ["p2", "p1"]],
            ["invites", ["i"]],
        ]);
    });
});

describe("reading the list", () => {
    it("follows the cursor past an empty page, keeps each share once, and names the organizations", async () => {
        const pages: Record<string, SharedItemsPage> = {
            first: { continueCursor: "a", organizations: [{ id: "o1", name: "Acme" }], page: [share("chat_public", "1")] },
            // Nothing here still shares anything, and more follows.
            second: { continueCursor: "b", organizations: [], page: [] },
            third: { continueCursor: null, organizations: [], page: [share("chat_public", "1"), share("chat_public", "2")] },
        };
        const answers: Record<string, SharedItemsPage | undefined> = { a: pages.second, b: pages.third };
        const read = await readSharedItems(async (cursor) => (cursor === null ? pages.first! : answers[cursor]!));

        expect(read).toMatchObject({ isIncomplete: false, organizationNames: { o1: "Acme" } });
        expect(read.items.map((item) => item.shareId)).toStrictEqual(["1", "2"]);
    });

    it("says that it is not whole when the list does not end", async () => {
        const read = await readSharedItems(async () => {
            return { continueCursor: "again", organizations: [], page: [share("chat_public", "1")] };
        });

        expect(read.isIncomplete).toBe(true);
    });
});
