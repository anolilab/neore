/**
 * The export's learned procedures (`skills/gdpr.ts#storeLearnedSkillsExport`): stored under the run's prefix as one object, so
 * at their caps they never pass through a workflow step's result or the export file step's dispatch body.
 */
import { describe, expect, it } from "vitest";

import { browserExportPrefix } from "../browser/export-pages";
import { learnedSkillsExportKey, storeLearnedSkillsExport } from "./gdpr";

type Handler = { handler: (ctx: unknown, args: unknown) => Promise<unknown> };

const USER = "user-reader";
const RUN = "request-1:instance-1";
const KEY = learnedSkillsExportKey(browserExportPrefix(USER, RUN));

/** A context whose run-stopped checks answer `stops` in turn and whose collection answers `rows`. */
const contextOf = (stops: boolean[], rows: unknown[]) => {
    const objects = new Map<string, string>();
    const checks = [...stops];
    const ctx = {
        runQuery: async (_reference: unknown, args: Record<string, unknown>) => ("runKey" in args ? checks.shift() : rows),
        storage: {
            delete: async (key: string) => objects.delete(key),
            store: async (key: string, blob: Blob) => {
                objects.set(key, await blob.text());
            },
        },
    };

    return { ctx, objects };
};

const store = async (ctx: unknown, key = KEY) => await (storeLearnedSkillsExport as unknown as Handler).handler(ctx, { key, runKey: RUN, userId: USER });

describe("storeLearnedSkillsExport", () => {
    it("stores every procedure as one object and hands back only that it did", async () => {
        const rows = [{ title: "Release" }, { title: "Rotate" }];
        const { ctx, objects } = contextOf([false, false], rows);

        await expect(store(ctx)).resolves.toStrictEqual({ stored: true });
        expect(JSON.parse(objects.get(KEY)!)).toStrictEqual(rows);
    });

    it("stores nothing for a user with no procedures", async () => {
        const { ctx, objects } = contextOf([false], []);

        await expect(store(ctx)).resolves.toStrictEqual({ stored: false });
        expect([...objects.keys()]).toStrictEqual([]);
    });

    it("deletes its object again when the run stopped during the write", async () => {
        const { ctx, objects } = contextOf([false, true], [{ title: "Release" }]);

        await expect(store(ctx)).rejects.toThrow("The export has stopped");
        expect([...objects.keys()]).toStrictEqual([]);
    });

    it("refuses a key outside the user's own export prefix, before it reads or stores anything", async () => {
        const { ctx, objects } = contextOf([false, false], [{ title: "Release" }]);

        await expect(store(ctx, learnedSkillsExportKey(browserExportPrefix("user-other", RUN)))).rejects.toThrow("own export prefix");
        expect([...objects.keys()]).toStrictEqual([]);
    });
});
