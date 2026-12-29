import { describe, expect, it } from "vitest";

import { htmlToMarkdown, markdownToHTML } from "./tiptap-markdown";

describe("tildes in a document", () => {
    it("keeps two ranges as text when it is opened and saved", () => {
        const html = markdownToHTML("It takes 5~10 minutes, or 15~20");

        expect(html).toBe("<p>It takes 5~10 minutes, or 15~20</p>\n");
        expect(markdownToHTML(htmlToMarkdown(html))).toBe(html);
    });

    it("strikes out text between two tildes", () => {
        expect(markdownToHTML("~~old~~ new")).toBe("<p><del>old</del> new</p>\n");
    });
});
