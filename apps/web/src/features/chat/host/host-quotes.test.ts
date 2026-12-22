import { describe, expect, it } from "vitest";

import { carriesFileQuote } from "@/features/chat/files/file-quote";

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

describe("a quote of lines of a file", () => {
    const file = { endLine: 3, path: "src/a.ts", startLine: 2, threadId: "thread-1", viewedAt: new Date(2026, 11, 21, 14, 32).getTime() };
    const lines = "  const a = 1;\n  const b = 2;";
    const add = (incoming: { file?: typeof file; text: string }, quotes: Parameters<typeof addHostQuote>[0]["quotes"] = [], typed = "") =>
        addHostQuote({ quotes, typed }, { messageId: "ignored", ...incoming }, "q", LIMIT);

    it("is added with no message to link back to, whatever the request named", () => {
        const result = add({ file, text: lines });

        expect(result).toEqual({ kind: "added", quotes: [{ file, id: "q", messageId: "", text: lines }] });
    });

    it("goes into the prompt behind a line that names the file, the lines and the time, with the indentation kept", () => {
        const result = add({ file, text: lines });

        expect(result.kind === "added" && composeHostPrompt(result.quotes, "why two?")).toBe(
            "> `src/a.ts`, lines 2-3, as viewed at 14:32:\n>   const a = 1;\n>   const b = 2;\n\nwhy two?",
        );
    });

    it("is refused when the path leaves the folder, however the request was built", () => {
        for (const path of ["../secret", "/etc/passwd", "a/../b", "c:x", "a\nb", ""]) {
            expect(add({ file: { ...file, path }, text: lines })).toEqual({ kind: "invalid" });
        }
    });

    it("is refused when the line numbers are not a range, however the request was built", () => {
        for (const range of [
            { endLine: 1, startLine: 2 },
            { endLine: 3, startLine: 0 },
            { endLine: 3.5, startLine: 2 },
            { endLine: NaN, startLine: 1 },
        ]) {
            expect(add({ file: { ...file, ...range }, text: lines })).toEqual({ kind: "invalid" });
        }
    });

    it("is refused whole past 60 lines or 8 KiB, never cut", () => {
        expect(add({ file: { ...file, endLine: 62, startLine: 2 }, text: lines })).toEqual({ kind: "too_large" });
        expect(add({ file, text: "x".repeat(8193) })).toEqual({ kind: "too_large" });
        expect(add({ file: { ...file, endLine: 61, startLine: 2 }, text: "x".repeat(8192) }).kind).toBe("added");
    });

    it("drops hidden characters from the lines, and takes nothing from lines that are only hidden characters", () => {
        const result = add({ file, text: "a\u{200B}b\u{202E}c" });

        expect(result.kind === "added" && result.quotes[0]?.text).toBe("abc");
        expect(add({ file, text: "\u{200B}\u{200D}" })).toEqual({ kind: "empty" });
    });

    it("counts the line that names the file against the send limit, and refuses whole", () => {
        const block = "> `src/a.ts`, lines 2-3, as viewed at 14:32:\n> xxxx\n\n";

        expect(add({ file, text: "xxxx" }, [], "t".repeat(LIMIT - block.length)).kind).toBe("added");
        expect(add({ file, text: "xxxx" }, [], "t".repeat(LIMIT - block.length + 1))).toEqual({ kind: "too_long" });
    });

    it("keys a duplicate on the path and the lines: the same text in another file or at other lines is another quote", () => {
        const first = add({ file, text: lines });
        const quotes = first.kind === "added" ? first.quotes : [];

        expect(add({ file, text: lines }, quotes)).toEqual({ kind: "duplicate" });
        expect(add({ file: { ...file, path: "src/b.ts" }, text: lines }, quotes).kind).toBe("added");
        expect(add({ file: { ...file, endLine: 4 }, text: lines }, quotes).kind).toBe("added");
        // A message's quote of the same words is not the file's.
        expect(addHostQuote({ quotes, typed: "" }, { messageId: "", text: lines }, "q2", LIMIT).kind).toBe("added");
    });
});

describe("a selection from a prompt that quoted lines of a file", () => {
    it("keeps the mark on the chip, and only for a message's text", () => {
        const added = addHostQuote({ quotes: [], typed: "" }, { fileText: true, messageId: "m1", text: "const a = 1;" }, "q", LIMIT);

        expect(added).toEqual({ kind: "added", quotes: [{ fileText: true, id: "q", messageId: "m1", text: "const a = 1;" }] });
        expect(addHostQuote({ quotes: [], typed: "" }, { messageId: "m1", text: "const a = 1;" }, "q", LIMIT)).toEqual({
            kind: "added",
            quotes: [{ id: "q", messageId: "m1", text: "const a = 1;" }],
        });
    });
});

describe("a selection from a prompt that quoted a file, in the prompt", () => {
    it("is written under a line that says what the lines are, so the prompt is known for what it holds", () => {
        const prompt = composeHostPrompt([{ fileText: true, text: "const a = 1;" }], "why?");

        expect(prompt).toBe("> (from lines of a file quoted earlier):\n> const a = 1;\n\nwhy?");
        expect(carriesFileQuote(prompt)).toBe(true);
    });

    it("leaves an ordinary quote of a message exactly as it was", () => {
        const prompt = composeHostPrompt([{ text: "a reply" }], "why?");

        expect(prompt).toBe("> a reply\n\nwhy?");
        expect(carriesFileQuote(prompt)).toBe(false);
    });
});

describe("what a prompt with a file quote looks like to the marker check", () => {
    const file = { endLine: 3, path: "src/a.ts", startLine: 2, threadId: "thread-1", viewedAt: new Date(2026, 11, 21, 14, 32).getTime() };

    it("is found in every prompt the composer writes, wherever the file quote sits among the others", () => {
        const fileQuote = { file, text: "const a = 1;" };
        const messageQuote = { text: "something the agent said" };

        for (const quotes of [[fileQuote], [messageQuote, fileQuote], [fileQuote, messageQuote], [fileQuote, fileQuote]]) {
            for (const typed of ["", "why?"]) {
                expect(carriesFileQuote(composeHostPrompt(quotes, typed))).toBe(true);
            }
        }
    });

    it("is not found in a prompt of typed text or of quotes of messages only", () => {
        expect(carriesFileQuote(composeHostPrompt([], "src/a.ts lines 2-3"))).toBe(false);
        expect(carriesFileQuote(composeHostPrompt([{ text: "a reply" }], "why?"))).toBe(false);
    });
});
