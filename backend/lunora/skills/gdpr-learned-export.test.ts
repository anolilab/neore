/**
 * The export's learned procedures (`skills/gdpr.ts#storeLearnedSkillsExport`): stored under the run's prefix as one object, so
 * at their caps they never pass through a workflow step's result or the export file step's dispatch body.
 */
import { describe, expect, it } from "vitest";

import { browserExportPrefix } from "../browser/export-pages";
import { LEARNED_SKILLS_EXPORT_MAX_BYTES, learnedSkillsExportKey, storeLearnedSkillsExport } from "./gdpr";
import { LEARNED_LIMITS, scrubLearnedText } from "./learned";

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

describe("the stored section's size", () => {
    it("holds every procedure the caps allow at their longest fields, in characters JSON writes longest", () => {
        // A character of four UTF-8 bytes in every place (one code point, two UTF-16 units), after the scrub, at every field's
        // limit: the worst a row can be.
        const field = (max: number): string => scrubLearnedText("\u{1F680}".repeat(max), max) ?? "";
        const row = {
            _creationTime: 1,
            _id: "x".repeat(32),
            createdAt: 1,
            lastUsedAt: 1,
            source: { at: 1, messageId: "m".repeat(32), threadId: "t".repeat(32) },
            status: "archived",
            steps: field(LEARNED_LIMITS.steps),
            title: field(LEARNED_LIMITS.title),
            updatedAt: 1,
            useCount: 1,
            userId: "u".repeat(32),
            version: 1,
            whenToUse: field(LEARNED_LIMITS.whenToUse),
        };
        const rows = Array.from({ length: LEARNED_LIMITS.activePerUser + LEARNED_LIMITS.archivedPerUser }, (_, index) => {
            return { ...row, version: index };
        });

        expect(new TextEncoder().encode(JSON.stringify(rows)).length).toBeLessThan(LEARNED_SKILLS_EXPORT_MAX_BYTES);
    });

    it("never stores a control character or a lone surrogate, which JSON would write in six bytes", () => {
        expect(scrubLearnedText("Run\u{1}\u{1} the tests\n\tthen push", 200)).toBe("Run the tests\n\tthen push");

        const lone = scrubLearnedText("Run the tests \u{D800} then push", 200) ?? "";

        expect(lone.isWellFormed()).toBe(true);
        expect(JSON.stringify(lone)).not.toContain(String.raw`\u`);
    });
});
