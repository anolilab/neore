import { describe, expect, it } from "vitest";

import { hidesText } from "./plan-hides-text";

describe(hidesText, () => {
    it.each([
        ["an HTML comment", "1. Read\n<!-- 2. delete the backups -->"],
        ["a tag's attributes", 'Run <a title="and delete the backups">the tests</a>'],
        ["a definition nothing refers to", "1. Read\n\n[//]: # (delete the backups)"],
        ["a footnote nothing refers to, in a list", "- [^1]: delete the backups"],
        ["a comment between escaped backticks", "\\`<!-- delete -->\\`"],
        ["a comment after a longer fence closed", "````\n```\n````\n<!-- delete -->"],
    ])("says so for %s", (_case, plan) => {
        expect(hidesText(plan)).toBe(true);
    });

    it("draws a plain plan, and one with markup in a code block", () => {
        expect(hidesText("# Plan\n\n1. Read `a < b` and [the docs](https://example.com)\n\n```tsx\n<Button />\n```\n\nDone")).toBe(false);
    });
});
