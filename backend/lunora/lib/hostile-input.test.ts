/**
 * Every parser or matcher that reads content from outside (a fetched page, a pasted or uploaded document, a webhook body) gets
 * its worst input here. A row asserts a count of the work (characters read, from the parser's `stats` seam) or a cap on the
 * result, never a time: a pattern that backtracks badly shows up as a count over the bound, or as a run that does not end.
 *
 * A parser with no row fails the guard at the bottom: add the file to `ROWS`, or to `NOT_HOSTILE` with the reason.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

import { chunkText, EMBEDDING_INPUT_BUDGET } from "../knowledge/chunking";
import { htmlTitle, htmlToText, type ReadStats } from "../knowledge/sources";
import { MemoryFileError, parseMemoryFile } from "../memory/import-file-logic";
import { MAX_WECHAT_MESSAGE_CHARS, parseWeChatMessage, readXmlField } from "../messenger/platforms/wechat";
import { parseBundleMarkdown } from "../skills/bundle-format";
import { parseSkillMarkdown } from "../skills/markdown";
import { pageComparableText, parsePageSelector, selectElementHtml } from "../triggers/event-sources/page-extract";

/** A worst input. `reaches` marks one that must get to the parser's real work: its result is not empty. */
type Case = readonly [label: string, make: () => string, reaches?: true];

/** The page sizes the cases are cut to: a count of repeats, not bytes. */
const MANY = 100_000;
const SOME = 50_000;

/** Worst inputs of a markup reader, by what they do to it. */
const MARKUP: ReadonlyArray<Case> = [
    ["100,000 anchors", () => '<a href="https://example.com/x">link</a> '.repeat(MANY)],
    ["100,000 elements never closed", () => "<div>".repeat(MANY)],
    ["deep nesting, closed", () => `${"<div><b>".repeat(SOME)}x${"</b></div>".repeat(SOME)}`],
    ["script that never ends", () => "<script>".repeat(MANY)],
    ["script tags that never end", () => "<script ".repeat(SOME)],
    ["style that never ends", () => "<style>x".repeat(MANY)],
    ["svg that never ends", () => "<svg>".repeat(MANY)],
    ["comment that never ends", () => "<!--".repeat(MANY)],
    ["headings that never end", () => "<h1 ".repeat(SOME)],
    ["list items that never end", () => "<li ".repeat(SOME)],
    ["50,000 list entries", () => "<ul>".concat("<li>entry</li>".repeat(SOME), "</ul>")],
    ["50,000 table cells", () => `<table><tr>${"<td>c</td>".repeat(SOME)}</tr></table>`],
    ["title that never ends", () => "<title>".repeat(MANY)],
    ["title tags that never end", () => "<title ".repeat(SOME)],
    ["one line of 1 MB", () => "word ".repeat(200_000)],
    ["1 MB of '<'", () => "<".repeat(1_000_000)],
    ["1 MB of '< '", () => "< ".repeat(500_000)],
    ["50,000 quotes that never close", () => '<a b="'.repeat(SOME)],
    ["50,000 quotes that close in the next tag", () => "<a b='x>".repeat(SOME)],
    ["50,000 quoted '>' and a last quote that never closes", () => `${"<a ='>'".repeat(SOME)}="`],
    ["entities past the last code point", () => "&#99999999;&#xFFFFFFFF;".repeat(SOME)],
];

/** A document of one shape, as text to chunk: the chunker runs on every page and file that is ingested. */
const DOCUMENTS: ReadonlyArray<Case> = [
    ["one line of 1 MB", () => "word ".repeat(200_000)],
    ["one word of 1 MB", () => "x".repeat(1_000_000)],
    ["50,000 list entries", () => "- item\n".repeat(SOME)],
    ["100,000 blank lines", () => "\n\n".repeat(MANY)],
    ["100,000 code fences", () => "```\n".repeat(MANY)],
    ["50,000 headings", () => "# h\n".repeat(SOME)],
    ["50,000 setext underlines", () => "a\n---\n".repeat(SOME)],
    ["a table of 50,000 rows", () => `| a | b |\n|---|---|\n${"| 1 | 2 |\n".repeat(SOME)}`],
];

interface Row {
    cases: ReadonlyArray<Case>;
    /** The module under test, from `backend/lunora`. The guard compares it with the files that read markup. */
    file: string;
    /** What one run did: `work` is a count the parser reports, `size` the size of what it returned. */
    measure: (input: string) => { cap: number; count: number; kind: "reads" | "size" };
    /** The entry point and the inputs it is run on. */
    name: string;
}

const reads =
    (run: (input: string, stats: ReadStats) => unknown, factor = 4) =>
    (input: string) => {
        const stats: ReadStats = { read: 0 };

        run(input, stats);

        return { cap: factor * input.length, count: stats.read, kind: "reads" as const };
    };

const size = (run: (input: string) => number, cap: (input: string) => number) => (input: string) => {
    return {
        cap: cap(input),
        count: run(input),
        kind: "size" as const,
    };
};

const SKILL_LIMIT_BYTES = 64 * 1024;
const BUNDLE_LIMIT_BYTES = 512 * 1024;
const MEMORY_FILE_LIMIT_BYTES = 500_000;

/** A decrypted WeChat text message with `fields` after the ones a message needs. */
const wechat = (fields: string): string =>
    `<xml><ToUserName>a</ToUserName><FromUserName>u</FromUserName><MsgType>text</MsgType><MsgId>1</MsgId>${fields}</xml>`;

const ROWS: ReadonlyArray<Row> = [
    { cases: MARKUP, file: "knowledge/sources.ts", measure: reads(htmlToText), name: "htmlToText" },
    { cases: MARKUP, file: "knowledge/sources.ts", measure: reads(htmlTitle), name: "htmlTitle" },
    {
        cases: MARKUP,
        file: "triggers/event-sources/page-extract.ts",
        // The watcher compares the text of the element a selector names, a page inside one here: it ends, and holds no more than the page.
        measure: size(
            (input) => {
                const page = `<div class="a">${input}</div>`;

                return (
                    (pageComparableText(page, parsePageSelector("div.a")) ?? "").length + (selectElementHtml(page, parsePageSelector("div") ?? {}) ?? "").length
                );
            },
            (input) => 2 * input.length + 64,
        ),
        name: "pageComparableText, selectElementHtml",
    },
    {
        cases: DOCUMENTS,
        file: "knowledge/chunking.ts",
        // Chunks overlap and repeat their headings, so they hold more than the text, never twice as much; and every one fits the embedding input.
        measure: size(
            (input) => {
                const chunks = chunkText(input, { markdown: true });

                return chunks.some((chunk) => chunk.content.length > EMBEDDING_INPUT_BUDGET)
                    ? Infinity
                    : chunks.reduce((sum, chunk) => sum + chunk.content.length, 0);
            },
            (input) => 2 * input.length + EMBEDDING_INPUT_BUDGET,
        ),
        name: "chunkText",
    },
    {
        cases: [
            ["1 MB, refused by size", () => `---\nname: a\n---\n${"x".repeat(1_000_000)}`],
            ["front matter of 50,000 keys", () => `---\nname: a\n${"k: v\n".repeat(SOME)}---\nbody`],
            ["at the size limit: keys", () => `---\nname: a\ndescription: d\n${"k: v\n".repeat(SKILL_LIMIT_BYTES / 5 - 10)}---\nbody`],
            ["at the size limit: list entries", () => `---\nname: a\ntags:\n${"  - x\n".repeat(SKILL_LIMIT_BYTES / 6 - 10)}---\nbody`],
            ["at the size limit: block scalar lines", () => `---\nname: a\ndescription: |\n${"  x\n".repeat(SKILL_LIMIT_BYTES / 4 - 10)}---\nbody`],
            ["at the size limit: dashes", () => `---\n${"--- \n".repeat(SKILL_LIMIT_BYTES / 5 - 10)}`],
        ],
        file: "skills/markdown.ts",
        measure: size(
            (input) => JSON.stringify(parseSkillMarkdown(input)).length,
            // A refusal names its reason; a skill is read at most to its own limits (instructions, description, files).
            () => 3 * SKILL_LIMIT_BYTES,
        ),
        name: "parseSkillMarkdown",
    },
    {
        cases: [
            ["1 MB, refused by size", () => `---\nbundle: 1\n---\n${"## skill\n".repeat(200_000)}`],
            ["at the size limit: sections", () => `---\nbundle: 1\n---\n${"## skill\n".repeat(BUNDLE_LIMIT_BYTES / 9 - 10)}`],
            ["at the size limit: code fences", () => `---\nbundle: 1\n---\n${"```\n".repeat(BUNDLE_LIMIT_BYTES / 4 - 10)}`],
        ],
        file: "skills/bundle-format.ts",
        measure: size(
            (input) => JSON.stringify(parseBundleMarkdown(input)).length,
            () => 3 * BUNDLE_LIMIT_BYTES,
        ),
        name: "parseBundleMarkdown",
    },
    {
        cases: [
            ["one line of 1 MB", () => "x ".repeat(500_000)],
            ["50,000 list entries (text)", () => "- a fact about the person\n".repeat(SOME)],
            ["50,000 entries (JSON)", () => `[${'"a fact about the person",'.repeat(SOME)}"z"]`],
            ["entry of nested tag fragments", () => "<new_fact<new_fact>".repeat(25_000)],
            ["at the size limit: list entries", () => "- a fact about the person\n".repeat(MEMORY_FILE_LIMIT_BYTES / 26 - 10)],
            [
                "5,000 valid entries, the most a file may hold",
                () => Array.from({ length: 5000 }, (_, index) => `- Likes tea number ${String(index)} in the morning`).join("\n"),
                true,
            ],
        ],
        file: "memory/import-file-logic.ts",
        // A file over the size or the entry limit is refused outright; a smaller one keeps at most the entries limit.
        measure: size(
            (input) => {
                try {
                    return parseMemoryFile(input, input.startsWith("[") ? "json" : "text").entries;
                } catch (error) {
                    if (error instanceof MemoryFileError) {
                        return 0;
                    }

                    throw error;
                }
            },
            () => 5000,
        ),
        name: "parseMemoryFile",
    },
    {
        cases: [
            ["1 MB of white space after the opening tag", () => `<xml><Encrypt>${" ".repeat(1_000_000)}`],
            ["1 MB of white space around a text", () => `<xml><Encrypt>${" ".repeat(500_000)}x${" ".repeat(500_000)}</Encrypt></xml>`],
            ["an opening tag that never ends, repeated", () => "<Encrypt".repeat(SOME * 2)],
            ["an element opened 100,000 times", () => "<Encrypt>".repeat(MANY)],
            ["a CDATA that never closes, repeated", () => "<Encrypt><![CDATA[a".repeat(SOME)],
            ["openers before one CDATA end that 1 MB of white space follows", () => `${"<Encrypt><![CDATA[".repeat(10_000)}]]>${" ".repeat(1_000_000)}`],
        ],
        file: "messenger/platforms/wechat.ts",
        // The webhook reads this field from the body before its signature is checked.
        measure: reads((input, stats) => readXmlField(input, "Encrypt", stats)),
        name: "readXmlField",
    },
    {
        cases: [
            ["a message of 1 MB, refused", () => wechat(`<Content><![CDATA[a`.repeat(SOME))],
            ["a CDATA that never ends, repeated up to the limit", () => wechat("<Content><![CDATA[a".repeat(Math.floor(MAX_WECHAT_MESSAGE_CHARS / 19) - 20))],
            ["a field repeated up to the limit", () => wechat("<Content>".repeat(Math.floor(MAX_WECHAT_MESSAGE_CHARS / 9) - 20))],
            ["a text up to the limit", () => wechat(`<Content>${"a".repeat(MAX_WECHAT_MESSAGE_CHARS - 200)}</Content>`), true],
        ],
        file: "messenger/platforms/wechat.ts",
        // A message is a text and the fields next to it: what it keeps is no more than the body it came from.
        measure: size(
            (input) => JSON.stringify(parseWeChatMessage(input) ?? "").length,
            // A body over the limit is refused: no message.
            (input) => (input.length > MAX_WECHAT_MESSAGE_CHARS ? 2 : input.length),
        ),
        name: "parseWeChatMessage",
    },
];

/** A pattern that reads angle-bracket markup and runs to a character class it does not stop at: `<x[^>]*>`, `<x>[\s\S]*?</x>`. */
const REGEX_LITERAL = /\/(?![/*])(?:\\.|\[(?:\\.|[^\]\n\\])*\]|[^/\n\\[])+\/[dgimsuvy]*/gu;
const OPENS_A_TAG = /(?<!\(\?)(?<!\\)<[\\/!a-zA-Z([]/u;
const RUNS_ON = /\[\^[<>]|\[\\s\\S\]\*\?|\.\*\?|\.\+\?/u;
const SOURCE_FILE = /\.tsx?$/u;
const NOT_SOURCE = /\.(?:test|stories|fixture|guard\.test)\.tsx?$/u;
const COMMENT_LINE = /^\s*(?:\/\/|\*|\/\*)/u;
const BUILDS_A_PATTERN = /RegExp\(|String\.raw/u;
const SKIPPED_DIRECTORIES = new Set(["_generated", "dist", "node_modules"]);

describe("hostile input", () => {
    for (const row of ROWS) {
        describe(`${row.name} (${row.file})`, () => {
            it.each(row.cases.map(([label, make, reaches]) => [label, make, reaches] as const))("holds its work to a bound on %s", (_label, make, reaches) => {
                const input = make();
                const { cap, count, kind } = row.measure(input);

                expect(count, kind === "reads" ? "characters read" : "result size").toBeLessThanOrEqual(cap);

                // A parser that reports nothing has not read the page: its row would pass whatever it does.
                if (kind === "reads" || reaches) {
                    expect(count).toBeGreaterThan(0);
                }
            });
        });
    }
});

describe("hostile input: the table covers every reader of markup", () => {
    const roots = [join(import.meta.dirname, ".."), join(import.meta.dirname, "../../../services"), join(import.meta.dirname, "../../../packages/ai/src")];
    const repoRoot = join(import.meta.dirname, "../../..");

    const sourceFiles = (directory: string, found: string[] = []): string[] => {
        for (const entry of readdirSync(directory)) {
            if (SKIPPED_DIRECTORIES.has(entry)) {
                continue;
            }

            const path = join(directory, entry);

            if (statSync(path).isDirectory()) {
                sourceFiles(path, found);
            } else if (SOURCE_FILE.test(entry) && !NOT_SOURCE.test(entry)) {
                found.push(path);
            }
        }

        return found;
    };

    const readsMarkup = (text: string): boolean =>
        text.split("\n").some((line) => {
            if (COMMENT_LINE.test(line)) {
                return false;
            }

            const patterns = [...line.matchAll(REGEX_LITERAL)].map((match) => match[0]);

            if (BUILDS_A_PATTERN.test(line)) {
                patterns.push(line);
            }

            return patterns.some((pattern) => OPENS_A_TAG.test(pattern) && RUNS_ON.test(pattern));
        });

    /** Files that match the shape above and have no row, with the reason. */
    const NOT_HOSTILE: Readonly<Record<string, string>> = {
        "backend/lunora/acp/lib/reply.ts": "reads a coding agent's reply, which is cut at MAX_HOST_REPLY_CHARS (256,000) before it is read",
        "backend/lunora/chat/lib/link-preview.ts":
            "known defect, cut to 256 KiB (MAX_HTML_BYTES) but one pattern per tag rereads to the end from each unclosed `<title>`; a single-pass reader is in review: give it its row when that lands",
        "backend/lunora/chat/tools/deep-research.ts":
            "known defect, one pattern per element rereads a whole page to the end from each unclosed opener; a single-pass reader is in review: give it its row when that lands",
        "backend/lunora/chat/tools/retrieve.ts":
            "known defect, one pattern per element rereads a whole page to the end from each unclosed opener; a single-pass reader is in review: give it its row when that lands",
        "backend/lunora/connectors/gmail-query.ts": "`[^<>]+` cannot cross a `<`, so each attempt ends at the next one",
        "backend/lunora/memory/import-logic.ts": "`[^>]*>?` always matches, so each tag is read once; entries are cut before they are read",
        "backend/lunora/messenger/platforms/teams.ts": "`[^<]*` cannot cross a `<`, so each attempt ends at the next one",
        "backend/lunora/skills/learned-capture-logic.ts": "`{1,40}` bounds every attempt",
    };

    it("has a row, or a reason, for every file that reads markup with an open-ended pattern", () => {
        const withRow = new Set(ROWS.map((row) => `backend/lunora/${row.file}`));
        const found = roots.flatMap((root) => sourceFiles(root)).filter((path) => readsMarkup(readFileSync(path, "utf8")));
        const names = found.map((path) => relative(repoRoot, path).split(sep).join("/"));
        const missing = names.filter((name) => !withRow.has(name) && !(name in NOT_HOSTILE));

        expect(missing, "a file that reads markup needs a row in ROWS (with its worst input) or an entry in NOT_HOSTILE (with the reason)").toStrictEqual([]);
        expect(
            Object.keys(NOT_HOSTILE).filter((name) => !existsSync(join(repoRoot, name))),
            "NOT_HOSTILE names a file that is gone",
        ).toStrictEqual([]);
    });

    it("names modules that exist", () => {
        for (const row of ROWS) {
            expect(statSync(join(import.meta.dirname, "..", row.file)).isFile()).toBe(true);
        }
    });
});
