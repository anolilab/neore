import { describe, expect, it } from "vitest";

import { isCostlyMarkdown } from "./markdown-cost";

const table = (columns: number, rows: number): string => `|${"a|".repeat(columns)}\n|${"-|".repeat(columns)}\n${"|x|\n".repeat(rows)}`;

describe("isCostlyMarkdown", () => {
    it.each([
        ["quotes nested without end", `${"> ".repeat(2000)}deep`],
        ["quotes nested without spaces", `${">".repeat(2000)}deep`],
        ["lists nested on one line", `${"- ".repeat(500)}deep`],
        ["emphasis that is never closed", "*a_ ".repeat(5000)],
        ["a wide table of rows with one cell", table(500, 600)],
        ["a pasted log", "12:00:01 worker started\n".repeat(2000)],
    ])("shows %s as plain text", (_name, text) => {
        expect(isCostlyMarkdown(text)).toBe(true);
    });

    it.each([
        ["a report with a list, code and a rule", "**Steps**\n\n- one\n  - two\n\n------------------\n\n```\nPOST /a_b 402\n```"],
        ["a quoted reply to a quoted reply", "> > > earlier\n> > later\n\nnow"],
        ["an ordinary table", table(8, 200)],
        ["long prose", "It breaks after the second try. ".repeat(900)],
    ])("renders %s", (_name, text) => {
        expect(isCostlyMarkdown(text)).toBe(false);
    });
});
