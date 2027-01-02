/**
 * Lines of a file in the Files view, quoted into the coding-agent composer. What is quoted is the lines the person selected, up to a
 * cap; nothing is cut to fit, a bigger selection is refused. The path and the line numbers come from the viewer, and are checked again
 * where a quote enters the composer (`host-quotes.ts`): the restore channel is not a trust boundary the viewer owns.
 */
import { stripHiddenText } from "@neore/ai/utils";
import { carriesReviewText } from "@neore/client-runtime";

import { formatQuote } from "@/features/chat/core/utils/quote-selection";

/** The most lines one quote holds. */
export const FILE_QUOTE_MAX_LINES = 60;
/** The most text, in bytes, one quote holds. */
export const FILE_QUOTE_MAX_BYTES = 8 * 1024;

const DRIVE_PATH = /^[A-Za-z]:/u;
// A control character in a path could forge a line of the prompt.
// eslint-disable-next-line no-control-regex -- the pattern looks for control characters on purpose
const CONTROL_CHARACTER = /[\u{0}-\u{1F}]/u;
const SEPARATOR = /[/\\]/u;

/**
 * A path relative to the thread's folder: not absolute, no `..`, no drive, no control characters. The same rule as the backend's
 * `isFolderRelativePath` (`backend/lunora/acp/lib/changes.ts`), kept in step by the same test table; copied, not imported, so the
 * web app takes no backend code. A quote also needs a path, so the empty string is refused here.
 */
export const isFolderRelativePath = (path: string): boolean =>
    path !== "" &&
    !path.startsWith("/") &&
    !path.startsWith("\\") &&
    !DRIVE_PATH.test(path) &&
    !CONTROL_CHARACTER.test(path) &&
    !path.split(SEPARATOR).includes("..");

/** Where the quoted lines came from. */
export interface FileQuoteSource {
    /** The last line, 1-based, and not before `startLine`. */
    endLine: number;
    /** Relative to the thread's folder (`isFolderRelativePath`). */
    path: string;
    startLine: number;
    /** The thread whose composer takes the quote: another chat's composer leaves it alone. */
    threadId: string;
    /** When this version of the file was read, in epoch milliseconds: the lines are numbered in that version. */
    viewedAt: number;
}

const isLineNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/** Whether the line numbers are positive whole numbers, in order, and no more lines than the cap. */
export const isFileLineRange = (startLine: unknown, endLine: unknown): boolean =>
    isLineNumber(startLine) && isLineNumber(endLine) && endLine >= startLine && endLine - startLine + 1 <= FILE_QUOTE_MAX_LINES;

type FileQuoteRefusal = "invalid" | "too_large";

/**
 * Why `text` of `source` is not a quote, or undefined when it is. `too_large` is the cap on lines and bytes (the one the person is
 * told about); `invalid` is anything that no honest viewer sends (a path out of the folder, numbers out of order, no text).
 */
export const refuseFileQuote = (source: FileQuoteSource, text: string): FileQuoteRefusal | undefined => {
    const { endLine, path, startLine, threadId, viewedAt } = source;

    if (!isFolderRelativePath(path) || threadId === "" || !Number.isFinite(viewedAt) || text === "") {
        return "invalid";
    }

    if (isLineNumber(startLine) && isLineNumber(endLine) && endLine >= startLine && endLine - startLine + 1 > FILE_QUOTE_MAX_LINES) {
        return "too_large";
    }

    if (!isFileLineRange(startLine, endLine)) {
        return "invalid";
    }

    // The text must be the lines the numbers name: a request that claims two lines over thousands of short ones is not an honest viewer's.
    // Trailing blank lines are cleaned off the text (`cleanFileText`), so it may have fewer lines, never more.
    if (text.split("\n").length > endLine - startLine + 1) {
        return "invalid";
    }

    return new TextEncoder().encode(text).length > FILE_QUOTE_MAX_BYTES ? "too_large" : undefined;
};

/**
 * The number of the last line of a text, when that line may be cut off: a preview that stopped at its size cap (`truncated`) can end
 * inside a line, unless the cut fell right after a line break. Counted as the editor numbers lines, so the number is its gutter's.
 */
export const incompleteLineOf = (text: string, truncated: boolean): number | undefined => {
    const last = text.at(-1);

    if (!truncated || last === undefined || last === "\n" || last === "\r") {
        return undefined;
    }

    let lines = 1;

    for (let index = 0; index < text.length; index += 1) {
        const code = text.codePointAt(index);

        if (code === 10 || (code === 13 && text.codePointAt(index + 1) !== 10)) {
            lines += 1;
        }
    }

    return lines;
};

/** The line a quote starts with when it was selected from a prompt that quoted lines of a file: the original header is not in the selection. */
const FILE_TEXT_HEADER = "> (from lines of a file quoted earlier):";

/**
 * The line `formatFileQuote` writes first (`> \`path\`, lines 12-18, as viewed at 14:32:`), or `FILE_TEXT_HEADER`, each with the line after
 * it, which starts with `>`. Anchored to the start of a line, not of the text: the quotes of a prompt come in the order they were added, so
 * a file quote can follow a quote of a message.
 */
const FILE_QUOTE_HEADER = /^> `[^\n]*`, (?:line \d+|lines \d+-\d+), as viewed at (?:[01]\d|2[0-3]):[0-5]\d:\r?\n>/mu;
const FILE_TEXT_QUOTE_HEADER = /^> \(from lines of a file quoted earlier\):\r?\n>/mu;

/**
 * Whether a prompt quotes lines of a file, read from the text alone, so any place that shows a prompt can tell. It over-matches by
 * design: a typed line in the same shape is taken for a quote too, which only means it is kept out of analytics capture.
 */
export const carriesFileQuote = (text: string): boolean => FILE_QUOTE_HEADER.test(text) || FILE_TEXT_QUOTE_HEADER.test(text);

/**
 * Whether a message is kept out of analytics capture (`ph-no-capture`) wherever it is shown: it holds lines of a file or of a diff, or review comments. Only the
 * first are kept out of browser storage and pins as well ({@link carriesFileQuote}): the server has the others already.
 */
export const isMaskedMessage = (text: string): boolean => carriesFileQuote(text) || carriesReviewText(text);

/**
 * A quote selected from a prompt that quoted lines of a file, as the prompt carries it: an ordinary quote under a line that says what
 * the lines are. The selection holds no header of its own, so without this line the prompt would not be known for what it holds.
 */
export const formatFileTextQuote = (text: string): string => `${FILE_TEXT_HEADER}\n${formatQuote(text)}`;

/** The quoted lines as the draft keeps them: without hidden characters, with the lines' own indentation and no trailing line breaks. */
export const cleanFileText = (text: string): string => {
    const clean = stripHiddenText(text).text.replaceAll("\r\n", "\n");
    let end = clean.length;

    while (end > 0 && clean[end - 1] === "\n") {
        end -= 1;
    }

    return clean.slice(0, end);
};

/** `path` as inline code: the delimiter is longer than any run of backticks inside it, so the name cannot end the span early. */
const inlineCode = (path: string): string => {
    const longest = Math.max(0, ...[...path.matchAll(/`+/gu)].map((run) => run[0].length));
    const fence = "`".repeat(longest + 1);

    return longest === 0 ? `${fence}${path}${fence}` : `${fence} ${path} ${fence}`;
};

/** The time of day, as the person's clock shows it: `14:32`. */
const timeOfDay = (epoch: number): string => {
    const date = new Date(epoch);

    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

/**
 * The quote as the draft keeps it, ending with a blank line like `formatQuote`: a line that says which file, which lines and when it was
 * viewed (the file may have changed since), then each line behind a `>`, indentation kept.
 */
export const formatFileQuote = ({ endLine, path, startLine, viewedAt }: Omit<FileQuoteSource, "threadId">, text: string): string => {
    const lines = text.replaceAll("\r\n", "\n").split("\n");
    const range = startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`;
    const header = `> ${inlineCode(path)}, ${range}, as viewed at ${timeOfDay(viewedAt)}:`;

    return `${[header, ...lines.map((line) => (line.trim() === "" ? ">" : `> ${line}`))].join("\n")}\n\n`;
};
