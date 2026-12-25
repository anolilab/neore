import Papa from "papaparse";

/** Rows read of a delimited file at all, however small they are. */
export const MAX_DELIMITED_ROWS = 20_000;

/**
 * The delimiter a file name fixes, or `undefined` to detect it from the content.
 * A TSV is tab-separated whatever its fields hold: left to detection, a comma
 * inside unquoted fields can outvote the tabs.
 */
export const delimiterForFilename = (filename?: string): string | undefined => (filename?.toLowerCase().endsWith(".tsv") ? "\t" : undefined);

/** Whether a quote at `index` opens a field: it starts the record or follows the delimiter (Papa's rule). */
const opensField = (content: string, index: number, delimiter: string): boolean =>
    index === 0 || content[index - 1] === delimiter || content[index - 1] === "\n" || content[index - 1] === "\r";

/** The index just past the quote that closes the quoted field opened at `start`, or the end of the content if it never closes. */
const quotedFieldEnd = (content: string, start: number): number => {
    let index = start + 1;

    while (index < content.length) {
        if (content[index] !== '"') {
            index += 1;
        } else if (content[index + 1] === '"') {
            index += 2;
        } else {
            return index + 1;
        }
    }

    return content.length;
};

/** The index of the line break that ends the record starting at `start`, or the content's length if none does. */
const recordEnd = (content: string, start: number, delimiter: string): number => {
    let index = start;

    while (index < content.length && content[index] !== "\n" && content[index] !== "\r") {
        index = content[index] === '"' && opensField(content, index, delimiter) ? quotedFieldEnd(content, index) : index + 1;
    }

    return index;
};

const isBreak = (char: string | undefined): boolean => char === "\n" || char === "\r";

const afterSpaces = (content: string, start: number, delimiter: string): number => {
    let index = start;

    while (content[index] === " " || (content[index] === "\t" && delimiter !== "\t")) {
        index += 1;
    }

    return index;
};

/** Whether the quote just before `end` closes its field: only spaces are left of it. */
const closesField = (content: string, end: number, delimiter: string): boolean => {
    const next = afterSpaces(content, end, delimiter);

    return content[end - 1] === '"' && (next >= content.length || content[next] === delimiter || isBreak(content[next]));
};

const SPACED_QUOTE = /[\t ]"/u;

/**
 * `content` with its quoted fields right behind their delimiter. Papa reads a field as quoted only then: `Anna, "Berlin, Mitte"` is three
 * fields to it, and two to whoever wrote it. Only spaces before a quote that wraps a whole field go: a quote inside a text (`5" wide`), or
 * one that is never closed, keeps its place, so it cannot take the rows behind it into its field.
 */
export const joinSpacedQuotes = (content: string, delimiter: string): string => {
    if (!SPACED_QUOTE.test(content)) {
        return content;
    }

    const kept: string[] = [];
    let keptTo = 0;
    // Always where a field starts.
    let index = 0;

    while (index < content.length) {
        const quote = afterSpaces(content, index, delimiter);
        let end = index;

        if (content[quote] === '"') {
            const closed = quotedFieldEnd(content, quote);

            if (closesField(content, closed, delimiter)) {
                end = closed;

                if (quote > index) {
                    kept.push(content.slice(keptTo, index));
                    keptTo = quote;
                }
            } else if (quote === index) {
                // Quoted to Papa already, with a loose quote in it: the field goes on to the quote that closes it.
                end = closed;

                while (end < content.length && !closesField(content, end, delimiter)) {
                    end = quotedFieldEnd(content, end - 1);
                }
            }
        }

        while (end < content.length && content[end] !== delimiter && !isBreak(content[end])) {
            end += 1;
        }

        index = end + 1;
    }

    return kept.length === 0 ? content : [...kept, content.slice(keptTo)].join("");
};

/** The delimiter Papa reads `content` with, when none is given. */
const delimiterOf = (content: string): string => Papa.parse(content, { preview: 10 }).meta.delimiter;

/**
 * Whether `content` has more than `maxRows` records, counted without parsing it. A file of short rows can hold
 * hundreds of thousands of them within the byte limit, and parsing them all is what freezes a page.
 *
 * A record ends at a line break outside quotes (LF, CRLF or a lone CR), so a line break inside a quoted field does
 * not count. A line with no text is skipped, as `CsvRenderer` skips it. A break that ends the file does not start
 * another record, so a file of exactly `maxRows` records is within the limit.
 */
export const exceedsRowLimit = (text: string, maxRows: number, delimiter?: string): boolean => {
    const separator = delimiter ?? delimiterOf(text);
    const content = joinSpacedQuotes(text, separator);
    let records = 0;
    let index = 0;

    while (index < content.length) {
        const end = recordEnd(content, index, separator);

        // A line that is only `""` is one empty field, which Papa's skipEmptyLines drops as it drops a blank line.
        if (end > index && content.slice(index, end) !== '""') {
            records += 1;

            if (records > maxRows) {
                return true;
            }
        }

        index = end + (content[end] === "\r" && content[end + 1] === "\n" ? 2 : 1);
    }

    return false;
};

/** What is read of a delimited file: at most so many columns and rows of so many characters. */
export interface DelimitedLimits {
    maxChars: number;
    maxColumns: number;
    maxRows: number;
}

export interface DelimitedSheet {
    /** Columns left out, the header's and those of any row read. */
    cutColumns: number;
    /** Whether there are rows after the ones here. */
    cutRows: boolean;
    headers: string[];
    /** Every field exactly as the file has it, but for the spaces around a quoted one. A row can be longer or shorter than the header. */
    rows: string[][];
}

/** Reads a delimited text once, and no more of it than is shown. The first row with content is the header; blank lines are skipped. */
export const parseDelimited = (text: string, { maxChars, maxColumns, maxRows }: DelimitedLimits, delimiter?: string): DelimitedSheet => {
    const isCutShort = text.length > maxChars;
    const content = isCutShort ? text.slice(0, maxChars) : text;
    const separator = delimiter ?? delimiterOf(content);
    const records: string[][] = [];

    Papa.parse<string[]>(joinSpacedQuotes(content, separator), {
        delimiter: separator,
        skipEmptyLines: true,
        step: ({ data }, parser) => {
            records.push(data);

            // The header, the rows, and one more that says there are more.
            if (records.length > maxRows + 1) {
                parser.abort();
            }
        },
    });

    if (isCutShort && records.length <= maxRows + 1) {
        // The cut went through this one.
        records.pop();
    }

    const width = records.reduce((widest, record) => Math.max(widest, record.length), 0);
    const kept = width > maxColumns ? records.map((record) => record.slice(0, maxColumns)) : records;
    const [headers = [], ...rows] = kept;

    return {
        cutColumns: Math.max(0, width - maxColumns),
        cutRows: isCutShort || rows.length > maxRows,
        headers,
        rows: rows.slice(0, maxRows),
    };
};
