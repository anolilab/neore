import { describe, expect, it } from "vitest";

import type { MemberState } from "./thread-collection-status";
import { collectionStatusOf } from "./thread-collection-status";

describe(collectionStatusOf, () => {
    it("is none for a collection with no chats", () => {
        expect(collectionStatusOf([])).toBe("none");
    });

    it("takes the most urgent state, whatever the order", () => {
        const order: MemberState[] = ["needsYou", "failed", "working", "unread", "idle", "none"];

        for (const [index, state] of order.entries()) {
            const below = order.slice(index + 1);

            expect(collectionStatusOf([...below, state])).toBe(state);
            expect(collectionStatusOf([state, ...below.toReversed()])).toBe(state);
        }
    });

    it("keeps a quiet collection quiet", () => {
        expect(collectionStatusOf(["none", "none"])).toBe("none");
        expect(collectionStatusOf(["none", "idle"])).toBe("idle");
    });
});
