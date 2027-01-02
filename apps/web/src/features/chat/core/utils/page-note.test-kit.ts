import type { PageNote, PageNoteSpot } from "./page-note";
import { PAGE_ADDRESS_LIMIT, PAGE_NOTE_SPOT_LIMITS, PAGE_TITLE_LIMIT } from "./page-note";

const SPOT: PageNoteSpot = {
    classes: "btn primary",
    height: 40,
    id: "order",
    kind: "element",
    name: "Place order",
    path: "main > button#order",
    role: "button",
    tag: "button",
    testId: "place-order",
    text: "Place order",
    width: 120,
};

export const samplePageNote = (number: number, spot: Partial<PageNoteSpot> = {}): PageNote => {
    return { number, page: { address: "https://shop.example/cart", title: "Cart" }, spot: { ...SPOT, ...spot } };
};

/** A note with every word as long as it may be. */
export const longestPageNote = (number: number): PageNote => {
    const words = Object.fromEntries(Object.entries(PAGE_NOTE_SPOT_LIMITS).map(([key, limit]) => [key, "a".repeat(limit)])) as Record<
        keyof typeof PAGE_NOTE_SPOT_LIMITS,
        string
    >;
    const address = `https://shop.example/${"a".repeat(PAGE_ADDRESS_LIMIT)}`.slice(0, PAGE_ADDRESS_LIMIT);

    return {
        number,
        page: { address, title: "t".repeat(PAGE_TITLE_LIMIT) },
        spot: { ...words, height: 99_999, kind: "area", width: 99_999 },
    };
};
