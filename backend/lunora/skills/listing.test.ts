import { describe, expect, it } from "vitest";

import type { SkillsPage } from "./listing";
import { idGroups, isSkillOn, MAX_LISTED_SKILLS, readSkillPages, SKILLS_PAGE } from "./listing";

const pagesOf = (sizes: number[]) => {
    const cursors: (string | undefined)[] = [];
    const readPage = async (cursor: string | undefined): Promise<SkillsPage<number>> => {
        cursors.push(cursor);

        const index = cursors.length - 1;
        const size = sizes[index] ?? 0;
        const isDone = index === sizes.length - 1;

        return { continueCursor: isDone ? null : `after-${index}`, isDone, rows: Array.from({ length: size }, (_, row) => index * SKILLS_PAGE + row) };
    };

    return { cursors, readPage };
};

describe("readSkillPages", () => {
    it("reads every page of an account with more skills than one page holds", async () => {
        const { cursors, readPage } = pagesOf([SKILLS_PAGE, SKILLS_PAGE, 30]);

        const rows = await readSkillPages(readPage);

        expect(rows).toHaveLength(SKILLS_PAGE * 2 + 30);
        expect(cursors).toEqual([undefined, "after-0", "after-1"]);
    });

    it("stops at the ceiling and lists no more than it", async () => {
        const { readPage } = pagesOf([SKILLS_PAGE, SKILLS_PAGE, SKILLS_PAGE, SKILLS_PAGE, SKILLS_PAGE, SKILLS_PAGE]);

        const rows = await readSkillPages(readPage);

        expect(rows).toHaveLength(MAX_LISTED_SKILLS);
    });

    it("stops when a page has no cursor to continue from", async () => {
        const rows = await readSkillPages(async () => {
            return { continueCursor: null, isDone: false, rows: [1, 2] };
        });

        expect(rows).toEqual([1, 2]);
    });
});

describe("idGroups", () => {
    it("splits installed skill ids into groups one read takes, so none past the first page are dropped", () => {
        const ids = Array.from({ length: SKILLS_PAGE + 5 }, (_, index) => index);

        expect(idGroups(ids).map((group) => group.length)).toEqual([SKILLS_PAGE, 5]);
    });

    it("keeps no more ids than the ceiling", () => {
        const ids = Array.from({ length: MAX_LISTED_SKILLS + 50 }, (_, index) => index);

        expect(idGroups(ids).flat()).toHaveLength(MAX_LISTED_SKILLS);
    });
});

describe("isSkillOn", () => {
    it("is on only for a row switched on: a skill with no row is off, as the chat run leaves it out", () => {
        expect(isSkillOn(true)).toBe(true);
        expect(isSkillOn(false)).toBe(false);
        expect(isSkillOn(undefined)).toBe(false);
    });
});
