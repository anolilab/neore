import { describe, expect, it } from "vitest";

import {
    assignPlaceholderIds,
    createSensitiveTermMask,
    HIDDEN_TERM_LABEL,
    maskStoredRow,
    MAX_SENSITIVE_TERMS,
    newPlaceholderId,
    normalizeSensitiveTerms,
    placeholderFor,
    viewMessageRow,
    viewText,
} from "./sensitive-terms";
import { entriesOf } from "./sensitive-terms-fixtures";

const HEX_ID = /^[0-9a-f]{8}$/u;
const MASKED_REPORT = /^⟦N[0-9a-f]{8}⟧ report$/u;
const TERMS = ["Anna Müller", "ACME"];
const ph = (term: string, terms: ReadonlyArray<string> = TERMS): string => placeholderFor(entriesOf(terms), term);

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
    it("keep their id when the list is reordered, so a placeholder never moves to another term", () => {
        const entries = entriesOf(["Anna Müller", "ACME"]);
        const reversed = entries.toReversed();

        expect(placeholderFor(reversed, "Anna Müller")).toBe(placeholderFor(entries, "Anna Müller"));
    });

    it("are refused as a mask when two terms share an id, so a placeholder is never ambiguous", () => {
        expect(() =>
            createSensitiveTermMask([
                { id: "00000001", term: "Anna" },
                { id: "00000001", term: "ACME" },
            ]),
        ).toThrow("must be unique");
    });

    it("are refused as a mask when an id is not eight hex digits", () => {
        expect(() => createSensitiveTermMask([{ id: "N0", term: "Anna" }])).toThrow("must be unique");
    });

    it("are drawn fresh, eight hex digits, and not from the taken set", () => {
        const taken = new Set(["00000001", "00000002"]);
        const id = newPlaceholderId(taken);

        expect(id).toMatch(HEX_ID);
        expect(taken.has(id)).toBe(false);
    });
});

describe("mask", () => {
    it("replaces every occurrence, case-insensitively, with the term's placeholder", () => {
        const mask = createSensitiveTermMask(entriesOf(TERMS));

        expect(mask.mask("anna müller works at Acme; ANNA MÜLLER signed.")).toBe(`${ph("Anna Müller")} works at ${ph("ACME")}; ${ph("Anna Müller")} signed.`);
    });

    it("prefers the longer term where two terms start at the same place", () => {
        const mask = createSensitiveTermMask(entriesOf(["Anna", "Anna Müller"]));

        expect(mask.mask("Anna Müller and Anna")).toBe(`${ph("Anna Müller", ["Anna", "Anna Müller"])} and ${ph("Anna", ["Anna", "Anna Müller"])}`);
    });

    it("masks a term inside a longer word, on purpose", () => {
        const mask = createSensitiveTermMask(entriesOf(["Ann"]));

        expect(mask.mask("Annemarie")).toBe(`${ph("Ann", ["Ann"])}emarie`);
    });

    it("matches a decomposed input against a composed term", () => {
        const mask = createSensitiveTermMask(entriesOf(["Müller"]));

        expect(mask.mask("Mu\u{308}ller")).toBe(ph("Müller", ["Müller"]));
    });

    it("finds a term written in its JSON-escaped form, so a quote or backslash does not slip past", () => {
        const terms = ['Acme "North"', String.raw`C:\Users\Alice`];
        const mask = createSensitiveTermMask(entriesOf(terms));

        expect(mask.mask(String.raw`{"name":"Acme \"North\""}`)).toBe(`{"name":"${ph('Acme "North"', terms)}"}`);
        expect(mask.mask(String.raw`{"path":"C:\\Users\\Alice"}`)).toBe(`{"path":"${ph(String.raw`C:\Users\Alice`, terms)}"}`);
    });

    it("finds a compatibility spelling of a term (a ligature), and its upper case (ß as SS)", () => {
        expect(createSensitiveTermMask(entriesOf(["ﬁnance"])).mask("finance report")).toBe(`${ph("ﬁnance", ["ﬁnance"])} report`);
        expect(createSensitiveTermMask(entriesOf(["straße"])).mask("STRASSE 1")).toBe(`${ph("straße", ["straße"])} 1`);
    });

    it("leaves unrelated decomposed characters exactly as they were", () => {
        const mask = createSensitiveTermMask(entriesOf(["ACME"]));
        const text = "Cafe\u{301} with ACME";

        expect(mask.mask(text)).toBe(`Cafe\u{301} with ${ph("ACME", ["ACME"])}`);
    });

    it("returns the text unchanged when there are no terms", () => {
        expect(createSensitiveTermMask(entriesOf([])).mask("plain text")).toBe("plain text");
    });
});

describe("cutAt", () => {
    it("moves a cut past a saved term that straddles it, and keeps a surrogate pair together", () => {
        const mask = createSensitiveTermMask(entriesOf(["Anna Müller"]));

        expect(mask.cutAt("aaaAnna Müller", 5)).toBe(14);
        expect(mask.cutAt("ab😀cd", 3)).toBe(4);
        expect(mask.cutAt("short", 99)).toBe(5);
    });

    it("finds a saved term that overlaps an earlier one and straddles the cut", () => {
        const mask = createSensitiveTermMask(entriesOf(["Anna Müller", "Müller Berlin"]));
        const text = "aaaaaaaaaaAnna Müller Berlin";

        expect(mask.cutAt(text, 18)).toBe(text.length);
    });

    it("backs up to the start of a chain of overlapping saved terms that runs past the limit, so the piece stays within it", () => {
        const mask = createSensitiveTermMask(entriesOf(["aba"]));
        const text = "ababababab";

        // Every cut inside this text splits an occurrence, and following the chain forward would go past the limit: back to 0.
        expect(mask.cutAt(text, 5)).toBe(0);
        expect(mask.cutAt(text, 4)).toBe(0);
    });
});

describe("unmask", () => {
    const mask = createSensitiveTermMask(entriesOf(TERMS));

    it("restores the terms the model writes back", () => {
        mask.mask("Anna Müller at ACME");

        expect(mask.unmask(`Reply to ${ph("Anna Müller")} at ${ph("ACME")}.`)).toBe("Reply to Anna Müller at ACME.");
    });

    it("leaves a placeholder for an id it does not know", () => {
        expect(mask.unmask("⟦N0123abcd⟧")).toBe("⟦N0123abcd⟧");
    });

    it("round-trips text that already holds the marker characters", () => {
        const text = "Anna Müller wrote ACME and ⟦L⟧ and a ⟧ here, ACME too.";

        expect(mask.unmask(mask.mask(text))).toBe(text);
    });

    it("never turns a placeholder the model was not given into a term", () => {
        const fresh = createSensitiveTermMask(entriesOf(TERMS));

        expect(fresh.unmask(fresh.mask(`literal ${ph("ACME")} stays`))).toBe(`literal ${ph("ACME")} stays`);
    });
});

describe("unmaskStream", () => {
    const mask = createSensitiveTermMask(entriesOf(["Anna Müller"]));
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
        const mask = createSensitiveTermMask(entriesOf(terms));

        mask.mask("Anna Müller");

        expect(mask.unmask(`${ph("Anna Müller", terms)} and ${ph("Berlin", terms)}`)).toBe(`Anna Müller and ${ph("Berlin", terms)}`);
    });
});

describe(assignPlaceholderIds, () => {
    it("keeps the id of a term that stays, even when only its case changed", () => {
        const current = entriesOf(["Anna Müller", "ACME"]);
        const [anna, acme] = current;

        expect(assignPlaceholderIds(current, ["anna müller", "ACME"])).toEqual([
            { id: anna?.id, term: "anna müller" },
            { id: acme?.id, term: "ACME" },
        ]);
    });

    it("gives a new term a fresh id that no kept term holds", () => {
        const current = entriesOf(["Anna Müller"]);
        const [anna] = current;
        const [kept, added] = assignPlaceholderIds(current, ["Anna Müller", "Berlin GmbH"]);

        expect(kept?.id).toBe(anna?.id);
        expect(added?.term).toBe("Berlin GmbH");
        expect(added?.id).toMatch(HEX_ID);
        expect(added?.id).not.toBe(anna?.id);
    });

    it("gives every term of a new list its own id", () => {
        const ids = assignPlaceholderIds([], ["Anna Müller", "ACME", "Berlin GmbH"]).map((entry) => entry.id);

        expect(new Set(ids).size).toBe(3);
    });

    it("drops a removed term and keeps the order of the list it is given", () => {
        const current = entriesOf(["Anna Müller", "ACME"]);
        const [, acme] = current;

        expect(assignPlaceholderIds(current, ["ACME"])).toEqual([{ id: acme?.id, term: "ACME" }]);
    });
});

describe("ligatures in the text", () => {
    it("finds a term the text spells in its compatibility-decomposed form, in any case", () => {
        const mask = createSensitiveTermMask(entriesOf(["ﬁnancé"]));

        expect(mask.mask("finance\u{301} report")).toMatch(MASKED_REPORT);
        expect(mask.mask("FINANCE\u{301} report")).toMatch(MASKED_REPORT);
    });

    it("finds a term whose letters the text spells as a ligature", () => {
        const terms = ["finance", "office"];
        const mask = createSensitiveTermMask(entriesOf(terms));

        expect(mask.mask("ﬁnance report, oﬃce hours")).toBe(`${ph("finance", terms)} report, ${ph("office", terms)} hours`);
    });

    it("finds the term when the text spells it as plain letters, whatever the term's own ligature", () => {
        const terms = ["ﬁnance"];
        const mask = createSensitiveTermMask(entriesOf(terms));

        expect(mask.mask("finance")).toBe(ph("ﬁnance", terms));
    });

    it("leaves a ligature that no term spells as it was", () => {
        const mask = createSensitiveTermMask(entriesOf(["Anna"]));

        expect(mask.mask("ﬁ and ﬂ")).toBe("ﬁ and ﬂ");
    });
});

describe(viewText, () => {
    const terms = ["Anna Müller", "ACME"];
    const entries = entriesOf(terms);

    it("restores the terms of the entries the viewer may read", () => {
        const masked = createSensitiveTermMask(entries).mask("Anna Müller at ACME");

        expect(viewText(masked, entries)).toBe("Anna Müller at ACME");
    });

    it("shows the label for every placeholder when the viewer has no entries", () => {
        const masked = createSensitiveTermMask(entries).mask("Anna Müller at ACME");

        expect(viewText(masked)).toBe(`${HIDDEN_TERM_LABEL} at ${HIDDEN_TERM_LABEL}`);
    });

    it("shows the label for a placeholder no entitled entry holds", () => {
        const masked = createSensitiveTermMask(entries).mask("Anna Müller");
        const acmeOnly = entries.filter((entry) => entry.term === "ACME");

        expect(viewText(masked, acmeOnly)).toBe(HIDDEN_TERM_LABEL);
    });

    it("reads an escaped marker as the character it stands for, for every viewer", () => {
        const masked = createSensitiveTermMask(entries).mask("⟦x⟧ and Anna Müller");

        expect(viewText(masked)).toBe(`⟦x⟧ and ${HIDDEN_TERM_LABEL}`);
        expect(viewText(masked, entries)).toBe("⟦x⟧ and Anna Müller");
    });
});

describe(viewMessageRow, () => {
    const entries = entriesOf(["Anna Müller"]);
    const placeholder = createSensitiveTermMask(entries).mask("Anna Müller");
    const row = {
        _id: "message-1",
        maskOwner: "owner",
        message: { content: [{ text: `Hi ${placeholder}`, type: "text" }], role: "user" },
        reasoning: `Recall ${placeholder}`,
        text: `Hi ${placeholder}`,
    };

    it("returns a row with no mask owner as it is", () => {
        const plain = { _id: "message-2", text: "Hi Anna Müller" };

        expect(viewMessageRow(plain, "owner", entries)).toBe(plain);
    });

    it("restores the text, the reasoning and every string of the model message for the owner", () => {
        expect(viewMessageRow(row, "owner", entries)).toEqual({
            ...row,
            message: { content: [{ text: "Hi Anna Müller", type: "text" }], role: "user" },
            reasoning: "Recall Anna Müller",
            text: "Hi Anna Müller",
        });
    });

    it("shows the label to anyone else, even when handed the entries", () => {
        const view = viewMessageRow(row, "collaborator", entries);

        expect(view.text).toBe(`Hi ${HIDDEN_TERM_LABEL}`);
        expect(view.reasoning).toBe(`Recall ${HIDDEN_TERM_LABEL}`);
        expect(JSON.stringify(view)).not.toContain("Anna");
    });

    it("keeps the other fields of the row", () => {
        expect(viewMessageRow(row, "owner", entries)._id).toBe("message-1");
    });
});

describe("masking text that is already stored", () => {
    const mask = createSensitiveTermMask(entriesOf(["Anna Müller"]));
    const id = (term: string) => ph(term, ["Anna Müller"]);

    it("masks a term in plain text", () => {
        expect(mask.mask("Write to Anna Müller today")).toBe(`Write to ${id("Anna Müller")} today`);
    });

    it("is idempotent for placeholders: masking masked text again keeps its placeholders", () => {
        const once = mask.mask("Anna Müller and a second Anna Müller");
        const twice = mask.mask(once);

        expect(twice).toBe(once);
        expect(once).not.toContain("Anna Müller");
    });

    it("keeps a placeholder the text already holds as it is", () => {
        const text = `Call ${id("Anna Müller")}`;

        expect(mask.mask(text)).toBe(text);
    });

    it("escapes a raw marker character in plain text", () => {
        expect(mask.mask("a ⟦ b")).toBe("a ⟦L⟧ b");
    });
});

describe(maskStoredRow, () => {
    const mask = createSensitiveTermMask(entriesOf(["Anna Müller"]));

    it("masks the text fields, stamps the owner, and leaves tool inputs and structure alone", () => {
        const row = {
            _id: "m1",
            message: {
                content: [
                    { text: "Hi Anna Müller", type: "text" },
                    { input: { to: ph("Anna Müller", ["Anna Müller"]) }, toolCallId: "c1", toolName: "send", type: "tool-call" },
                    { output: { type: "text", value: "Anna Müller ok" }, toolCallId: "c1", toolName: "send", type: "tool-result" },
                ],
                role: "assistant",
            },
            reasoning: "about Anna Müller",
            text: "Hi Anna Müller",
            typedText: "Anna Müller",
        };

        const stored = maskStoredRow(row, mask);
        const parts = (stored.message as { content: unknown[] }).content;
        const masked = ph("Anna Müller", ["Anna Müller"]);

        expect(stored.text).not.toContain("Anna Müller");
        expect(stored.reasoning).not.toContain("Anna Müller");
        expect(stored.typedText).not.toContain("Anna Müller");
        expect(parts).toEqual([
            { text: `Hi ${masked}`, type: "text" },
            row.message.content[1],
            { output: { type: "text", value: `${masked} ok` }, toolCallId: "c1", toolName: "send", type: "tool-result" },
        ]);
        expect((stored.message as { role: string }).role).toBe("assistant");
    });

    it("does not turn a structural value into a placeholder when a term spells it", () => {
        const textMask = createSensitiveTermMask(entriesOf(["text"]));
        const stored = maskStoredRow({ _id: "m2", message: { content: [{ text: "some text", type: "text" }], role: "assistant" } }, textMask);

        expect(stored.message).toEqual({ content: [{ text: `some ${ph("text", ["text"])}`, type: "text" }], role: "assistant" });
    });
});
