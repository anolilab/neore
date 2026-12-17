import { describe, expect, it } from "vitest";

import { createSensitiveTermMask, MAX_SENSITIVE_TERMS, normalizeSensitiveTerms, placeholderFor, placeholderIds } from "./sensitive-terms";

const TERMS = ["Anna Müller", "ACME"];
const ph = (term: string, terms: ReadonlyArray<string> = TERMS): string => placeholderFor(terms, term);

describe(normalizeSensitiveTerms, () => {
    it("trims, drops blanks and keeps the first spelling of a repeat", () => {
        expect(normalizeSensitiveTerms(["  Anna Müller ", "", "anna müller", "ACME GmbH"])).toEqual({ ok: true, terms: ["Anna Müller", "ACME GmbH"] });
    });

    it("refuses a term shorter than two characters", () => {
        expect(normalizeSensitiveTerms(["A"])).toEqual({ ok: false, problem: "too-short" });
    });

    it("counts characters, not code units, for the length limits", () => {
        expect(normalizeSensitiveTerms(["😀😀"])).toEqual({ ok: true, terms: ["😀😀"] });
        expect(normalizeSensitiveTerms(["x".repeat(101)])).toEqual({ ok: false, problem: "too-long" });
    });

    it("refuses a term that holds a marker character", () => {
        expect(normalizeSensitiveTerms(["⟦N0⟧"])).toEqual({ ok: false, problem: "marker-character" });
    });

    it("refuses a list over the cap", () => {
        const terms = Array.from({ length: MAX_SENSITIVE_TERMS + 1 }, (_, index) => `term${index}`);

        expect(normalizeSensitiveTerms(terms)).toEqual({ ok: false, problem: "too-many" });
    });
});

describe("placeholders", () => {
    it("depend on the term, not on its place in the list, so an edit does not re-point a saved placeholder", () => {
        expect(ph("Anna Müller", ["Anna Müller", "ACME"])).toBe(ph("Anna Müller", ["ACME", "Anna Müller"]));
        expect(ph("Anna Müller", ["Anna Müller", "ACME"])).toBe(ph("Anna Müller", ["Anna Müller"]));
    });

    it("are unique within a list, even when two terms hash alike", () => {
        const ids = placeholderIds([...TERMS, "Berlin Office", "Hamburg Office"]);

        expect(new Set(ids).size).toBe(ids.length);
    });
});

describe("mask", () => {
    it("replaces every occurrence, case-insensitively, with the term's placeholder", () => {
        const mask = createSensitiveTermMask(TERMS);

        expect(mask.mask("anna müller works at Acme; ANNA MÜLLER signed.")).toBe(`${ph("Anna Müller")} works at ${ph("ACME")}; ${ph("Anna Müller")} signed.`);
    });

    it("prefers the longer term where two terms start at the same place", () => {
        const mask = createSensitiveTermMask(["Anna", "Anna Müller"]);

        expect(mask.mask("Anna Müller and Anna")).toBe(`${ph("Anna Müller", ["Anna", "Anna Müller"])} and ${ph("Anna", ["Anna", "Anna Müller"])}`);
    });

    it("masks a term inside a longer word, on purpose", () => {
        const mask = createSensitiveTermMask(["Ann"]);

        expect(mask.mask("Annemarie")).toBe(`${ph("Ann", ["Ann"])}emarie`);
    });

    it("matches a decomposed input against a composed term", () => {
        const mask = createSensitiveTermMask(["Müller"]);

        expect(mask.mask("Mu\u{308}ller")).toBe(ph("Müller", ["Müller"]));
    });

    it("finds a term written in its JSON-escaped form, so a quote or backslash does not slip past", () => {
        const terms = ['Acme "North"', String.raw`C:\Users\Alice`];
        const mask = createSensitiveTermMask(terms);

        expect(mask.mask(String.raw`{"name":"Acme \"North\""}`)).toBe(`{"name":"${ph('Acme "North"', terms)}"}`);
        expect(mask.mask(String.raw`{"path":"C:\\Users\\Alice"}`)).toBe(`{"path":"${ph(String.raw`C:\Users\Alice`, terms)}"}`);
    });

    it("finds a compatibility spelling of a term (a ligature), and its upper case (ß as SS)", () => {
        expect(createSensitiveTermMask(["ﬁnance"]).mask("finance report")).toBe(`${ph("ﬁnance", ["ﬁnance"])} report`);
        expect(createSensitiveTermMask(["straße"]).mask("STRASSE 1")).toBe(`${ph("straße", ["straße"])} 1`);
    });

    it("leaves unrelated decomposed characters exactly as they were", () => {
        const mask = createSensitiveTermMask(["ACME"]);
        const text = "Cafe\u{301} with ACME";

        expect(mask.mask(text)).toBe(`Cafe\u{301} with ${ph("ACME", ["ACME"])}`);
    });

    it("returns the text unchanged when there are no terms", () => {
        expect(createSensitiveTermMask([]).mask("plain text")).toBe("plain text");
    });
});

describe("unmask", () => {
    const mask = createSensitiveTermMask(TERMS);

    it("restores the terms the model writes back", () => {
        mask.mask("Anna Müller at ACME");

        expect(mask.unmask(`Reply to ${ph("Anna Müller")} at ${ph("ACME")}.`)).toBe("Reply to Anna Müller at ACME.");
    });

    it("leaves a placeholder for an id it does not know", () => {
        expect(mask.unmask("⟦N0123abcd⟧")).toBe("⟦N0123abcd⟧");
    });

    it("round-trips text that already holds the marker characters", () => {
        const text = `Anna Müller wrote ${ph("ACME")} and ⟦L⟧ and a ⟧ here, ACME too.`;

        expect(mask.unmask(mask.mask(text))).toBe(text);
    });

    it("never turns a literal marker in the input into a term", () => {
        expect(mask.unmask(mask.mask(`literal ${ph("ACME")} stays`))).toBe(`literal ${ph("ACME")} stays`);
    });
});

describe("unmaskStream", () => {
    const mask = createSensitiveTermMask(["Anna Müller"]);
    const reply = `Hi ${ph("Anna Müller", ["Anna Müller"])}, see ${ph("Anna Müller", ["Anna Müller"])} and ⟦L⟧ done.`;

    it("restores a marker split across two chunks at every possible point", () => {
        mask.mask("Anna Müller");

        for (let split = 0; split <= reply.length; split += 1) {
            const stream = mask.unmaskStream();
            const out = stream.write(reply.slice(0, split)) + stream.write(reply.slice(split)) + stream.flush();

            expect(out, `split at ${split}`).toBe(mask.unmask(reply));
        }
    });

    it("restores a marker split across three chunks", () => {
        mask.mask("Anna Müller");

        const placeholder = ph("Anna Müller", ["Anna Müller"]);
        const stream = mask.unmaskStream();
        const out =
            [`Hi ${placeholder.slice(0, 2)}`, placeholder.slice(2, 6), `${placeholder.slice(6)} end`].map((chunk) => stream.write(chunk)).join("") +
            stream.flush();

        expect(out).toBe("Hi Anna Müller end");
    });

    it("emits a marker that never closes once the stream ends", () => {
        const stream = mask.unmaskStream();
        const out = stream.write("open ⟦N0") + stream.flush();

        expect(out).toBe("open ⟦N0");
    });

    it("does not hold a stray opener for longer than a marker can be", () => {
        const stream = mask.unmaskStream();

        expect(stream.write("a ⟦ then a long run of ordinary text")).toBe("a ⟦ then a long run of ordinary text");
    });
});

describe("restoring what the mask issued", () => {
    it("restores only the placeholders it wrote into the input, not one the model invents", () => {
        const terms = ["Anna Müller", "Berlin"];
        const mask = createSensitiveTermMask(terms);

        mask.mask("Anna Müller");

        expect(mask.unmask(`${ph("Anna Müller", terms)} and ${ph("Berlin", terms)}`)).toBe(`Anna Müller and ${ph("Berlin", terms)}`);
    });
});
