import { describe, expect, it } from "vitest";

import { createSensitiveTermMask, MAX_SENSITIVE_TERMS, normalizeSensitiveTerms } from "./sensitive-terms";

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

describe("mask", () => {
    it("replaces every occurrence, case-insensitively, with the term's placeholder", () => {
        const mask = createSensitiveTermMask(["Anna Müller", "ACME"]);

        expect(mask.mask("anna müller works at Acme; ANNA MÜLLER signed.")).toBe("⟦N0⟧ works at ⟦N1⟧; ⟦N0⟧ signed.");
    });

    it("prefers the longer term where two terms start at the same place", () => {
        const mask = createSensitiveTermMask(["Anna", "Anna Müller"]);

        expect(mask.mask("Anna Müller and Anna")).toBe("⟦N1⟧ and ⟦N0⟧");
    });

    it("masks a term inside a longer word, on purpose", () => {
        const mask = createSensitiveTermMask(["Ann"]);

        expect(mask.mask("Annemarie")).toBe("⟦N0⟧emarie");
    });

    it("matches a decomposed input against a composed term", () => {
        const mask = createSensitiveTermMask(["Müller"]);

        expect(mask.mask("Mu\u{308}ller")).toBe("⟦N0⟧");
    });

    it("returns the text unchanged when there are no terms", () => {
        expect(createSensitiveTermMask([]).mask("plain text")).toBe("plain text");
    });
});

describe("unmask", () => {
    const mask = createSensitiveTermMask(["Anna Müller", "ACME"]);

    it("restores the terms the model writes back", () => {
        mask.mask("Anna Müller at ACME");

        expect(mask.unmask("Reply to ⟦N0⟧ at ⟦N1⟧.")).toBe("Reply to Anna Müller at ACME.");
    });

    it("leaves a placeholder for an index it does not know", () => {
        expect(mask.unmask("⟦N9⟧")).toBe("⟦N9⟧");
    });

    it("round-trips text that already holds the marker characters", () => {
        const text = "Anna Müller wrote ⟦N0⟧ and ⟦L⟧ and a ⟧ here, ACME too.";

        expect(mask.unmask(mask.mask(text))).toBe(text);
    });

    it("never turns a literal marker in the input into a term", () => {
        expect(mask.unmask(mask.mask("literal ⟦N0⟧ stays"))).toBe("literal ⟦N0⟧ stays");
    });
});

describe("unmaskStream", () => {
    const mask = createSensitiveTermMask(["Anna Müller"]);
    const reply = "Hi ⟦N0⟧, see ⟦N0⟧ and ⟦L⟧ done.";

    it("restores a marker split across two chunks at every possible point", () => {
        for (let split = 0; split <= reply.length; split += 1) {
            const stream = mask.unmaskStream();
            const out = stream.write(reply.slice(0, split)) + stream.write(reply.slice(split)) + stream.flush();

            expect(out, `split at ${split}`).toBe(mask.unmask(reply));
        }
    });

    it("restores a marker split across three chunks", () => {
        mask.mask("Anna Müller");

        const stream = mask.unmaskStream();
        const out = ["Hi ⟦", "N", "0⟧ end"].map((chunk) => stream.write(chunk)).join("") + stream.flush();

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
        const mask = createSensitiveTermMask(["Anna Müller", "Berlin"]);

        mask.mask("Anna Müller");

        expect(mask.unmask("⟦N0⟧ and ⟦N1⟧")).toBe("Anna Müller and ⟦N1⟧");
    });
});
