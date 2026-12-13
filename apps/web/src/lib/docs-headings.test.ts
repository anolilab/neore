import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const DOCS = join(import.meta.dirname, "../../../../docs");
const LINKED_HEADING = /^#{1,6} [^\n[]*\[[^\n\]]+\]\([^\n)]+\)/gm;

/**
 * The page's table of contents wraps each heading's text in its own link, so a heading that is a link makes a link inside a
 * link: invalid HTML and a hydration error on the page.
 */
describe("docs headings", () => {
    it("hold no link, in any page", () => {
        const linked = readdirSync(DOCS)
            .filter((file) => file.endsWith(".mdx"))
            .flatMap((file) => [...readFileSync(join(DOCS, file), "utf8").matchAll(LINKED_HEADING)].map(([heading]) => `${file}: ${heading}`));

        expect(linked).toEqual([]);
    });
});
