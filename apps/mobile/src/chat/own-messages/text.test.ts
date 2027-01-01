import { describe, expect, it } from "vitest";

import { counterText, jumpEventText, ownMessagesText, placeText } from "./text";

const SLOT = /[{}]/u;

describe("what is said of the place", () => {
    const en = ownMessagesText("en");

    it("claims no total while older messages are not loaded", () => {
        expect(counterText({ isWhole: true, position: 3, total: 12 }, en)).toBe("3 of 12");
        expect(counterText({ isWhole: false, position: 3, total: 12 }, en)).toBe("3 of 12+");
        expect(placeText({ isWhole: false, position: 3, total: 12 }, en)).toBe("Your message 3 of 12 loaded");
        expect(counterText({ isWhole: false, position: undefined, total: 12 }, en)).toBe("Yours: 12+");
    });

    it("says the message it went to, whatever that holds", () => {
        expect(jumpEventText({ id: "q1", isWhole: true, kind: "went", position: 1, total: 2 }, () => "use {place}", en)).toBe("Your message 1 of 2: use {place}");
    });

    it.each(["de", "en", "es", "fr", "it", "ja", "pl", "pt", "zh"])("fills every slot in %s", (locale) => {
        const text = ownMessagesText(locale);
        const place = { isWhole: false, position: 3, total: 12 };
        const said = [counterText(place, text), counterText({ ...place, position: undefined }, text), placeText(place, text), placeText({ ...place, isWhole: true }, text), placeText({ ...place, position: undefined }, text)];

        for (const words of said) {
            expect(words).toContain("12");
            expect(words).not.toMatch(SLOT);
        }
    });
});
