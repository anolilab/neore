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
    it("hold no link, in any page or folder", () => {
        // Every `.mdx` under docs/, subfolders too: the site publishes `**/*.mdx` (`source.config.ts`).
        const linked = readdirSync(DOCS, { recursive: true, encoding: "utf8" })
            .filter((file) => file.endsWith(".mdx") && !file.includes("node_modules"))
            .flatMap((file) => [...readFileSync(join(DOCS, file), "utf8").matchAll(LINKED_HEADING)].map(([heading]) => `${file}: ${heading}`));

        expect(linked).toEqual([]);
    });
});
