import { describe, expect, it } from "vitest";

import { PAGE_NOTE_BATCH_LIMITS } from "../../../../web/src/features/chat/core/utils/page-budget";
import { PAGE_ADDRESS_LIMIT, PAGE_NOTE_SPOT_LIMITS, PAGE_TITLE_LIMIT, pageNoteLabel } from "../../../../web/src/features/chat/core/utils/page-note";
import { PAGE_NOTE_LIMITS } from "./notes";
import { labelOf, SPOT_LIMITS } from "./spot";

// The site re-checks what the desktop app hands over, against limits it writes down itself: a limit raised on one side alone makes every hand-over end in
// "The app could not take the notes". These tests hold the two lists together.
describe("the notes the desktop app hands over, and what the site takes", () => {
    it("share the bound of every word of a place and of its page", () => {
        const { address, title, ...spot } = SPOT_LIMITS;

        expect(PAGE_NOTE_SPOT_LIMITS).toEqual(spot);
        expect(PAGE_ADDRESS_LIMIT).toBe(address);
        expect(PAGE_TITLE_LIMIT).toBe(title);
    });

    it("share the number of notes and the length of one", () => {
        expect(PAGE_NOTE_BATCH_LIMITS.notes).toBe(PAGE_NOTE_LIMITS.notes);
        expect(PAGE_NOTE_BATCH_LIMITS.note).toBe(PAGE_NOTE_LIMITS.note);
    });

    it("word a place the same, a long name cut included", () => {
        const spot = { classes: "", id: "", name: "n".repeat(100), path: "", role: "button", tag: "button", testId: "", text: "" };
        const site = { ...spot, height: 1, kind: "element" as const, width: 1 };

        expect(pageNoteLabel(site)).toBe(labelOf(spot));
        expect(pageNoteLabel({ ...site, name: "", text: "Total", role: "generic", tag: "div" })).toBe(labelOf({ ...spot, name: "", role: "generic", tag: "div", text: "Total" }));
    });
});
