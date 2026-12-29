import { describe, expect, it } from "vitest";

import { DRAWN_FORMAT, IDEOGRAPH_RANGES, within } from "./hidden-characters";
import { hasHiddenText, stripHiddenText } from "./hidden-text";
import { JOINER_SCRIPT_RANGES, markUnseen } from "./unseen-text";

const DRAWN = new RegExp(`^[${DRAWN_FORMAT}]$`, "u");
const SYMBOL = /^[\p{Sm}\p{So}]$/u;

const isRemoved = (text: string): boolean => stripHiddenText(text).removed > 0;
const isWarnedOf = (text: string): boolean => markUnseen(text, { kind: "prose" }).hasAlarm;
const codesOf = (characters: string[]): string[] => characters.map((character) => (character.codePointAt(0) ?? 0).toString(16));

// Every code point, plane by plane: all of them in one test are millions of calls, more than a busy machine makes in its time.
describe.each(Array.from({ length: 17 }, (_, plane) => plane))("the cleaner of prompts and the approval cards, in plane %i", (plane) => {
    const everyCharacter = Array.from({ length: 0x1_00_00 }, (_, code) => String.fromCodePoint(plane * 0x1_00_00 + code));
    /** Every character a reader sees, to stand before one that may be hidden. */
    const visible = everyCharacter.filter((character) => !markUnseen(character, { kind: "prose" }).hasMarks);

    it("take the same characters for hidden where they stand alone", () => {
        expect(codesOf(everyCharacter.filter((character) => isRemoved(character) !== isWarnedOf(character)))).toStrictEqual([]);
    });

    it("agree in the strict form too, which also counts the layout and the format characters that draw", () => {
        const isCounted = (character: string): boolean => hasHiddenText(character, { strict: true });
        const more = everyCharacter.filter((character) => isCounted(character) !== isWarnedOf(character));

        expect(more.every((character) => isCounted(character))).toBe(true);
        expect(codesOf(more)).toStrictEqual(codesOf(everyCharacter.filter((character) => character === "\n" || character === "\t" || DRAWN.test(character))));
    });

    it.each([
        ["the text selector", "\u{FE0E}"],
        ["the emoji selector", "\u{FE0F}"],
        ["the first ideographic selector", "\u{E0100}"],
        ["the last ideographic selector", "\u{E01EF}"],
    ])("let %s stand after the same characters", (_name, selector) => {
        expect(codesOf(visible.filter((base) => isRemoved(base + selector) !== isWarnedOf(base + selector)))).toStrictEqual([]);
    });

    it.each([
        ["first", "\u{FE00}"],
        ["last", "\u{FE0D}"],
    ])("differ on a symbol with the %s of the other selectors, which the cleaner keeps and the card warns about", (_name, selector) => {
        const differing = visible.filter((base) => isRemoved(base + selector) !== isWarnedOf(base + selector));
        const symbols = visible.filter((base) => SYMBOL.test(base) && !within(IDEOGRAPH_RANGES, base.codePointAt(0)));

        expect(codesOf(differing)).toStrictEqual(codesOf(symbols));
        expect(stripHiddenText(`\u{2229}${selector}`).removed).toBe(0);
    });

    it("differ on a joiner beside a letter of a script that uses it, which the cleaner removes and the card shows quietly", () => {
        const joined = (base: string): string => `${base}\u{200D}\u{1F468}`;
        const differing = visible.filter((base) => isRemoved(joined(base)) !== isWarnedOf(joined(base)));

        expect(codesOf(differing)).toStrictEqual(codesOf(visible.filter((base) => within(JOINER_SCRIPT_RANGES, base.codePointAt(0)))));
        expect(differing.every((base) => isRemoved(joined(base)))).toBe(true);
    });
});
