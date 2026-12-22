import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const DOCS = join(import.meta.dirname, "../../../../docs");

const HEADING = /^#{1,6} /;
const HTML_LINK = /<(?:a\s|https?:)[^>]*>/;

// A Markdown link has a `[` before a `](` (inline `[text](url)`) or a `][` (reference `[text][label]`); checked with string
// searches on the heading's own line, so an earlier bracket (`Arrays [0] and [Chat](/docs/chat)`) does not hide it.
const hasMarkdownLink = (line: string): boolean => ["](", "]["].some((marker) => line.lastIndexOf("[", line.indexOf(marker)) !== -1 && line.includes(marker));

// A heading line holds a link in Markdown (above) or HTML: an autolink `<https://…>` or an `<a>` tag.
const linkedHeadings = (text: string): string[] => text.split("\n").filter((line) => HEADING.test(line) && (hasMarkdownLink(line) || HTML_LINK.test(line)));

/**
 * The page's table of contents wraps each heading's text in its own link, so a heading that is a link makes a link inside a
 * link: invalid HTML and a hydration error on the page.
 */
describe("docs headings", () => {
    it("are found in every form of link, and not in plain text", () => {
        expect(linkedHeadings("### [Chat](/docs/chat)")).toHaveLength(1);
        expect(linkedHeadings("### Use [Chat](/docs/chat) now")).toHaveLength(1);
        expect(linkedHeadings("### [Chat][chat]")).toHaveLength(1);
        expect(linkedHeadings("### [Chat][]")).toHaveLength(1);
        expect(linkedHeadings("### <https://example.com>")).toHaveLength(1);
        expect(linkedHeadings('### <a href="/docs/chat">Chat</a>')).toHaveLength(1);
        expect(linkedHeadings("### Arrays [0] and [Chat](/docs/chat)")).toHaveLength(1);
        expect(linkedHeadings("### [0] then [Chat][chat]")).toHaveLength(1);
        expect(linkedHeadings("### Chat")).toHaveLength(0);
        expect(linkedHeadings("### Arrays [0] and <b>bold</b>")).toHaveLength(0);
        expect(linkedHeadings("Not a heading [Chat](/docs/chat)")).toHaveLength(0);
    });

    it("hold no link, in any page or folder", () => {
        // Every `.mdx` under docs/, subfolders too: the site publishes `**/*.mdx` (`docs-collection.ts`).
        const linked = readdirSync(DOCS, { encoding: "utf8", recursive: true })
            .filter((file) => file.endsWith(".mdx") && !file.includes("node_modules"))
            .flatMap((file) => linkedHeadings(readFileSync(join(DOCS, file), "utf8")).map((heading) => `${file}: ${heading}`));

        expect(linked).toEqual([]);
    });
});
