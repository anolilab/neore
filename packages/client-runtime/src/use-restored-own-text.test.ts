import { describe, expect, it, vi } from "vitest";

import { RESTORE_BATCH } from "./restore-own-text";
import { restoreInBatches } from "./use-restored-own-text";

describe(restoreInBatches, () => {
    it("asks in batches no larger than the action takes, and pairs each answer with its text", async () => {
        const restore = vi.fn(async (texts: string[]) => texts.map((text) => `restored ${text}`));
        const texts = Array.from({ length: RESTORE_BATCH + 1 }, (_, index) => `t${String(index)}`);

        const answers = await restoreInBatches(restore, texts);

        expect(restore.mock.calls.map(([batch]) => batch.length)).toStrictEqual([RESTORE_BATCH, 1]);
        expect(answers.get("t0")).toBe("restored t0");
        expect(answers.get(`t${String(RESTORE_BATCH)}`)).toBe(`restored t${String(RESTORE_BATCH)}`);
    });

    it("leaves out the texts of a batch that failed, and keeps the others", async () => {
        const restore = vi.fn(async (texts: string[]) => {
            if (texts[0] === "t0") {
                throw new Error("offline");
            }

            return texts.map((text) => `restored ${text}`);
        });
        const texts = Array.from({ length: RESTORE_BATCH + 1 }, (_, index) => `t${String(index)}`);

        const answers = await restoreInBatches(restore, texts);

        expect(answers.has("t0")).toBe(false);
        expect(answers.get(`t${String(RESTORE_BATCH)}`)).toBe(`restored t${String(RESTORE_BATCH)}`);
    });
});
