import { describe, expect, it } from "vitest";

import {
    admitWithinCap,
    ARCHIVE_SKIP_CODES,
    COLLECTION_NAME_MAX_LENGTH,
    COLLECTION_REFUSAL_CODES,
    hasDuplicateCollectionName,
    joinRefusal,
    normalizeCollectionName,
    validateCollectionName,
} from "./logic";

describe("collection names", () => {
    it("collapses whitespace and trims", () => {
        expect(normalizeCollectionName("  Q4   release \n")).toBe("Q4 release");
    });

    it("refuses an empty name and one past the limit, and accepts the limit itself", () => {
        expect(validateCollectionName("")).toBeDefined();
        expect(validateCollectionName("x".repeat(COLLECTION_NAME_MAX_LENGTH + 1))).toBeDefined();
        expect(validateCollectionName("x".repeat(COLLECTION_NAME_MAX_LENGTH))).toBeUndefined();
    });

    it("finds a duplicate ignoring case, and ignores the collection being renamed", () => {
        const existing = [
            { _id: "a", name: "Release" },
            { _id: "b", name: "Backend" },
        ];

        expect(hasDuplicateCollectionName("RELEASE", existing)).toBe(true);
        expect(hasDuplicateCollectionName("release", existing, "a")).toBe(false);
        expect(hasDuplicateCollectionName("Frontend", existing)).toBe(false);
    });
});

describe("codes", () => {
    it("keeps the refusal and skip codes a fixed list (the web words each one)", () => {
        expect(COLLECTION_REFUSAL_CODES).toEqual(["cap", "gone", "not_root", "stateless", "temporary"]);
        expect(ARCHIVE_SKIP_CODES).toEqual(["gone", "already_archived", "locked", "running", "waiting", "guest_link"]);
    });
});

describe("joinRefusal", () => {
    const own = { userId: "me" };

    it("lets a lasting root chat of the caller join", () => {
        expect(joinRefusal(own, "me", false)).toBeUndefined();
    });

    it("answers a missing, trashed or foreign chat the same way", () => {
        expect(joinRefusal(null, "me", false)).toBe("gone");
        expect(joinRefusal({ ...own, deleted: true }, "me", false)).toBe("gone");
        expect(joinRefusal({ userId: "someone-else" }, "me", false)).toBe("gone");
        expect(joinRefusal({}, "me", false)).toBe("gone");
    });

    it("refuses a temporary, a stateless and a non-root chat, each with its own code", () => {
        expect(joinRefusal({ ...own, isTemporary: true }, "me", false)).toBe("temporary");
        expect(joinRefusal({ ...own, statelessMode: true }, "me", false)).toBe("stateless");
        expect(joinRefusal(own, "me", true)).toBe("not_root");
    });
});

describe("admitWithinCap", () => {
    it("admits up to the cap and refuses the rest, in the order named", () => {
        const members = new Set(Array.from({ length: 23 }, (_, index) => `m${index}`));
        const { admitted, overCap } = admitWithinCap(members, ["a", "b", "c", "d"]);

        expect(admitted).toEqual(["a", "b"]);
        expect(overCap).toEqual(["c", "d"]);
    });

    it("counts a chat already in the collection as admitted without taking room", () => {
        const members = new Set(Array.from({ length: 25 }, (_, index) => `m${index}`));
        const { admitted, overCap } = admitWithinCap(members, ["m3", "new"]);

        expect(admitted).toEqual(["m3"]);
        expect(overCap).toEqual(["new"]);
    });

    it("takes room for a chat named twice only once", () => {
        const { admitted } = admitWithinCap(new Set(), ["a", "a"], 1);

        expect(admitted).toEqual(["a", "a"]);
    });
});
