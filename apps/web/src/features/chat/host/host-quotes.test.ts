import { describe, expect, it } from "vitest";

import { addHostQuote, composeHostPrompt, quotedBlock } from "./host-quotes";

const LIMIT = 30_000;
const one = { id: "q1", messageId: "m1", text: "first line\nsecond line" };

describe("composeHostPrompt", () => {
    it("puts each quote ahead of the typed text as `>` lines, with a blank line between", () => {
        expect(composeHostPrompt([one], "why?")).toBe("> first line\n> second line\n\nwhy?");
    });

    it("keeps the quotes in the order they were added", () => {
        expect(composeHostPrompt([{ text: "a" }, { text: "b" }], "go")).toBe("> a\n\n> b\n\ngo");
    });

    it("is the quotes alone when nothing is typed, without a trailing blank line", () => {
        expect(composeHostPrompt([one], "")).toBe("> first line\n> second line");
    });

    it("is the typed text alone with no quote", () => {
        expect(composeHostPrompt([], "just text")).toBe("just text");
        expect(composeHostPrompt([], "")).toBe("");
    });

    it("quotes a blank line inside a quote with a bare marker, as the cloud composer does", () => {
        expect(quotedBlock([{ text: "one\n\ntwo" }])).toBe("> one\n>\n> two\n\n");
    });
});

describe("addHostQuote", () => {
    it("adds a quote after the ones already there, cleaned of hidden characters", () => {
        const result = addHostQuote({ quotes: [one], typed: "" }, { messageId: "m2", text: "  a\u{200B}b  " }, "q2", LIMIT);

        expect(result).toEqual({ kind: "added", quotes: [one, { id: "q2", messageId: "m2", text: "ab" }] });
    });

    it("takes nothing from a selection that is only hidden characters", () => {
        expect(addHostQuote({ quotes: [], typed: "" }, { messageId: "m", text: " \u{200B}\u{200D} " }, "q", LIMIT)).toEqual({ kind: "empty" });
    });

    it("does not add the same text of the same message twice, but takes it from another message", () => {
        expect(addHostQuote({ quotes: [one], typed: "" }, { messageId: "m1", text: one.text }, "q2", LIMIT)).toEqual({ kind: "duplicate" });
        expect(addHostQuote({ quotes: [one], typed: "" }, { messageId: "m9", text: one.text }, "q2", LIMIT).kind).toBe("added");
    });

    it("refuses a quote whole when the prompt with it passes the limit, counting the typed text and the other quotes", () => {
        const fits = "x".repeat(LIMIT - 2 - "typed".length - 2);

        // "> " + text, a blank line, then the typed text: exactly the limit.
        expect(addHostQuote({ quotes: [], typed: "typed" }, { messageId: "m", text: fits }, "q", LIMIT).kind).toBe("added");
        expect(addHostQuote({ quotes: [], typed: "typed" }, { messageId: "m", text: `${fits}x` }, "q", LIMIT)).toEqual({ kind: "too_long" });
        expect(addHostQuote({ quotes: [{ ...one, text: "y".repeat(100) }], typed: "typed" }, { messageId: "m", text: fits }, "q", LIMIT)).toEqual({
            kind: "too_long",
        });
    });
});
