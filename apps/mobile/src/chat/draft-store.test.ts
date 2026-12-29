import { describe, expect, it } from "vitest";

import { createDraftStore } from "./draft-store";

describe("whether the person typed all of the message box", () => {
    it("is so for their own words, and for nothing the app put in", () => {
        const typed = createDraftStore();
        const filled = createDraftStore();
        const putBack = createDraftStore();

        typed.set("my own words");
        filled.fill("Plan a trip", "suggestion");
        putBack.put("saved before the app was closed");

        expect([typed, filled, putBack, createDraftStore("shared", "shellLink")].map((draft) => draft.isTyped())).toStrictEqual([true, false, false, false]);
    });

    it("does not come back when the box is emptied by hand and undone, though the mark goes, and does with a send", () => {
        const draft = createDraftStore("shared", "shellLink");

        draft.set("");
        draft.set("shared");
        expect(draft.draftFrom()).toBeUndefined();
        expect(draft.isTyped()).toBe(false);

        // What was typed after a sent message may still stand beside words that were not.
        draft.restart("and more");
        expect(draft.isTyped()).toBe(false);

        draft.restart("");
        draft.set("my own words");
        expect(draft.isTyped()).toBe(true);
    });
});
