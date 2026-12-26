/**
 * Text → chunks for knowledge ingestion. Pure; moved out of `ingest.ts` so the
 * ingest paths (upload, pasted/folder documents, URL) share it and it is
 * testable without the pipeline around it.
 */

import { codePointBoundary } from "../lib/cut-text";

const BLANK_LINE_RE = /\n\s*\n/;
const WHITESPACE_RE = /\s+/;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/;
const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const CLOSE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
/** `===` or `---` under a line: a setext heading of level 1 or 2. */
const SETEXT_UNDERLINE_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;
/** Closes a YAML front matter block that opened on the text's first line. */
const FRONT_MATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
/**
 * The private-use code point that starts a page line. The parser's text never carries it (see
 * {@link markPage}), so a page line cannot be forged by a document's own text.
 */
const PAGE_SENTINEL = "";
const PAGE_LINE_RE = /^PAGE (\d+)$/u;

export const CHUNK_TARGET_TOKENS = 500;
const CHUNK_OVERLAP_TOKENS = 50;

/** A paragraph over the target is cut at line breaks, then sentence ends, then words; each piece starts with this share of the target from the piece before. */
export const OVERSIZE_OVERLAP_RATIO = 0.12;
/** A table of more rows than this is not kept whole: a summary chunk, then row ranges. */
export const TABLE_WHOLE_MAX_ROWS = 100;
/** Most rows a big table's summary chunk shows; fewer when the rows are wide. Row ranges start after them. */
export const TABLE_SAMPLE_ROWS = 20;
/** The characters a chunk body may hold: the target, at about 4 characters a token. */
const CHUNK_TARGET_CHARS = CHUNK_TARGET_TOKENS * 4;
/** Lossless splits (the parts join back into the text): after each line break, after each sentence end, after each word. */
const LINE_BREAK_RE = /(?<=\n)/u;
const SENTENCE_BREAK_RE = /(?<=[.!?。！？]\s)/u;
const WORD_BREAK_RE = /(?<=\s)(?=\S)/u;
const PIPE_RE = /(?<!\\)\|/u;
const LEADING_PIPE_RE = /^\|/u;
const TRAILING_PIPE_RE = /(?<!\\)\|$/u;
const SEPARATOR_CELL_RE = /^:?-+:?$/u;
/** A heading path longer than this is cut: it is stored on every chunk of the section. */
const MAX_HEADING_PATH_LENGTH = 300;

/**
 * The characters the embedding model reads of a chunk: a body at its target size behind the longest heading path.
 * The packer closes a chunk on its token estimate (about 4 characters per token), so a body can run to the target
 * plus the `\n\n` that joins its last paragraph, and the path adds its own `\n\n`.
 */
export const EMBEDDING_INPUT_BUDGET = CHUNK_TARGET_TOKENS * 4 + 2 + MAX_HEADING_PATH_LENGTH + 2;

export interface TextChunk {
    content: string;
    index: number;
    /** The page the chunk starts on, from the parser's page lines (see {@link markPage}). Absent when the text has none. */
    pageNumber?: number;
    /** The page the chunk ends on; with `pageNumber`, the range a citation names. */
    pageTo?: number;
    /** `"Guide > Limits"` — the Markdown headings above the chunk. Absent before the first heading and in text without any. */
    sectionHeading?: string;
}

/**
 * Removes the private-use code point from a parsed text. Every text ingest reads from
 * the parser goes through it, paged or not: a PDF's plain text can carry such code
 * points (symbol and icon fonts), and one left in place would start a page.
 */
export const stripPageSentinel = (text: string): string => text.replaceAll(PAGE_SENTINEL, "");

/**
 * The text of `content` as page `page`: a page line, then the content. The
 * private-use code point is removed from the content first, so the text cannot
 * start a page of its own. Ingest writes every page of a paged document this way,
 * and an appended table's page too.
 */
export const markPage = (page: number, content: string): string => `${PAGE_SENTINEL}PAGE ${String(page)}\n\n${stripPageSentinel(content)}`;

/** The page a page line names, or `undefined` for any other line. */
const pageMarker = (line: string): number | undefined => {
    const match = PAGE_LINE_RE.exec(line.trim());

    return match ? Number(match[1]) : undefined;
};

/** A paragraph without its page-line lines, and the page the last of them names. */
const stripPageMarkers = (paragraph: string): { body: string; marker?: number } => {
    let marker: number | undefined;
    const body = paragraph.split("\n").filter((line) => {
        const page = pageMarker(line);

        if (page !== undefined) {
            marker = page;
        }

        return page === undefined;
    });

    return { body: body.join("\n"), marker };
};

/** `text` without its page lines, for a reader that is not the chunker (the summary prompt): it should not see the sentinel. */
export const withoutPageLines = (text: string): string =>
    text
        .split("\n")
        .filter((line) => pageMarker(line) === undefined)
        .join("\n");

/**
 * Rough token estimation: ~4 chars per token for English text.
 */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

interface PackedChunk {
    content: string;
    pageNumber?: number;
    pageTo?: number;
}

interface Table {
    header: string[];
    /** A heading line directly above the table, with no blank line between. */
    lead?: string;
    rows: string[];
}

const isTableLine = (line: string): boolean => PIPE_RE.test(line) && !INDENTED_CODE_RE.test(line);

/** `| --- | :-: |`: every cell is dashes with optional colons. */
const isSeparatorLine = (line: string): boolean => {
    const cells = line.trim().replace(LEADING_PIPE_RE, "").replace(TRAILING_PIPE_RE, "").split(PIPE_RE);

    return cells.every((cell) => SEPARATOR_CELL_RE.test(cell.trim()));
};

/** A paragraph that is a Markdown table: a header row, a separator row, then rows, optionally under a heading line. */
const parseTable = (paragraph: string): Table | null => {
    if (!paragraph.includes("|")) {
        return null;
    }

    const lines = paragraph.split("\n");
    const lead = lines.length > 2 && parseHeading(lines[0] ?? "") !== null ? lines.shift() : undefined;

    if (lines.length < 2 || lines.some((line) => !isTableLine(line)) || !isSeparatorLine(lines[1] ?? "")) {
        return null;
    }

    return { header: lines.slice(0, 2), ...(lead && { lead }), rows: lines.slice(2) };
};

/** Cells of a row: the unescaped pipes inside it, outer pipes optional. */
const columnCount = (line: string): number => line.trim().replace(LEADING_PIPE_RE, "").replace(TRAILING_PIPE_RE, "").split(PIPE_RE).length;

/**
 * A table as chunks that cut only between rows and fit the chunk size, each repeating the header. A table over
 * {@link TABLE_WHOLE_MAX_ROWS} rows starts with a summary chunk: its header, its shape and as many of its first
 * rows as fit. The ranges after it begin where the sample ended, so no row is stored twice.
 */
const splitTable = ({ header, lead, rows }: Table): string[] => {
    const head = header.join("\n");
    const pieces: string[] = [];
    let start = 0;

    if (rows.length > TABLE_WHOLE_MAX_ROWS) {
        let used = head.length + 120;

        while (start < Math.min(TABLE_SAMPLE_ROWS, rows.length) && used + (rows[start]?.length ?? 0) + 1 <= CHUNK_TARGET_CHARS) {
            used += (rows[start]?.length ?? 0) + 1;
            start += 1;
        }

        const shape = `Table of ${String(rows.length)} rows × ${String(columnCount(header[0] ?? ""))} columns; ${start > 0 ? `the first ${String(start)} rows are shown above, the rest` : "the rows"} follow in row ranges.`;

        pieces.push([head, ...rows.slice(0, start), "", shape].join("\n"));
    }

    while (start < rows.length) {
        let end = start;
        let used = head.length + 40;

        do {
            used += (rows[end]?.length ?? 0) + 1;
            end += 1;
        } while (end < rows.length && used + (rows[end]?.length ?? 0) + 1 <= CHUNK_TARGET_CHARS);

        pieces.push(`${head}\n${rows.slice(start, end).join("\n")}\n\nRows ${String(start + 1)}-${String(end)} of ${String(rows.length)}.`);
        start = end;
    }

    if (lead && pieces[0] !== undefined) {
        pieces[0] = `${lead}\n\n${pieces[0]}`;
    }

    return pieces;
};

/** `text` as parts of at most `max` characters that join back into it, cut where no line, sentence or word ends (a code point is never split). */
const cutHard = (text: string, max: number): string[] => {
    const parts: string[] = [];

    for (let start = 0; start < text.length; ) {
        const end = start + max >= text.length ? text.length : codePointBoundary(text, start + max, "end");

        parts.push(text.slice(start, end));
        start = end;
    }

    return parts;
};

/**
 * `text` as consecutive parts that join back into it exactly, none over `max`: cut at lines, then sentences, then words, and a
 * token with no break in it (a long URL, a base64 run, a page of one word) every `max` characters, so no chunk outgrows the embedding input.
 */
const atomize = (text: string, max: number, levels: RegExp[] = [LINE_BREAK_RE, SENTENCE_BREAK_RE, WORD_BREAK_RE]): string[] => {
    const [pattern, ...rest] = levels;

    if (text.length <= max) {
        return [text];
    }

    if (pattern === undefined) {
        return cutHard(text, max);
    }

    return text.split(pattern).flatMap((part) => (part.length > max ? atomize(part, max, rest) : [part]));
};

/**
 * A paragraph over the target as pieces within it. It is cut at line breaks first, then sentence ends, then words, and
 * every piece keeps its original separators, so code, CSV and logs keep their lines. Each piece after the first begins with the
 * end of the one before (about {@link OVERSIZE_OVERLAP_RATIO} of the target), so a sentence cut at a boundary is whole in one of them.
 */
const splitOversize = (text: string): string[] => {
    const overlapChars = Math.floor(CHUNK_TARGET_CHARS * OVERSIZE_OVERLAP_RATIO);
    const atoms = atomize(text, CHUNK_TARGET_CHARS - overlapChars);
    const pieces: string[] = [];
    let current: string[] = [];
    let length = 0;

    for (const atom of atoms) {
        if (current.length > 0 && length + atom.length > CHUNK_TARGET_CHARS) {
            pieces.push(current.join("").trim());

            const carried: string[] = [];
            let carriedLength = 0;

            for (const previous of current.toReversed()) {
                if (carriedLength + previous.length > overlapChars) {
                    break;
                }

                carried.unshift(previous);
                carriedLength += previous.length;
            }

            current = carried;
            length = carriedLength;
        }

        current.push(atom);
        length += atom.length;
    }

    if (current.join("").trim()) {
        pieces.push(current.join("").trim());
    }

    return pieces;
};

/** A paragraph's text and page marker. Outside Markdown a page-marker-looking line is just text. */
const bodyOf = (paragraph: string, markdown: boolean): { body: string; marker?: number } => (markdown ? stripPageMarkers(paragraph) : { body: paragraph });

/**
 * The chunks a block must be on its own, or `undefined` when it may be grouped with its neighbours. A table is never cut
 * mid-row (only where `tables` is on, the Markdown decision: elsewhere a `|` line is text): one over the row limit becomes a
 * summary and row ranges, one over the chunk size row ranges, and one that fits is grouped like a paragraph.
 * A paragraph over the target is cut at line breaks and sentences.
 */
const standalonePieces = (block: string, tokens: number, tables: boolean): string[] | undefined => {
    const table = tables ? parseTable(block) : null;

    if (table) {
        return table.rows.length > TABLE_WHOLE_MAX_ROWS || tokens > CHUNK_TARGET_TOKENS ? splitTable(table) : undefined;
    }

    return tokens > CHUNK_TARGET_TOKENS ? splitOversize(block) : undefined;
};

/**
 * Packs paragraphs into strings of ~CHUNK_TARGET_TOKENS with overlap.
 *
 * Page lines are not text: they move the page on and are dropped
 * before anything is measured. A chunk's pages run from the lowest to the highest page of its blocks; overlap carried into the next chunk is the end of the previous one,
 * so it starts on the page that chunk ended on. `page` is the page in effect
 * at the end of `text`, which the next section continues from.
 */
const packParagraphs = (text: string, startPage: number | undefined, pages: boolean, tables: boolean): { chunks: PackedChunk[]; page: number | undefined } => {
    const paragraphs = text.split(BLANK_LINE_RE);
    const chunks: PackedChunk[] = [];

    let page = startPage;
    // The pages the chunk being gathered touches: a block carries its own page, so an appended table on an earlier page widens the range downwards.
    let from = startPage;
    let to = startPage;
    let currentChunk = "";

    const touch = (touched: number | undefined): void => {
        if (touched === undefined) {
            return;
        }

        from = from === undefined ? touched : Math.min(from, touched);
        to = to === undefined ? touched : Math.max(to, touched);
    };
    const restart = (at: number | undefined): void => {
        from = at;
        to = at;
    };

    for (const paragraph of paragraphs) {
        const stripped = bodyOf(paragraph, pages);

        page = stripped.marker ?? page;

        const trimmed = stripped.body.trim();

        if (!trimmed) {
            continue;
        }

        const currentTokens = estimateTokens(currentChunk);
        const paragraphTokens = estimateTokens(trimmed);
        const standalone = standalonePieces(trimmed, paragraphTokens, tables);

        // A table or a paragraph over the target stands on its own: what was gathered closes, and nothing carries into or out of it.
        if (standalone) {
            const gathered = currentChunk.trim();
            // A heading that only introduces the table stays with it instead of closing as a chunk of one line.
            const introduces = gathered !== "" && !gathered.includes("\n") && parseHeading(gathered) !== null;

            if (gathered && !introduces) {
                chunks.push({ content: gathered, pageNumber: from, pageTo: to });
            }

            if (introduces) {
                touch(page);
            } else {
                restart(page);
            }

            for (const [position, piece] of standalone.entries()) {
                chunks.push(
                    introduces && position === 0
                        ? { content: `${gathered}\n\n${piece}`, pageNumber: from, pageTo: to }
                        : { content: piece, pageNumber: page, pageTo: page },
                );
            }

            currentChunk = "";
            restart(page);
            continue;
        }

        // If adding this paragraph would exceed the target, save current chunk
        if (currentTokens > 0 && currentTokens + paragraphTokens > CHUNK_TARGET_TOKENS) {
            chunks.push({ content: currentChunk.trim(), pageNumber: from, pageTo: to });

            // Keep overlap from the end of the current chunk
            const words = currentChunk.trim().split(WHITESPACE_RE);
            const overlapWordCount = Math.min(
                Math.ceil(CHUNK_OVERLAP_TOKENS * 1.5), // ~1.5 words per token
                Math.floor(words.length / 3),
            );

            currentChunk = overlapWordCount > 0 ? `${words.slice(-overlapWordCount).join(" ")}\n\n` : "";
            restart(to);
        }

        if (currentChunk === "") {
            restart(page);
        }

        currentChunk += (currentChunk ? "\n\n" : "") + trimmed;
        touch(page);
    }

    // Don't forget the last chunk
    if (currentChunk.trim()) {
        chunks.push({ content: currentChunk.trim(), pageNumber: from, pageTo: to });
    }

    return { chunks, page };
};

interface Section {
    heading?: string;
    /** The heading is a setext one, so its underline is the section's second line. */
    setext?: boolean;
    text: string;
}

interface Heading {
    level: number;
    title: string;
}

/** Closing `#`s of an ATX heading count only after a space (`## Title ##`), so `# Why C#` keeps its `#`. */
const headingTitle = (raw: string): string => {
    const trimmed = raw.trimEnd();
    let end = trimmed.length;

    while (end > 0 && trimmed[end - 1] === "#") {
        end -= 1;
    }

    const closed = end > 0 && end < trimmed.length && (trimmed[end - 1] === " " || trimmed[end - 1] === "\t");

    return closed ? trimmed.slice(0, end).trimEnd() : trimmed;
};

const parseHeading = (line: string): Heading | null => {
    const match = HEADING_RE.exec(line);

    return match ? { level: (match[1] ?? "").length, title: headingTitle(match[2] ?? "") } : null;
};

/** A fenced code block: its marker character and the length of its opening run. */
interface Fence {
    char: string;
    length: number;
}

/**
 * The fence a line opens, if any. A backtick fence's info string may not contain a
 * backtick: that line is inline code (`` ```a`b` ``), not a fence.
 */
const openingFence = (line: string): Fence | null => {
    const match = OPEN_FENCE_RE.exec(line);

    if (!match) {
        return null;
    }

    const marker = match[1] ?? "";
    const info = line.slice(match[0].length);

    if (marker.startsWith("`") && info.includes("`")) {
        return null;
    }

    return { char: marker.charAt(0), length: marker.length };
};

/**
 * CommonMark closes a fence only with the same character, at least as long as the
 * opening run, and nothing after it but spaces. A longer block (````) therefore
 * holds a ``` line as code, and a ``` line with an info string is code too.
 */
const closesFence = (line: string, fence: Fence): boolean => {
    const marker = CLOSE_FENCE_RE.exec(line)?.[1] ?? "";

    return marker.charAt(0) === fence.char && marker.length >= fence.length;
};

/** The fence state after `line`: opened outside a fence, closed by its closer inside one. */
const nextFence = (fence: Fence | null, line: string): Fence | null => {
    if (fence === null) {
        return openingFence(line);
    }

    return closesFence(line, fence) ? null : fence;
};

/** Pushes `heading` onto the path (dropping the deeper or equal ones first) and returns the path as `"A > B"`. */
const extendPath = (path: Heading[], heading: Heading): string => {
    while (path.length > 0 && (path.at(-1)?.level ?? 0) >= heading.level) {
        path.pop();
    }

    path.push(heading);

    return path
        .map((entry) => entry.title)
        .join(" > ")
        .slice(0, MAX_HEADING_PATH_LENGTH);
};

/**
 * The last line of a YAML front matter block, which opens on the text's first
 * line with `---`. Its lines are not Markdown, so none of them can be underlined
 * into a heading. `-1` when the text has no front matter.
 */
const frontMatterEnd = (lines: string[]): number => {
    if (lines[0]?.trimEnd() !== "---") {
        return -1;
    }

    return lines.findIndex((line, index) => index > 0 && FRONT_MATTER_CLOSE_RE.test(line));
};

/**
 * The heading an underline makes of the line before it, or `null`. Only a single
 * paragraph line counts: a multi-line paragraph is read as its LAST line, so
 * `A` / `B` / `===` makes `B` the heading and `A` stays in the section above.
 * A blank line, a table row, a list item, a fence, an ATX heading or an indented
 * (code) line is not a paragraph line.
 */
const setextHeading = (previous: string | undefined, underline: string): Heading | null => {
    const match = SETEXT_UNDERLINE_RE.exec(underline);

    if (!match || previous === undefined) {
        return null;
    }

    const title = previous.trim();

    if (
        title === "" ||
        INDENTED_CODE_RE.test(previous) ||
        previous.includes("|") ||
        LIST_ITEM_RE.test(previous) ||
        OPEN_FENCE_RE.test(previous) ||
        parseHeading(previous) !== null
    ) {
        return null;
    }

    return { level: (match[1] ?? "").startsWith("=") ? 1 : 2, title };
};

/**
 * Cuts Markdown before every heading that is not inside fenced code: an ATX
 * heading (`#` … `######`), or a setext one (a paragraph line underlined with
 * `===` or `---`, which splits before the paragraph line, not at the underline).
 * A section keeps its own heading line as its first line. Text with no heading
 * is ONE section holding the input unchanged, which is what keeps heading-less
 * text chunking exactly as it always did.
 */
const splitAtHeadings = (text: string): Section[] => {
    const sections: Section[] = [];
    const path: Heading[] = [];
    const lines = text.split("\n");
    const frontMatter = frontMatterEnd(lines);
    let current: string[] = [];
    let currentHeading: string | undefined;
    let currentSetext = false;
    let fence: Fence | null = null;

    /** Closes the section being read, if it has lines, and starts the next one with `first` as its lines. */
    const cut = (heading: string, setext: boolean, first: string[]): void => {
        if (current.length > 0) {
            sections.push({ heading: currentHeading, setext: currentSetext, text: current.join("\n") });
        }

        current = first;
        currentHeading = heading;
        currentSetext = setext;
    };

    for (const [index, line] of lines.entries()) {
        const previous = lines[index - 1];
        // A fence line is never a heading (it opens with ` or ~), so the tests can read the state before the line.
        // Front matter is metadata: a `# comment` in it is not a heading, and nothing in it is underlined.
        const isBody = fence === null && index > frontMatter;
        const heading = isBody ? parseHeading(line) : null;
        const setext = isBody ? setextHeading(previous, line) : null;

        fence = nextFence(fence, line);

        if (setext && previous !== undefined) {
            // The paragraph line is already in `current`: it leaves the section above and starts the new one.
            current.pop();
            cut(extendPath(path, setext), true, [previous]);
        } else if (heading) {
            cut(extendPath(path, heading), false, []);
        }

        current.push(line);
    }

    if (current.length > 0) {
        sections.push({ heading: currentHeading, setext: currentSetext, text: current.join("\n") });
    }

    return sections;
};

/**
 * A section that is only its heading line (`# Title` straight into `## Sub`, or a
 * setext title and its underline) would become a chunk of one line: it goes in
 * front of the section after it.
 */
const foldHeadingOnly = (sections: Section[]): Section[] => {
    const folded: Section[] = [];
    let carry = "";

    for (const [position, section] of sections.entries()) {
        const text = carry ? `${carry}\n${section.text}` : section.text;
        // A page line is not content: a heading that ends a page is still heading-only.
        const contentLines = section.text.split("\n").filter((line) => line.trim() !== "" && pageMarker(line) === undefined);
        const headingLines = section.setext ? 2 : 1;
        const isHeadingOnly = section.heading !== undefined && contentLines.length === headingLines;

        if (isHeadingOnly && position < sections.length - 1) {
            carry = text;
        } else {
            folded.push({ heading: section.heading, text });
            carry = "";
        }
    }

    return folded;
};

export interface ChunkOptions {
    /**
     * `#` lines and underlined lines are headings. Off by default, because code and
     * config are full of `#` comments, and read as headings each one splits the file.
     */
    headings?: boolean;
    /** The text is Markdown: shorthand for `headings` and `pages` together. */
    markdown?: boolean;
    /** Page lines (see {@link markPage}) are reported as `pageNumber`, never part of the text. */
    pages?: boolean;
}

/**
 * Split text into paragraph-aware chunks of ~CHUNK_TARGET_TOKENS with overlap.
 * With `headings`, a heading starts a new chunk and is reported as
 * `sectionHeading` (overlap never crosses one, so a chunk's text belongs to one
 * section). With `pages`, page lines are reported as `pageNumber` and never
 * appear in the text. Without either the text is packed as paragraphs and
 * nothing else.
 */
export const chunkText = (text: string, { markdown = false, headings = markdown, pages = markdown }: ChunkOptions = {}): TextChunk[] => {
    const chunks: TextChunk[] = [];
    const sections: Section[] = headings ? foldHeadingOnly(splitAtHeadings(text)) : [{ text }];
    let page: number | undefined;

    for (const section of sections) {
        const packed = packParagraphs(section.text, page, pages, headings);

        page = packed.page;

        for (const chunk of packed.chunks) {
            chunks.push({
                content: chunk.content,
                index: chunks.length,
                ...(chunk.pageNumber !== undefined && { pageNumber: chunk.pageNumber }),
                ...(chunk.pageNumber !== undefined && chunk.pageTo !== undefined && { pageTo: chunk.pageTo }),
                ...(section.heading && { sectionHeading: section.heading }),
            });
        }
    }

    return chunks;
};

/** The least body an embedding keeps. A heading path is trimmed before it leaves the body less than this. */
const MIN_EMBEDDING_BODY_CHARS = 200;

/**
 * What a chunk is embedded as, in at most `budget` characters: its section path in front
 * of the body, so "the limits" carries which limits. The body is cut to fit behind the
 * path, so the end of a long section still reaches the model. Only a path that would
 * leave the body under its minimum is itself cut.
 */
export const embeddingInput = (chunk: Pick<TextChunk, "content" | "sectionHeading">, budget: number): string => {
    const heading = chunk.sectionHeading ? `${chunk.sectionHeading}\n\n` : "";
    const prefix = heading.slice(0, Math.max(0, budget - MIN_EMBEDDING_BODY_CHARS));

    return `${prefix}${chunk.content.slice(0, budget - prefix.length)}`;
};
