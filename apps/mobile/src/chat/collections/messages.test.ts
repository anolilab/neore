import { describe, expect, it } from "vitest";

import type { ArchiveAllResult, FileResult } from "./actions";
import { describeArchive, describeFiled } from "./messages";
import { collectionText } from "./text";

const text = collectionText("en");

const filed = (overrides: Partial<FileResult> = {}): FileResult => {
    return { applied: [], failed: [], isLimited: false, refused: [], unsent: [], ...overrides };
};

describe(describeFiled, () => {
    it("says how many went in, and stays quiet about a removal that went through", () => {
        expect(describeFiled(filed({ applied: ["a", "b"] }), 2, false, text)).toBe("Added: 2 of 2");
        expect(describeFiled(filed({ applied: ["a", "b"] }), 2, true, text)).toBeUndefined();
    });

    it("gives the refusal's reason when no chat went in", () => {
        expect(describeFiled(filed({ refused: [{ code: "cap", threadId: "a" }] }), 1, false, text)).toBe(text.refusedCap);
    });

    it("says what is missing when only some went in", () => {
        const message = describeFiled(filed({ applied: ["a"], refused: [{ code: "temporary", threadId: "b" }] }), 2, false, text);

        expect(message).toBe(`Added: 1 of 2 ${text.refusedTemporary}`);
    });

    it("tells to wait when the request limit stopped it, and that a failed call changed nothing", () => {
        expect(describeFiled(filed({ failed: ["a"], isLimited: true }), 1, false, text)).toBe(text.rateLimited);
        expect(describeFiled(filed({ failed: ["a"] }), 1, false, text)).toBe(text.saveFailed);
    });
});

describe(describeArchive, () => {
    const result = (overrides: Partial<ArchiveAllResult>): ArchiveAllResult => {
        return { archived: [], batchAt: 1, skipped: [], ...overrides };
    };

    it("counts what was archived and what was left, with the reasons by count", () => {
        const message = describeArchive(
            result({
                archived: ["a", "b", "c"],
                skipped: [
                    { code: "running", threadId: "d" },
                    { code: "locked", threadId: "e" },
                    { code: "running", threadId: "f" },
                ],
            }),
            text,
        );

        expect(message).toBe("Archived: 3. Skipped: 3.\nstill running: 2, locked: 1");
    });

    it("does not count a chat that was already archived or gone as one the call left", () => {
        const message = describeArchive(
            result({
                archived: ["a"],
                skipped: [
                    { code: "already_archived", threadId: "b" },
                    { code: "gone", threadId: "c" },
                ],
            }),
            text,
        );

        expect(message).toBe("Archived: 1. Skipped: 0.");
    });
});
