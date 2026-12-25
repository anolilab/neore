/**
 * The little Markdown an answer needs in a terminal: headings, lists, quotes, code blocks (a `diff` block with its added and
 * removed lines), `code` and **bold**. Pure, and linear in the length of the text: the text is the model's, so a line made to
 * be slow must not be. Everything it does not know is shown as it was written.
 */
import type { Role, Span } from "./style";
import { span, wrap } from "./style";
import { widthOf } from "./text";

const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const DIFF = /^(?:diff|patch)\b/u;
const HEADING = /^#{1,6} /u;
const LIST_ITEM = /^ {0,12}(?:[-*+]|\d{1,4}[.)]) /u;
const QUOTE = /^ {0,3}> ?/u;
const TABLE_ROW = /^\s*\|/u;

/** The role of a line of a diff. */
export const diffRole = (line: string): Role => {
    if (line.startsWith("+")) {
        return "added";
    }

    if (line.startsWith("-")) {
        return "removed";
    }

    return line.startsWith("@@") ? "accent" : "plain";
};

const markAt = (text: string, at: number): "" | "**" | "`" => {
    if (text[at] === "`") {
        return "`";
    }

    return text.startsWith("**", at) ? "**" : "";
};

/** `code` (its backticks stay, so it reads as code without colour) and **bold**. A mark with no partner is text. */
export const inline = (text: string, role: Role = "plain"): Span[] => {
    const spans: Span[] = [];
    let plainFrom = 0;
    let at = 0;
    const flush = (to: number): void => {
        if (to > plainFrom) {
            spans.push(span(text.slice(plainFrom, to), role));
        }
    };
    // Once a mark has no partner further on, no later one has: each mark is looked for past the end once.
    const spent = new Set<string>();

    while (at < text.length) {
        const mark = markAt(text, at);

        // Bold starts at a word: `2 ** 3` has none.
        if (mark === "" || spent.has(mark) || (mark === "**" && (text[at + 2] ?? " ") === " ")) {
            at += Math.max(1, mark.length);

            continue;
        }

        const end = text.indexOf(mark, at + mark.length);

        if (end === -1) {
            spent.add(mark);
            at += mark.length;

            continue;
        }

        if (end === at + mark.length) {
            at = end + mark.length;

            continue;
        }

        flush(at);

        if (mark === "`") {
            spans.push(span(text.slice(at, end + 1), "code"));
        } else {
            spans.push(span(text.slice(at + 2, end), "strong"));
        }

        at = end + mark.length;
        plainFrom = at;
    }

    flush(text.length);

    return spans;
};

/** `line` wrapped with `first` before its first row and as many spaces before the others. */
const hanging = (first: Span, line: Span[], width: number): Span[][] => {
    const indent = widthOf(first.text);

    // Too narrow to indent: the rows start at the edge.
    if (indent > width / 2) {
        return wrap([first, ...line], width, true);
    }

    return wrap(line, width - indent, true).map((row, index) => [index === 0 ? first : span(" ".repeat(indent)), ...row]);
};

const textLine = (line: string, width: number): Span[][] => {
    if (HEADING.test(line)) {
        return wrap(inline(line, "heading"), width, true);
    }

    const item = LIST_ITEM.exec(line);

    if (item) {
        return hanging(span(item[0], "accent"), inline(line.slice(item[0].length)), width);
    }

    const quote = QUOTE.exec(line);

    if (quote) {
        return hanging(span("> ", "dim"), inline(line.slice(quote[0].length), "dim"), width);
    }

    if (TABLE_ROW.test(line)) {
        return wrap([span(line)], width);
    }

    return wrap(inline(line), width, true);
};

/** The rows of `text` in `width` cells. The text must be clean already (`text.ts#clean`). */
export const renderMarkdown = (text: string, width: number): Span[][] => {
    const rows: Span[][] = [];
    let fence: { isDiff: boolean; mark: string } | undefined;

    for (const line of text.split("\n")) {
        const found = FENCE.exec(line);

        if (fence) {
            const mark = found?.[1] ?? "";

            if (mark.startsWith(fence.mark) && line.trim() === mark) {
                fence = undefined;

                continue;
            }

            // Code keeps every space, and breaks at the edge.
            const code = wrap([span(line, fence.isDiff ? diffRole(line) : "code")], width - 2);

            rows.push(...code.map((row) => [span("  "), ...row]));
        } else if (found && !line.slice(found[0].length).includes("`")) {
            const language = line.slice(found[0].length).trim();

            fence = { isDiff: DIFF.test(language), mark: found[1] ?? "```" };
            rows.push(...wrap([span(language === "" ? "[code]" : `[${language}]`, "dim")], width));
        } else {
            rows.push(...textLine(line, width));
        }
    }

    return rows;
};
