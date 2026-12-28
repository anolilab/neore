import { describe, expect, it } from "vitest";

import { formatQuote, quoteExcerpt } from "./quote-selection";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

describe(formatQuote, () => {
    it("prefixes every line and ends with a blank line", () => {
        expect(formatQuote("one\ntwo")).toBe("> one\n> two\n\n");
    });

    it("keeps paragraph breaks inside one quote", () => {
        expect(formatQuote("one\n\ntwo")).toBe("> one\n>\n> two\n\n");
    });

    it("trims the selection and normalises CRLF", () => {
        expect(formatQuote("  one\r\ntwo \n")).toBe("> one\n> two\n\n");
    });
});

describe("quoteExcerpt", () => {
    it("never ends the excerpt on half an emoji", () => {
        const excerpt = quoteExcerpt(`${"a".repeat(119)}😀 and more`);

        expect(excerpt).not.toMatch(LONE_SURROGATE);
    });
});
