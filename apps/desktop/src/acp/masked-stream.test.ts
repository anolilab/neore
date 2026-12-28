import { describe, expect, it } from "vitest";

import { MaskedStream, MAX_CHILD_TEXT } from "./masked-stream";

const LONG = "sk-live-0123456789abcdef";
const SHORT = "tok-12345";
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

/** A stream that masks both values, the way the session's scrubber masks the ones it knows. */
const stream = () =>
    new MaskedStream({
        scrub: (text) => text.replaceAll(LONG, "[hidden]").replaceAll(SHORT, "[hidden]"),
        secretLength: LONG.length,
    });

/** Everything the stream hands out for these chunks, the last one marked final. */
const takeAll = (text: MaskedStream, chunks: string[]): string => {
    let out = "";

    for (const [index, chunk] of chunks.entries()) {
        out += text.take(chunk, index === chunks.length - 1);
    }

    return out;
};

/** The starts of either value (three units or more) that are in what was handed out: none when it was masked. */
const leakedStarts = (out: string): string[] =>
    [LONG, SHORT].flatMap((secret) => Array.from({ length: secret.length - 2 }, (_, index) => secret.slice(0, index + 3)).filter((start) => out.includes(start)));

describe("MaskedStream", () => {
    it("masks a value that arrives in two chunks, and releases nothing of it early", () => {
        const text = stream();
        const first = text.take("the key is sk-live-01");

        expect(first).not.toContain("sk-li");
        expect(first + text.take("23456789abcdef, done") + text.take("", true)).toBe("the key is [hidden], done");
    });

    it("releases everything of a text that ends before the cap, the last units included", () => {
        expect(takeAll(stream(), ["a".repeat(100), " and the end"])).toBe(`${"a".repeat(100)} and the end`);
    });

    it("releases everything of a text that is exactly as long as the cap", () => {
        expect(takeAll(stream(), ["a".repeat(MAX_CHILD_TEXT)])).toHaveLength(MAX_CHILD_TEXT);
    });

    describe("at the cap", () => {
        it("never lets the first half of a value out when one chunk reaches the cap in the middle of it", () => {
            const out = takeAll(stream(), [`${"a".repeat(MAX_CHILD_TEXT - 12)}${LONG} and more`]);

            expect(leakedStarts(out)).toEqual([]);
            expect(out.length).toBeLessThanOrEqual(MAX_CHILD_TEXT);
        });

        it("never lets it out when the value is split over two chunks, the second one past the cap", () => {
            const out = takeAll(stream(), [`${"a".repeat(MAX_CHILD_TEXT - 12)}${LONG.slice(0, 12)}`, `${LONG.slice(12)} and more`]);

            expect(leakedStarts(out)).toEqual([]);
        });

        it.each([
            ["the shorter value at the cap", `${"a".repeat(MAX_CHILD_TEXT - 4)}${SHORT}`],
            ["the longer value at the cap", `${"a".repeat(MAX_CHILD_TEXT - 4)}${LONG}`],
            ["the shorter value first and the longer value at the cap", `${SHORT} ${"a".repeat(MAX_CHILD_TEXT - 20)}${LONG}`],
        ])("never lets out the start of a value: %s", (_name, chunk) => {
            const out = takeAll(stream(), [chunk]);

            expect(leakedStarts(out)).toEqual([]);
        });

        it("still masks a value that lies wholly inside the cap", () => {
            const out = takeAll(stream(), [`${"a".repeat(MAX_CHILD_TEXT - 100)}${LONG}${"b".repeat(200)}`]);

            expect(out).toContain("[hidden]");
            expect(leakedStarts(out)).toEqual([]);
        });

        it("adds nothing after the cap, also when a character that straddled it was dropped", () => {
            const text = stream();
            // The emoji starts at the last unit the cap keeps, so the cut drops it whole and the kept text is one unit short.
            const out = takeAll(text, [`${"a".repeat(MAX_CHILD_TEXT - 1)}😀 next`, "ZZZ later"]);

            expect(out).not.toContain("Z");
            expect(out).not.toMatch(LONE_SURROGATE);
        });
    });

    it("stops at the cap for a text with nothing to mask", () => {
        const text = new MaskedStream({ scrub: (value) => value, secretLength: 0 });

        expect(text.take("a".repeat(MAX_CHILD_TEXT + 10), true)).toHaveLength(MAX_CHILD_TEXT);
    });
});
