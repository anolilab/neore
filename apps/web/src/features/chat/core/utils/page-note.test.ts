import { describe, expect, it } from "vitest";

import { nextPageNoteNumber, pageContextOf, pageNoteOf } from "./page-note";
import { longestPageNote, samplePageNote } from "./page-note.test-kit";

const holding = (...notes: ReturnType<typeof samplePageNote>[]) =>
    notes.map((pageNote) => {
        return { pageNote };
    });

describe("the page context of a draft's notes", () => {
    it("is one paragraph for each note, in the order of their numbers, under the first note's page", () => {
        const context = pageContextOf([...holding(samplePageNote(2, { name: "Total" }), samplePageNote(1)), {}]);

        expect(context).toMatchObject({ title: "Cart", url: "https://shop.example/cart" });
        expect(context?.text.split("\n\n")).toEqual([
            "Picture 1 (page-note-1.jpg), on https://shop.example/cart: button “Place order”, button#order.btn.primary, data-testid place-order, path main > button#order, 120×40 px",
            expect.stringContaining("Picture 2 (page-note-2.jpg)"),
        ]);
    });

    it("is absent without a note, so a removed picture takes its words along", () => {
        expect(pageContextOf([{}])).toBeUndefined();
        expect(pageContextOf(undefined)).toBeUndefined();
    });

    it("stays under the backend's cap with ten notes at every limit, and with more", () => {
        const ten = Array.from({ length: 10 }, (_, index) => longestPageNote(index + 1));
        const twenty = Array.from({ length: 20 }, (_, index) => longestPageNote(index + 1));

        for (const notes of [ten, twenty]) {
            const { text } = pageContextOf(holding(...notes)) ?? { text: "" };

            expect(text.length).toBeLessThanOrEqual(32_000);
            expect(text).toContain(`Picture ${String(notes.length)} (page-note-${String(notes.length)}.jpg)`);
        }
    });

    it("numbers on from the highest note of the draft", () => {
        expect(nextPageNoteNumber([])).toBe(1);
        const draft = [...holding(samplePageNote(3), samplePageNote(1)), {}];

        expect(nextPageNoteNumber(draft)).toBe(4);
    });
});

describe("a note read back", () => {
    it("keeps only what a note holds", () => {
        const stored = { ...samplePageNote(1), extra: "x", spot: { ...samplePageNote(1).spot, value: "secret" } };

        expect(pageNoteOf(stored)).toEqual(samplePageNote(1));
    });

    it("refuses a word over its bound, an address that is not a web page and a number that is none", () => {
        for (const value of [
            undefined,
            samplePageNote(0),
            { ...samplePageNote(1), page: { address: "file:///etc/passwd", title: "" } },
            samplePageNote(1, { name: "a".repeat(121) }),
            samplePageNote(1, { text: "a".repeat(201) }),
            samplePageNote(1, { kind: "window" as never }),
            samplePageNote(1, { width: NaN }),
        ]) {
            expect(pageNoteOf(value), JSON.stringify(value)).toBeUndefined();
        }
    });
});
