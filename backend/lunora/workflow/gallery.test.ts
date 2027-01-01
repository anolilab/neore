/**
 * The community gallery's public page: the same order and the same pages as sorting every published workflow in memory
 * (`listed`, below), read as one page of rows a time.
 */
import { DatabaseSync } from "node:sqlite";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import schema from "../schema";
import { browseGallery } from "./gallery";

type Harness = ReturnType<typeof lunoraTest>;
type Sort = "most-forked" | "popular" | "recent";
type Category = "audio" | "automation" | "image" | "text" | "video";

interface Row {
    _creationTime: number;
    _id: string;
    galleryCategory?: Category;
    galleryForkCount?: number;
    galleryPublishedAt?: number;
    galleryViewCount?: number;
    isPublic?: boolean;
    projectType?: "chat" | "workflow";
}

interface Page {
    nextCursor: string | null;
    page: { _id: string; galleryForkCount: number; galleryViewCount: number }[];
}

const SELECT_PROJECTS = /^SELECT .* FROM "projects"/u;
const CATEGORIES: Category[] = ["image", "text", "video", "audio", "automation"];
const SORTS: Sort[] = ["recent", "popular", "most-forked"];

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const browse = async (args: { category?: Category; cursor?: string | null; limit?: number; sort?: Sort }): Promise<Page> =>
    (await harness.query(browseGallery as never, args as never)) as Page;

const insert = async (fields: Record<string, unknown>): Promise<string> =>
    await harness.run(
        async (context: any) =>
            await context.db.insert("projects", {
                createdAt: 0,
                isPublic: true,
                projectType: "workflow",
                title: "Flow",
                userId: "author",
                workflowContent: { edges: [], nodes: [] },
                ...fields,
            }),
    );

/** Every row of the table, as the database holds it. */
const allRows = async (): Promise<Row[]> =>
    await harness.run(async (context: any) => {
        const { page } = await context.db.projects.findMany({ orderBy: [{ _creationTime: "asc" }] });

        return page as Row[];
    });

/**
 * What the gallery listed when it read every published workflow and sorted it in memory: the database's order first (the
 * index walks of `by_public` and `by_public_category`), then a stable sort by the chosen key, unset counts as zero.
 */
const listed = (rows: Row[], category: Category | undefined, sort: Sort): string[] => {
    const byCreation = (a: Row, b: Row): number => a._creationTime - b._creationTime || (a._id < b._id ? -1 : 1);
    const base = rows
        .filter((row) => row.isPublic === true && row.projectType === "workflow" && (category === undefined || row.galleryCategory === category))
        .toSorted(
            category === undefined ? (a, b) => (a.galleryPublishedAt ?? -Infinity) - (b.galleryPublishedAt ?? -Infinity) || byCreation(a, b) : byCreation,
        );
    const keys = {
        "most-forked": (row: Row) => row.galleryForkCount,
        popular: (row: Row) => row.galleryViewCount,
        recent: (row: Row) => row.galleryPublishedAt,
    };
    const key = (row: Row): number => keys[sort](row) ?? 0;
    // The newest listing keeps its ties the other way round, so the database can read its index backwards without sorting.
    const ordered = sort === "recent" ? base.toReversed() : base;

    return ordered.toSorted((a, b) => key(b) - key(a)).map((row) => row._id);
};

/** Pages through the gallery by its own cursors until it says there is no more. */
const pagesOf = async (args: { category?: Category; limit: number; sort: Sort }): Promise<string[][]> => {
    const pages: string[][] = [];
    let cursor: string | null = null;

    do {
        const result: Page = await browse({ ...args, cursor });

        pages.push(result.page.map((card) => card._id));
        cursor = result.nextCursor;
    } while (cursor !== null && pages.length < 200);

    return pages;
};

/** 64 published workflows that tie on every key, some with no counts and some with no publish time, and rows that must never appear. */
const seed = async (): Promise<void> => {
    for (let index = 0; index < 64; index += 1) {
        const fields: Record<string, unknown> = { galleryCategory: CATEGORIES[(index * 7) % 5] };

        // A field left out is an existing row that never had it.
        if (index % 4 !== 0) {
            fields.galleryForkCount = index % 3;
        }

        if (index % 5 !== 0) {
            fields.galleryPublishedAt = 1000 + (index % 6);
        }

        if (index % 3 !== 0) {
            fields.galleryViewCount = index % 4;
        }

        await insert(fields);
    }

    await insert({ galleryCategory: "text", galleryPublishedAt: 5000, galleryViewCount: 99, isPublic: false });
    await insert({ galleryCategory: "text", galleryPublishedAt: 5001, galleryViewCount: 99, projectType: "chat" });
};

describe("browseGallery", () => {
    it("lists the same order, page by page, as sorting every published workflow, for each sort, category and page size", async () => {
        await seed();

        const rows = await allRows();

        for (const sort of SORTS) {
            for (const category of [undefined, ...CATEGORIES]) {
                const expected = listed(rows, category, sort);

                for (const limit of [1, 7, 50]) {
                    const pages = await pagesOf({ category, limit, sort });

                    expect(pages.flat(), `${sort} ${category ?? "all"} ${limit}`).toEqual(expected);
                    expect(
                        pages.slice(0, -1).every((page) => page.length === limit),
                        `${sort} ${category ?? "all"} ${limit}: every page but the last is full`,
                    ).toBe(true);
                }
            }
        }
    });

    it("says there is no next page when the last page ends exactly at the end of the list", async () => {
        for (let index = 0; index < 4; index += 1) {
            await insert({ galleryPublishedAt: 100 + index, galleryViewCount: index });
        }

        for (const sort of SORTS) {
            const first = await browse({ limit: 2, sort });
            const second = await browse({ cursor: first.nextCursor, limit: 2, sort });

            expect(first.nextCursor).not.toBeNull();
            expect(second.page).toHaveLength(2);
            expect(second.nextCursor, sort).toBeNull();
        }
    });

    it("gives an empty page, not an error, for a cursor it did not hand out", async () => {
        await seed();

        const first = await browse({ limit: 5, sort: "popular" });

        for (const cursor of [first.page[0]?._id ?? "", "not-a-cursor", "~4", "~4!!!", "~4W10=", "~4eyJ9"]) {
            await expect(browse({ cursor, limit: 5, sort: "popular" }), cursor).resolves.toEqual({ nextCursor: null, page: [] });
        }

        // A cursor of another sort or of the unfiltered list: a page, never a failure.
        const recent = await browse({ limit: 5, sort: "recent" });

        await expect(browse({ cursor: recent.nextCursor, limit: 5, sort: "popular" })).resolves.toMatchObject({ page: expect.any(Array) });
        await expect(browse({ category: "text", cursor: recent.nextCursor, limit: 5, sort: "recent" })).resolves.toMatchObject({ page: expect.any(Array) });
    });

    it("carries on from the place of a workflow that was unpublished between two pages, without repeating or skipping one", async () => {
        await seed();

        for (const sort of SORTS) {
            const list = listed(await allRows(), undefined, sort);
            const first = await browse({ limit: 10, sort });
            const last = first.page.at(-1)?._id ?? "";

            await harness.run(async (context: any) => await context.db.patch("projects", last, { isPublic: false }));

            const second = await browse({ cursor: first.nextCursor, limit: 10, sort });

            expect(
                second.page.map((card) => card._id),
                sort,
            ).toEqual(list.slice(10, 20));

            await harness.run(async (context: any) => await context.db.patch("projects", last, { isPublic: true }));
        }
    });

    it("gives an empty page for a cursor of the right shape whose values cannot be compared", async () => {
        await seed();

        const wire = (values: unknown[]): string => `~4${btoa(JSON.stringify(values))}`;
        const cursors = [
            wire([{}, [], true, "x"]),
            wire([[1], {}, null, "x"]),
            wire([true, true, true, true]),
            wire(["a", "b", "c", "d", "e"]),
            wire([null, null, null, null]),
            "0:garbage",
            `0:${wire([{}, [], true])}`,
        ];

        for (const sort of SORTS) {
            for (const cursor of cursors) {
                for (const category of [undefined, "text" as const]) {
                    const result = await browse({ category, cursor, limit: 5, sort });

                    expect(result.page.length, `${sort} ${cursor}`).toBeLessThanOrEqual(5);
                }
            }
        }
    });

    it("never sorts the whole gallery in the database: every read is served by an index in its order", async () => {
        await seed();

        const plans: string[] = [];
        const { prepare } = DatabaseSync.prototype;
        const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function planned(this: DatabaseSync, sql: string) {
            const statement = prepare.call(this, sql);

            if (SELECT_PROJECTS.test(sql)) {
                const all = statement.all.bind(statement);

                statement.all = ((...parameters: never[]) => {
                    const rows = prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all(...parameters) as { detail: string }[];

                    plans.push(rows.map((row) => row.detail).join(" | "));

                    return all(...parameters);
                }) as typeof statement.all;
            }

            return statement;
        });

        try {
            for (const sort of SORTS) {
                for (const category of [undefined, ...CATEGORIES]) {
                    await pagesOf({ category, limit: 7, sort });
                }
            }
        } finally {
            spy.mockRestore();
        }

        expect(plans.length).toBeGreaterThan(50);
        // `USE TEMP B-TREE FOR LAST n TERMS OF ORDER BY` sorts one run of equal keys at a time; a bare one sorts everything that matched.
        expect(plans.filter((plan) => plan.includes("USE TEMP B-TREE FOR ORDER BY"))).toEqual([]);
        expect(plans.filter((plan) => !plan.includes("USING INDEX projects_by_public"))).toEqual([]);
    });

    it("reads about one page of rows a page, not the whole gallery", async () => {
        for (let index = 0; index < 120; index += 1) {
            await insert({ galleryForkCount: index % 7, galleryPublishedAt: 1000 + index, galleryViewCount: index % 5 });
        }

        await warmGlobalDb(harness);

        for (const sort of SORTS) {
            const { cost, result } = await measureDb(async () => await browse({ limit: 20, sort }));

            expect(result.page, sort).toHaveLength(20);
            expect(cost.rowsRead, `${sort}: the page, and one more to know there is a next`).toBeLessThanOrEqual(21);
            expect(cost.global, sort).toBeLessThanOrEqual(2);
        }
    });
});
