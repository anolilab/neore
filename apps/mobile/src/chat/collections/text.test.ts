import { describe, expect, it } from "vitest";

import { COLLECTION_COLORS } from "./actions";
import { collectionText, fill, refusalWords, skipWords } from "./text";

const LOCALES = ["de", "en", "es", "fr", "it", "ja", "pl", "pt", "zh"] as const;
const SLOT = /\{(\w+)\}/gu;

const slotsOf = (value: string): string[] => value.matchAll(SLOT).map((match) => match[1] ?? "").toArray().toSorted((a, b) => a.localeCompare(b));

const flat = (text: ReturnType<typeof collectionText>): Record<string, string> => {
    const { colors, ...rest } = text;

    return { ...rest, ...Object.fromEntries(Object.entries(colors).map(([name, word]) => [`color.${name}`, word])) };
};

describe("the collection words", () => {
    const english = flat(collectionText("en"));

    it.each(LOCALES)("%s has every string, filled, with the same slots as English", (locale) => {
        const words = flat(collectionText(locale));

        expect(Object.keys(words).toSorted((a, b) => a.localeCompare(b))).toEqual(Object.keys(english).toSorted((a, b) => a.localeCompare(b)));

        for (const [key, word] of Object.entries(words)) {
            expect(word.trim(), `${locale} ${key}`).not.toBe("");
            expect(slotsOf(word), `${locale} ${key}`).toEqual(slotsOf(english[key] ?? ""));
        }
    });

    it("names every colour the backend allows", () => {
        expect(Object.keys(collectionText("en").colors).toSorted((a, b) => a.localeCompare(b))).toEqual([...COLLECTION_COLORS].toSorted((a, b) => a.localeCompare(b)));
    });

    it("follows the phone's language, a region of it, and falls back to English", () => {
        expect(collectionText("de-AT").archiveAll).toBe("Alle archivieren");
        expect(collectionText("pt_BR").archiveAll).toBe("Arquivar tudo");
        expect(collectionText("sv").archiveAll).toBe("Archive all");
        expect(collectionText("xx").archiveAll).toBe("Archive all");
    });
});

describe(fill, () => {
    it("puts the values in their slots and leaves an unknown slot as written", () => {
        expect(fill("{a} of {b} {c}", { a: 1, b: "two" })).toBe("1 of two {c}");
    });
});

describe("the words of a code", () => {
    const text = collectionText("en");

    it("answers a refusal code, and a code it does not know like a chat that is gone", () => {
        expect(refusalWords(text, "cap")).toBe(text.refusedCap);
        expect(refusalWords(text, "not_root")).toBe(text.refusedNotRoot);
        expect(refusalWords(text, "whatever")).toBe(text.refusedGone);
    });

    it("tells a skipped chat's reason, and nothing for a code the person is not told of", () => {
        expect(skipWords(text, "running")).toBe(text.skipRunning);
        expect(skipWords(text, "guest_link")).toBe(text.skipGuestLink);
        expect(skipWords(text, "already_archived")).toBeUndefined();
    });
});
