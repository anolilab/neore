import { describe, expect, it } from "vitest";

import { HOST_PERMISSION_KEY_PREFIX, isSupersededByRead } from "./read-suppression";

describe("isSupersededByRead", () => {
    it("is true for a read host permission row", () => {
        expect(isSupersededByRead({ dedupeKey: `${HOST_PERMISSION_KEY_PREFIX}s1:3`, readAt: 10 })).toBe(true);
    });

    it("is false for an unread host permission row", () => {
        expect(isSupersededByRead({ dedupeKey: `${HOST_PERMISSION_KEY_PREFIX}s1:3`, readAt: undefined })).toBe(false);
    });

    it("is false for every other row, read or not", () => {
        expect(isSupersededByRead({ dedupeKey: "task:t1:2", readAt: 10 })).toBe(false);
        expect(isSupersededByRead({ dedupeKey: undefined, readAt: 10 })).toBe(false);
    });
});
