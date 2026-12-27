import { describe, expect, it } from "vitest";

import {
    CHUNK_TARGET_TOKENS,
    chunkText,
    EMBEDDING_INPUT_BUDGET,
    embeddingInput,
    estimateTokens,
    markPage,
    OVERSIZE_OVERLAP_RATIO,
    TABLE_SAMPLE_ROWS,
    TABLE_WHOLE_MAX_ROWS,
    withoutPageLines,
} from "./chunking";

/** The chunker as it was before headings: heading-less text must still come out exactly like this. */
const BLANK_LINE_RE = /\n\s*\n/;
const WHITESPACE_RE = /\s+/;
/** A half of a surrogate pair at the start or the end of a text: the mark of a cut through the middle of a character. */
const LONE_SURROGATE_EDGE_RE = /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u;

const legacyChunkText = (text: string): { content: string; index: number }[] => {
    const chunks: { content: string; index: number }[] = [];
    let currentChunk = "";
    let chunkIndex = 0;

    for (const paragraph of text.split(BLANK_LINE_RE)) {
        const trimmed = paragraph.trim();

        if (!trimmed) {
            continue;
        }

        if (estimateTokens(currentChunk) > 0 && estimateTokens(currentChunk) + estimateTokens(trimmed) > CHUNK_TARGET_TOKENS) {
            chunks.push({ content: currentChunk.trim(), index: chunkIndex });
            chunkIndex += 1;

            const words = currentChunk.trim().split(WHITESPACE_RE);
            const overlapWordCount = Math.min(Math.ceil(50 * 1.5), Math.floor(words.length / 3));

            currentChunk = overlapWordCount > 0 ? `${words.slice(-overlapWordCount).join(" ")}\n\n` : "";
        }

        currentChunk += (currentChunk ? "\n\n" : "") + trimmed;
    }

    if (currentChunk.trim()) {
        chunks.push({ content: currentChunk.trim(), index: chunkIndex });
    }

    return chunks;
};

const MARKDOWN = { markdown: true } as const;

const paragraph = (word: string, words = 120): string => Array.from({ length: words }, (_, i) => `${word}${String(i)}`).join(" ");

describe("chunkText", () => {
    it("chunks text without headings exactly as before", () => {
        const text = Array.from({ length: 12 }, (_, i) => paragraph(`p${String(i)}w`)).join("\n\n");

        expect(chunkText(text)).toEqual(legacyChunkText(text));
        expect(chunkText(text, MARKDOWN)).toEqual(legacyChunkText(text));
    });

    it("treats a # line with no heading syntax as plain text", () => {
        const text = "#hashtag is not a heading\n\nsecond paragraph";

        expect(chunkText(text)).toEqual(legacyChunkText(text));
    });

    it("returns nothing for blank text", () => {
        expect(chunkText("  \n\n ")).toEqual([]);
        expect(chunkText("  \n\n ", MARKDOWN)).toEqual([]);
    });

    it("keeps a code file's # comments in one chunk unless it is read as Markdown", () => {
        // A 1 KB python file: forty blocks, each opened by a comment line.
        const python = Array.from({ length: 40 }, (_, i) => `# step ${String(i)}\nvalue_${String(i)} = ${String(i)}`).join("\n\n");

        expect(chunkText(python)).toHaveLength(1);
        expect(chunkText(python)).toEqual(legacyChunkText(python));
        expect(chunkText(python, MARKDOWN)).toHaveLength(40);
    });

    it("starts a chunk at every heading and reports the heading path", () => {
        const chunks = chunkText("# Guide\n\nintro text\n\n## Limits\n\nrate limit text\n\n## Pricing\n\nprice text", MARKDOWN);

        expect(chunks.map((c) => c.sectionHeading)).toEqual(["Guide", "Guide > Limits", "Guide > Pricing"]);
        expect(chunks.map((c) => c.index)).toEqual([0, 1, 2]);
        expect(chunks[1]?.content).toBe("## Limits\n\nrate limit text");
    });

    it("pops back up the path when a shallower heading arrives", () => {
        const chunks = chunkText("# A\n\na\n\n## B\n\nb\n\n### C\n\nc\n\n# D\n\nd", MARKDOWN);

        expect(chunks.map((c) => c.sectionHeading)).toEqual(["A", "A > B", "A > B > C", "D"]);
    });

    it("keeps text before the first heading without a section", () => {
        const chunks = chunkText("preamble\n\n# Title\n\nbody", MARKDOWN);

        expect(chunks[0]).toEqual({ content: "preamble", index: 0 });
        expect(chunks[1]?.sectionHeading).toBe("Title");
    });

    it("hands a heading-only section to the section after it", () => {
        const chunks = chunkText("# Title\n## Sub\n\nbody", MARKDOWN);

        expect(chunks).toHaveLength(1);
        expect(chunks[0]).toMatchObject({ content: "# Title\n## Sub\n\nbody", sectionHeading: "Title > Sub" });
    });

    it("ignores # lines inside fenced code", () => {
        const chunks = chunkText("# Setup\n\n```sh\n# install deps\nnpm i\n```\n\nafter", MARKDOWN);

        expect(chunks).toHaveLength(1);
        expect(chunks[0]?.sectionHeading).toBe("Setup");
    });

    it("closes a fence only with a run at least as long as its opening", () => {
        // The ```` block holds a ``` line as code, so its # comment is not a heading.
        const chunks = chunkText("````md\n```\n# not a heading\n```\n````\n\n# Real", MARKDOWN);

        expect(chunks.map((c) => c.sectionHeading)).toEqual([undefined, "Real"]);
    });

    it("does not close a fence on a line with an info string", () => {
        // ```python is code inside the ``` block, so its # line is code too.
        const chunks = chunkText("```sh\n# install\n```python\n# still code\n```\n\n# After", MARKDOWN);

        expect(chunks.map((c) => c.sectionHeading)).toEqual([undefined, "After"]);
    });

    it("closes a fence only with its own marker character", () => {
        const chunks = chunkText("~~~\n# x\n```\n~~~\n\n# After", MARKDOWN);

        expect(chunks.map((c) => c.sectionHeading)).toEqual([undefined, "After"]);
    });

    it("does not treat a closer followed by text as a closer", () => {
        const chunks = chunkText("```\n# a\n``` extra\n# b", MARKDOWN);

        expect(chunks).toHaveLength(1);
        expect(chunks[0]?.sectionHeading).toBeUndefined();
    });

    it("closes a fence on a longer run of the same marker", () => {
        expect(chunkText("```\n# inside\n````\n\n# After", MARKDOWN).map((c) => c.sectionHeading)).toEqual([undefined, "After"]);
    });

    it("closes a fence on a closer indented by up to three spaces", () => {
        expect(chunkText("```\n# inside\n   ```\n\n# After", MARKDOWN).map((c) => c.sectionHeading)).toEqual([undefined, "After"]);
    });

    it("does not open a backtick fence whose info string holds a backtick", () => {
        // ```a`b is inline code, so the # line after it is a heading.
        const chunks = chunkText("```a`b\n# head\n\nbody", MARKDOWN);

        expect(chunks.map((c) => c.sectionHeading)).toEqual([undefined, "head"]);
    });

    it("reads a heading indented by up to three spaces", () => {
        expect(chunkText("   ## Indented\n\nbody", MARKDOWN)[0]?.sectionHeading).toBe("Indented");
    });

    it("does not read a heading indented by four spaces as one", () => {
        const chunks = chunkText("    # not a heading\n\nbody", MARKDOWN);

        expect(chunks).toHaveLength(1);
        expect(chunks[0]?.sectionHeading).toBeUndefined();
    });

    it("does not read a heading after a leading tab as one", () => {
        const chunks = chunkText("\t# not a heading\n\nbody", MARKDOWN);

        expect(chunks).toHaveLength(1);
        expect(chunks[0]?.sectionHeading).toBeUndefined();
    });

    it("keeps a trailing # that belongs to the title", () => {
        expect(chunkText("# Why C#\n\nbody", MARKDOWN)[0]?.sectionHeading).toBe("Why C#");
        expect(chunkText("## Closed ##\n\nbody", MARKDOWN)[0]?.sectionHeading).toBe("Closed");
    });

    it("splits an oversize section by size and never carries overlap across a heading", () => {
        const text = `# Big\n\n${Array.from({ length: 8 }, (_, i) => paragraph(`b${String(i)}w`)).join("\n\n")}\n\n# Next\n\nnext body`;
        const chunks = chunkText(text, MARKDOWN);
        const big = chunks.filter((c) => c.sectionHeading === "Big");
        const next = chunks.find((c) => c.sectionHeading === "Next");

        expect(big.length).toBeGreaterThan(1);
        expect(next?.content).toBe("# Next\n\nnext body");
        expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
    });

    it("caps a very long heading path", () => {
        const chunks = chunkText(`# ${"x".repeat(600)}\n\nbody`, MARKDOWN);

        expect(chunks[0]?.sectionHeading).toHaveLength(300);
    });
});

describe("page lines", () => {
    const pageOf = (n: number, body: string): string => markPage(n, body);
    const withoutPageText = (text: string): string => text.replaceAll(/PAGE \d+\n\n/gu, "");

    it("reads the page a chunk starts on and keeps the page lines out of its text", () => {
        const text = `${pageOf(1, "first page text")}\n\n${pageOf(2, "second page text")}`;

        expect(chunkText(text, MARKDOWN)).toStrictEqual([{ content: "first page text\n\nsecond page text", index: 0, pageNumber: 1, pageTo: 2 }]);
    });

    it("gives every chunk the same text as the page-less text, so page lines never move a boundary", () => {
        const pages = [1, 2, 3].map((n) => pageOf(n, Array.from({ length: 6 }, (_, i) => paragraph(`p${String(n)}_${String(i)}w`)).join("\n\n")));
        const text = pages.join("\n\n");
        const chunks = chunkText(text, MARKDOWN);

        expect(chunks.map((c) => c.content)).toStrictEqual(chunkText(withoutPageText(text), MARKDOWN).map((c) => c.content));
        expect(chunks.some((c) => c.content.includes(""))).toBe(false);
        expect(chunks.map((c) => c.pageNumber)).toStrictEqual([...chunks.map((c) => c.pageNumber)].toSorted((a, b) => (a ?? 0) - (b ?? 0)));
        expect(new Set(chunks.map((c) => c.pageNumber))).toStrictEqual(new Set([1, 2, 3]));
    });

    it("reports no page for text without page lines", () => {
        expect(chunkText("just text\n\nmore text", MARKDOWN)).toStrictEqual([{ content: "just text\n\nmore text", index: 0 }]);
    });

    it("returns no chunks for text that is only page lines", () => {
        expect(chunkText(`${markPage(1, "")}\n\n${markPage(2, "")}`, MARKDOWN)).toStrictEqual([]);
    });

    it("keeps a heading that ends a page with the section after it", () => {
        const chunks = chunkText(`${markPage(1, "# Title")}\n\n${markPage(2, "## Next\n\nbody")}`, MARKDOWN);

        expect(chunks).toStrictEqual([{ content: "# Title\n\n## Next\n\nbody", index: 0, pageNumber: 1, pageTo: 2, sectionHeading: "Title > Next" }]);
    });

    it("leaves page lines and headings in the text unless asked to read Markdown", () => {
        const text = markPage(1, "# Title\n\nbody");

        expect(chunkText(text)).toStrictEqual([{ content: text, index: 0 }]);
    });

    it("pins the page line format the ingest writes", () => {
        // The chunker reads the line markPage writes, and nothing else: the format is internal to the backend.
        expect(markPage(7, "body")).toBe("PAGE 7\n\nbody");
        expect(chunkText(markPage(7, "body"), MARKDOWN)).toStrictEqual([{ content: "body", index: 0, pageNumber: 7, pageTo: 7 }]);
    });

    it("strips the private-use code point from the text, so a document cannot forge a page", () => {
        const text = markPage(1, "before\nPAGE 9\n\nafter");

        expect(text.split("")).toHaveLength(2);
        expect(chunkText(text, MARKDOWN)).toStrictEqual([{ content: "before\nPAGE 9\n\nafter", index: 0, pageNumber: 1, pageTo: 1 }]);
    });

    it("reads a literal comment line as text, not as a page", () => {
        const chunks = chunkText("<!-- PAGE 2 -->\n\nbody", MARKDOWN);

        expect(chunks).toStrictEqual([{ content: "<!-- PAGE 2 -->\n\nbody", index: 0 }]);
    });
});

describe("a token with no break", () => {
    it("is cut into chunks that fit the embedding input, with the whole of it kept", () => {
        const word = "x".repeat(10_000);
        const chunks = chunkText(`intro\n\n${word}`, MARKDOWN);

        expect(chunks.length).toBeGreaterThan(4);

        for (const chunk of chunks) {
            expect(chunk.content.length).toBeLessThanOrEqual(EMBEDDING_INPUT_BUDGET);
        }

        expect(chunks.map((chunk) => chunk.content).join("")).toContain("x".repeat(1500));
    });

    it("is not cut inside a surrogate pair", () => {
        const chunks = chunkText("😀".repeat(5000), MARKDOWN);

        for (const chunk of chunks) {
            expect(chunk.content).not.toMatch(LONE_SURROGATE_EDGE_RE);
        }
    });
});

describe("embeddingInput", () => {
    it("puts the section path in front of the body", () => {
        expect(embeddingInput({ content: "text", sectionHeading: "A > B" }, 2000)).toBe("A > B\n\ntext");
    });

    it("is the body alone without a section", () => {
        expect(embeddingInput({ content: "text" }, 2000)).toBe("text");
    });

    it("cuts the body, not the heading path, to fit the budget", () => {
        const body = `${"x".repeat(2500)}TAIL`;
        const input = embeddingInput({ content: body, sectionHeading: "Guide" }, 2000);

        expect(input).toBe(`Guide\n\n${body.slice(0, 2000 - "Guide\n\n".length)}`);
        expect(input).toHaveLength(2000);
    });

    it("trims the heading path, never the body below its minimum, and stays within the budget", () => {
        const input = embeddingInput({ content: "x".repeat(1000), sectionHeading: "H".repeat(300) }, 300);

        expect(input).toBe(`${"H".repeat(100)}${"x".repeat(200)}`);
    });

    it("cuts a section-less input to the budget", () => {
        expect(embeddingInput({ content: "x".repeat(2500) }, 2000)).toHaveLength(2000);
    });

    it("embeds every chunk whole under the longest heading path, not only the first part of it", () => {
        // Paragraphs of 1500-1900 characters: each is a chunk of its own, and the longest sits past the old 1698-character body.
        const paragraphs = Array.from({ length: 6 }, (_, i) => `p${String(i)} ${"x".repeat(1500 + ((i * 137) % 400))}`);
        const chunks = chunkText(`# ${"H".repeat(600)}\n\n${paragraphs.join("\n\n")}`, MARKDOWN);

        expect(Math.max(...chunks.map((c) => c.content.length))).toBeGreaterThan(1698);

        for (const chunk of chunks) {
            const input = embeddingInput(chunk, EMBEDDING_INPUT_BUDGET);

            expect(input.length).toBeLessThanOrEqual(EMBEDDING_INPUT_BUDGET);
            expect(input.endsWith(chunk.content)).toBe(true);
        }
    });
});

describe("chunkText headings and pages are separate switches", () => {
    const text = `${markPage(1, "# Slide title\n\nbody one")}\n\n${markPage(2, "body two")}`;

    it("reads page lines without reading a '# ' line as a heading (slide text)", () => {
        const chunks = chunkText(text, { pages: true });

        expect(chunks.every((chunk) => chunk.sectionHeading === undefined)).toBe(true);
        expect(chunks[0]?.content).toContain("# Slide title");
        expect(chunks.map((chunk) => chunk.pageNumber)).toEqual([1]);
        expect(chunks.map((chunk) => chunk.content).join("")).not.toContain("");
    });

    it("reads headings without reading a literal comment line as a page (a Markdown file)", () => {
        const chunks = chunkText("# Title\n\nbody\n\n<!-- PAGE 2 -->\n\nmore", { headings: true });

        expect(chunks[0]?.sectionHeading).toBe("Title");
        expect(chunks[0]?.pageNumber).toBeUndefined();
        expect(chunks[0]?.content).toContain("<!-- PAGE 2 -->");
    });

    it("still takes `markdown` as both", () => {
        expect(chunkText(text, { markdown: true })[0]).toMatchObject({ pageNumber: 1, sectionHeading: "Slide title" });
    });
});

describe("setext headings", () => {
    const headings = (text: string): (string | undefined)[] => chunkText(text, { headings: true }).map((chunk) => chunk.sectionHeading);

    it("reads '===' under a paragraph line as a level-1 heading, split before that line", () => {
        const chunks = chunkText("Intro text\n\nTitle\n=====\n\nBody text", { headings: true });

        expect(chunks).toStrictEqual([
            { content: "Intro text", index: 0 },
            { content: "Title\n=====\n\nBody text", index: 1, sectionHeading: "Title" },
        ]);
    });

    it("reads '---' under a paragraph line as a level-2 heading under its parent", () => {
        const chunks = chunkText("# Top\n\nintro\n\nSub\n---\n\nbody", { headings: true });

        expect(chunks.map((chunk) => chunk.sectionHeading)).toStrictEqual(["Top", "Top > Sub"]);
        expect(chunks[1]?.content).toBe("Sub\n---\n\nbody");
    });

    it("keeps a thematic break after a blank line out of the headings", () => {
        expect(headings("Para one\n\n---\n\nPara two")).toStrictEqual([undefined]);
        expect(headings("Para one\n\n===\n\nPara two")).toStrictEqual([undefined]);
    });

    it("keeps YAML front matter out of the headings", () => {
        const chunks = chunkText("---\ntitle: Guide\nauthor: Ada\n---\n\nBody text", { headings: true });

        expect(chunks).toHaveLength(1);
        expect(chunks[0]?.sectionHeading).toBeUndefined();
        expect(chunks[0]?.content).toContain("author: Ada");
    });

    it("does not read a '# comment' inside front matter as a heading", () => {
        const chunks = chunkText("---\ntitle: Guide\n# draft note\n---\n\nBody text", { headings: true });

        expect(chunks).toHaveLength(1);
        expect(chunks[0]?.sectionHeading).toBeUndefined();
        expect(chunks[0]?.content).toContain("# draft note");
    });

    it("still reads a heading right after the front matter", () => {
        const chunks = chunkText("---\ntitle: Guide\n---\n\n# Real heading\n\nBody", { headings: true });

        expect(chunks.at(-1)?.sectionHeading).toBe("Real heading");
    });

    it("keeps a table row out of the headings", () => {
        expect(headings("| Name | Score |\n---")).toStrictEqual([undefined]);
    });

    it("keeps a list item out of the headings", () => {
        for (const item of ["- item one", "* star", "+ plus", "1. first", "2) second"]) {
            expect(headings(`${item}\n---\n\nbody`)).toStrictEqual([undefined]);
            expect(headings(`${item}\n===\n\nbody`)).toStrictEqual([undefined]);
        }
    });

    it("keeps a fenced code block out of the headings", () => {
        expect(headings("```\nTitle\n=====\n```\n\nafter")).toStrictEqual([undefined]);
        expect(headings("~~~\nTitle\n---\n~~~\n\nafter")).toStrictEqual([undefined]);
    });

    it("does not underline an ATX heading", () => {
        const chunks = chunkText("# Title\n=====\n\nbody", { headings: true });

        expect(chunks).toStrictEqual([{ content: "# Title\n=====\n\nbody", index: 0, sectionHeading: "Title" }]);
    });

    it("does not underline a line the ingest appends its tables under", () => {
        const chunks = chunkText("Body text\n\n---\n## Extracted Tables\n\n### Table 1\n| a |", { headings: true });

        expect(chunks[0]).toStrictEqual({ content: "Body text\n\n---", index: 0 });
        expect(chunks.map((chunk) => chunk.sectionHeading)).toStrictEqual([undefined, "Extracted Tables > Table 1"]);
    });

    it("does not underline an indented (code) line", () => {
        const chunks = chunkText("    code line\n---", { headings: true });

        expect(chunks).toStrictEqual([{ content: "code line\n---", index: 0 }]);
    });

    it("reads only the last line of a multi-line paragraph as the heading", () => {
        const chunks = chunkText("First line\nSecond line\n===\n\nbody", { headings: true });

        expect(chunks).toStrictEqual([
            { content: "First line", index: 0 },
            { content: "Second line\n===\n\nbody", index: 1, sectionHeading: "Second line" },
        ]);
    });

    it("folds a setext title with no body into the section after it", () => {
        const chunks = chunkText("Title\n===\n\n## Sub\n\nbody", { headings: true });

        expect(chunks).toStrictEqual([{ content: "Title\n===\n\n## Sub\n\nbody", index: 0, sectionHeading: "Title > Sub" }]);
    });

    it("reads nothing as a setext heading without the headings option", () => {
        expect(chunkText("Title\n=====\n\nbody")).toStrictEqual([{ content: "Title\n=====\n\nbody", index: 0 }]);
    });
});

describe("withoutPageLines", () => {
    it("drops the page lines and keeps the rest, for the summary prompt", () => {
        const text = `${markPage(1, "First page.")}\n\n${markPage(2, "Second page.")}`;

        expect(withoutPageLines(text)).toBe("\nFirst page.\n\n\nSecond page.");
        expect(withoutPageLines(text)).not.toContain("\u{E000}");
        expect(withoutPageLines("plain text")).toBe("plain text");
    });
});

const tableOf = (rows: number): string =>
    [
        "| id | name | note |",
        "| --- | --- | --- |",
        ...Array.from({ length: rows }, (_, i) => `| ${String(i + 1)} | item${String(i + 1)} | ${"x".repeat(30)} |`),
    ].join("\n");

describe("structure-aware chunks", () => {
    it("names the heading path of each chunk", () => {
        const text = "# Guide\n\nIntro.\n\n## Limits\n\nLimit text.\n\n### Rates\n\nRate text.\n\n## Billing\n\nBill text.";
        const paths = chunkText(text, MARKDOWN).map((chunk) => chunk.sectionHeading);

        expect(paths).toEqual(["Guide", "Guide > Limits", "Guide > Limits > Rates", "Guide > Billing"]);
    });

    it("groups small blocks of a section up to the chunk size", () => {
        const text = `# A\n\n${Array.from({ length: 6 }, (_, i) => paragraph(`g${String(i)}w`)).join("\n\n")}`;
        const chunks = chunkText(text, MARKDOWN);

        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks.length).toBeLessThan(6);
        expect(chunks.every((chunk) => estimateTokens(chunk.content) <= CHUNK_TARGET_TOKENS + 60)).toBe(true);
    });

    it("splits a paragraph over the size at sentence ends, each piece starting with the end of the one before", () => {
        const sentences = Array.from({ length: 120 }, (_, i) => `Sentence number ${String(i)} says something about topic ${String(i)}.`);
        const chunks = chunkText(sentences.join(" "), MARKDOWN);

        expect(chunks.length).toBeGreaterThan(1);

        for (const chunk of chunks) {
            expect(estimateTokens(chunk.content)).toBeLessThanOrEqual(CHUNK_TARGET_TOKENS);
            expect(chunk.content.endsWith(".")).toBe(true);
        }

        const first = chunks[0]!.content;
        const second = chunks[1]!.content;
        const lastSentence = first.slice(first.lastIndexOf("Sentence"));

        expect(second.startsWith("Sentence")).toBe(true);
        expect(second.includes(lastSentence)).toBe(true);
        expect(OVERSIZE_OVERLAP_RATIO).toBeGreaterThan(0);
    });

    it("keeps a table that fits the chunk size in one piece", () => {
        const table = tableOf(40);
        const chunks = chunkText(`# Data\n\nBefore.\n\n${table}\n\nAfter.`, MARKDOWN);
        const holding = chunks.filter((chunk) => chunk.content.includes("| 1 | item1 |"));

        expect(holding).toHaveLength(1);
        expect(holding[0]!.content).toContain(table);
    });

    it("turns a 250-row table into a summary chunk and row ranges that repeat the header", () => {
        const chunks = chunkText(`# Data\n\n${tableOf(250)}`, MARKDOWN);
        const [summary, ...ranges] = chunks;

        expect(summary!.content).toContain("| id | name | note |");
        expect(summary!.content).toContain("250 rows × 3 columns");
        expect(summary!.content).toContain(`| ${String(TABLE_SAMPLE_ROWS)} | item${String(TABLE_SAMPLE_ROWS)} |`);
        expect(summary!.content).not.toContain(`| ${String(TABLE_SAMPLE_ROWS + 1)} | item`);
        // The ranges start where the sample ended: no row is stored in two chunks.
        expect(ranges[0]!.content).toContain(`| ${String(TABLE_SAMPLE_ROWS + 1)} | item${String(TABLE_SAMPLE_ROWS + 1)} |`);
        expect(
            ranges
                .map((range) => range.content)
                .join("\n")
                .match(/\| item\d+ \|/gu),
        ).toHaveLength(250 - TABLE_SAMPLE_ROWS);

        for (const range of ranges) {
            expect(range.content.startsWith("| id | name | note |\n| --- | --- | --- |\n")).toBe(true);
            expect(range.sectionHeading).toBe("Data");

            expect(range.content.split("\n").every((line) => line === "" || line.endsWith("|") || line.startsWith("Rows "))).toBe(true);
        }
    });

    it("reports the page a chunk starts and ends on", () => {
        const text = [markPage(3, paragraph("a", 200)), markPage(4, paragraph("b", 200)), markPage(5, paragraph("c", 200))].join("\n\n");
        const chunks = chunkText(text, MARKDOWN);

        expect(chunks[0]).toMatchObject({ pageNumber: 3 });
        expect(chunks.some((chunk) => chunk.pageNumber !== chunk.pageTo)).toBe(true);
        expect(chunks.at(-1)).toMatchObject({ pageTo: 5 });

        for (const chunk of chunks) {
            expect(chunk.pageTo).toBeGreaterThanOrEqual(chunk.pageNumber!);
            expect(chunk.content).not.toContain("PAGE");
        }
    });

    it("gives text with neither headings nor pages no page and no section", () => {
        const chunks = chunkText(Array.from({ length: 8 }, (_, i) => paragraph(`q${String(i)}w`)).join("\n\n"));

        expect(chunks.every((chunk) => chunk.pageNumber === undefined && chunk.pageTo === undefined && chunk.sectionHeading === undefined)).toBe(true);
    });
});

describe("short tall tables", () => {
    it("treats a table over the row limit as big even when its rows are short", () => {
        const rows = Array.from({ length: TABLE_WHOLE_MAX_ROWS + 1 }, (_, i) => `| ${String(i)} |`);
        const chunks = chunkText(["| n |", "| - |", ...rows].join("\n"), MARKDOWN);

        expect(chunks[0]!.content).toContain(`${String(TABLE_WHOLE_MAX_ROWS + 1)} rows × 1 columns`);
    });
});

const WIDE = (i: number): string => `| ${String(i)} | ${"w".repeat(80)} | ${"v".repeat(80)} |`;
const wideTable = (rows: number): string => ["| id | a | b |", "| --- | --- | --- |", ...Array.from({ length: rows }, (_, i) => WIDE(i + 1))].join("\n");
const LIMIT_CHARS = CHUNK_TARGET_TOKENS * 4;
const CSV_LINE_RE = /^(?:id|\d+),/u;
const MD_ONLY = { headings: true, pages: false } as const;

describe("tables in Markdown without pages", () => {
    it("keeps a 60-row table out of the middle of a row", () => {
        const chunks = chunkText(`# T\n\n${tableOf(60)}`, MD_ONLY);

        expect(chunks.length).toBeGreaterThan(0);

        for (const chunk of chunks) {
            expect(
                chunk.content
                    .split("\n")
                    .filter((line) => line.startsWith("|"))
                    .every((line) => line.endsWith("|")),
            ).toBe(true);
        }
    });

    it("gives a 150-row table a summary and ranges, as in paged Markdown", () => {
        const chunks = chunkText(`# T\n\n${tableOf(150)}`, MD_ONLY);

        expect(chunks[0]!.content).toContain("150 rows × 3 columns");

        for (const chunk of chunks) {
            expect(chunk.content).toContain("| id | name | note |\n| --- | --- | --- |");
        }
    });

    it("sizes row ranges by the chunk size, so a wide table does not make one huge chunk", () => {
        const chunks = chunkText(wideTable(250), MD_ONLY);

        expect(chunks.length).toBeGreaterThan(10);

        for (const chunk of chunks) {
            expect(chunk.content.length).toBeLessThanOrEqual(LIMIT_CHARS + 50);
            expect(chunk.content.startsWith("| id | a | b |\n| --- | --- | --- |")).toBe(true);
        }

        expect(chunks[0]!.content).toContain("250 rows × 3 columns");
        expect(
            chunks
                .map((chunk) => chunk.content)
                .join("\n")
                .match(/\| 7 \| w/gu),
        ).toHaveLength(1);
    });

    it("splits a 100-row wide table that is over the chunk size at row ends", () => {
        const chunks = chunkText(wideTable(100), MD_ONLY);

        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks.every((chunk) => chunk.content.length <= LIMIT_CHARS + 50)).toBe(true);
    });

    it("reads a table without outer pipes and counts a cell with an escaped pipe once", () => {
        const rows = Array.from({ length: 120 }, (_, i) => String.raw`${String(i)} | a\|b`);
        const chunks = chunkText(`a | b\n--- | ---\n${rows.join("\n")}`, MD_ONLY);

        expect(chunks[0]!.content).toContain("120 rows × 2 columns");
    });

    it("finds a table under a heading line with no blank line between", () => {
        const chunks = chunkText(`### Table 1\n${tableOf(150)}`, { headings: true, pages: true });

        expect(chunks[0]!.content.startsWith("### Table 1")).toBe(true);
        expect(chunks[0]!.content).toContain("150 rows × 3 columns");
    });

    it("gives a table on an earlier page its own page, not the one before it", () => {
        const text = `${markPage(9, "Body text.")}\n\n${markPage(2, tableOf(150))}`;
        const [first, ...rest] = chunkText(text, { headings: true, pages: true });

        expect(first).toMatchObject({ pageNumber: 9, pageTo: 9 });
        expect(rest.every((chunk) => chunk.pageNumber === 2 && chunk.pageTo === 2)).toBe(true);
    });
});

describe("oversized paragraphs keep their line breaks", () => {
    it("keeps the lines of code with no blank line", () => {
        const code = Array.from({ length: 120 }, (_, i) => `const value${String(i)} = compute(${String(i)});`).join("\n");
        const chunks = chunkText(code);

        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks.every((chunk) => chunk.content.includes("\n"))).toBe(true);
        expect(chunks.every((chunk) => chunk.content.split("\n").every((line) => line.startsWith("const ")))).toBe(true);
    });

    it("keeps CSV rows whole", () => {
        const csv = ["id,name,note", ...Array.from({ length: 300 }, (_, i) => `${String(i)},name${String(i)},note ${String(i)}`)].join("\n");
        const chunks = chunkText(csv);

        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks.every((chunk) => chunk.content.split("\n").every((line) => CSV_LINE_RE.test(line)))).toBe(true);
    });

    it("cuts a long prose paragraph at sentence ends and keeps its spaces", () => {
        const prose = Array.from({ length: 120 }, (_, i) => `Sentence ${String(i)} says something useful.`).join(" ");
        const chunks = chunkText(prose);

        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks.every((chunk) => chunk.content.endsWith("."))).toBe(true);
        expect(chunks[0]!.content).toContain("Sentence 0 says something useful. Sentence 1 says");
    });
});
