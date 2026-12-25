import { describe, expect, it } from "vitest";

import { countOrganizationArchivedChats, countOwnArchivedChats, MAX_SHOWN_TITLES } from "./archived-retention-preview";

describe("countOwnArchivedChats", () => {
    it("adds up every page of the archive, and lists only so many titles", async () => {
        const titles = Array.from({ length: 40 }, (_, index) => {
            return { threadId: String(index), title: `Chat ${String(index)}` };
        });
        const asked: (string | undefined)[] = [];
        const preview = await countOwnArchivedChats(async (cursor) => {
            asked.push(cursor);

            return { continueCursor: cursor === undefined ? "next" : null, count: 41, isDone: cursor !== undefined, locked: 1, titles };
        });

        expect(asked).toStrictEqual([undefined, "next"]);
        expect(preview).toMatchObject({ complete: true, count: 82, locked: 2 });
        expect(preview.titles).toHaveLength(MAX_SHOWN_TITLES);
    });

    it("gives no number when a page fails", async () => {
        await expect(
            countOwnArchivedChats(async (cursor) => {
                if (cursor !== undefined) {
                    throw new Error("offline");
                }

                return { continueCursor: "next", count: 1, isDone: false, locked: 0, titles: [] };
            }),
        ).rejects.toThrow("offline");
    });
});

describe("countOrganizationArchivedChats", () => {
    it("adds up the groups of members, and says when one was not counted whole", async () => {
        const preview = await countOrganizationArchivedChats(async (page) => {
            return { count: 5, incomplete: page === 1, ...(page < 2 && { nextPage: page + 1 }) };
        });

        expect(preview).toStrictEqual({ complete: false, count: 15, locked: 0, titles: [] });
    });
});
