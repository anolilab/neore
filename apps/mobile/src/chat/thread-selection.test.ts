import { describe, expect, it } from "vitest";

import { keepListed, NO_SELECTION, selectAll, toggleSelected, without } from "./thread-selection";

describe(toggleSelected, () => {
    it("picks a thread, and picks it off again", () => {
        const picked = toggleSelected(NO_SELECTION, "a");

        expect([...picked]).toStrictEqual(["a"]);
        expect(toggleSelected(picked, "a").size).toBe(0);
    });

    it("leaves the selection it was given untouched", () => {
        const picked = toggleSelected(NO_SELECTION, "a");

        toggleSelected(picked, "b");

        expect([...picked]).toStrictEqual(["a"]);
        expect(NO_SELECTION.size).toBe(0);
    });
});

describe(selectAll, () => {
    it("picks every listed thread once", () => {
        expect([...selectAll(["a", "b", "a"])]).toStrictEqual(["a", "b"]);
    });
});

describe(keepListed, () => {
    it("drops a picked thread the list no longer holds", () => {
        expect([...keepListed(selectAll(["a", "b", "c"]), ["a", "c"])]).toStrictEqual(["a", "c"]);
    });

    it("returns the same selection when nothing was dropped, so a refresh does not render again", () => {
        const picked = selectAll(["a", "b"]);

        expect(keepListed(picked, ["a", "b", "c"])).toBe(picked);
    });
});

describe(without, () => {
    it("removes the threads an action finished with and keeps the rest", () => {
        expect([...without(selectAll(["a", "b", "c"]), ["b"])]).toStrictEqual(["a", "c"]);
    });
});
