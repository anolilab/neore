/**
 * The export's team notes (`project-notes/export.ts#storeProjectNotesExport`): stored under the run's prefix as one object, so
 * a person's retired notes, which no cap on active rows bounds, never pass through a workflow step's result or the export file
 * step's dispatch body.
 */
import { describe, expect, it } from "vitest";

import { browserExportPrefix } from "../browser/export-pages";
import { storeProjectNotesExport } from "./export";
import { projectNotesExportKey } from "./limits";

type Handler = { handler: (ctx: unknown, args: unknown) => Promise<unknown> };

const USER = "user-writer";
const RUN = "request-1:instance-1";
const KEY = projectNotesExportKey(browserExportPrefix(USER, RUN));

/** A context whose run-stopped checks answer `stops` in turn and whose notes come as `pages`, a page a query. */
const contextOf = (stops: boolean[], pages: unknown[][]) => {
    const objects = new Map<string, string>();
    const checks = [...stops];
    let read = 0;
    const ctx = {
        runQuery: async (_reference: unknown, args: Record<string, unknown>) => {
            if ("runKey" in args) {
                return checks.shift();
            }

            const page = pages[read] ?? [];

            read += 1;

            return { continueCursor: read < pages.length ? `cursor-${String(read)}` : null, isDone: read >= pages.length, page };
        },
        storage: {
            delete: async (key: string) => objects.delete(key),
            store: async (key: string, blob: Blob) => {
                objects.set(key, await blob.text());
            },
        },
    };

    return { ctx, objects, reads: () => read };
};

const store = async (ctx: unknown, key = KEY) => await (storeProjectNotesExport as unknown as Handler).handler(ctx, { key, runKey: RUN, userId: USER });

describe("storeProjectNotesExport", () => {
    it("reads every page and stores them as one object, handing back only that it did", async () => {
        const { ctx, objects, reads } = contextOf([false, false], [[{ title: "One" }, { title: "Two" }], [{ title: "Three" }]]);

        await expect(store(ctx)).resolves.toStrictEqual({ stored: true });
        expect(reads()).toBe(2);
        expect(JSON.parse(objects.get(KEY)!)).toStrictEqual([{ title: "One" }, { title: "Two" }, { title: "Three" }]);
    });

    it("holds more than one workflow step's result can carry, in one object", async () => {
        // 1,100 notes at their 1,000-byte bodies: past a megabyte before their fields.
        const page = (index: number) =>
            Array.from({ length: 50 }, (_, row) => {
                return { body: "x".repeat(1000), title: `n${String(index * 50 + row)}` };
            });
        const { ctx, objects } = contextOf(
            [false, false],
            Array.from({ length: 22 }, (_, index) => page(index)),
        );

        await expect(store(ctx)).resolves.toStrictEqual({ stored: true });
        expect(objects.get(KEY)!.length).toBeGreaterThan(1024 * 1024);
        expect(JSON.parse(objects.get(KEY)!)).toHaveLength(1100);
    });

    it("stores nothing for a person who wrote none", async () => {
        const { ctx, objects } = contextOf([false], [[]]);

        await expect(store(ctx)).resolves.toStrictEqual({ stored: false });
        expect([...objects.keys()]).toStrictEqual([]);
    });

    it("deletes its object again when the run stopped during the write", async () => {
        const { ctx, objects } = contextOf([false, true], [[{ title: "One" }]]);

        await expect(store(ctx)).rejects.toThrow("The export has stopped");
        expect([...objects.keys()]).toStrictEqual([]);
    });

    it("refuses a key outside the user's own export prefix, before it reads or stores anything", async () => {
        const { ctx, objects, reads } = contextOf([false, false], [[{ title: "One" }]]);

        await expect(store(ctx, projectNotesExportKey(browserExportPrefix("user-other", RUN)))).rejects.toThrow("own export prefix");
        expect(reads()).toBe(0);
        expect([...objects.keys()]).toStrictEqual([]);
    });
});
