/** Finding a file of a change by its path, and a text in the diffs of all of them. Everything here looks at what was loaded already. */
import type { FileLine } from "./diff-gaps";
import type { DiffSide, NumberedDiffLine } from "./pull-request-diff";
import { diffLineTarget, numberDiffLines } from "./pull-request-diff";

/** The longest text searched for; a pasted paragraph is not a search. */
export const MAX_SEARCH_CHARS = 200;

/** The most matches found. Each is a place to go to, and nobody goes through more. */
export const MAX_SEARCH_MATCHES = 2000;

export interface SearchedFile {
    /** Names the file among those searched. */
    key: string;
    /** `null` for a file the host sent no diff for. */
    patch: string | null;
    /** Lines of the file the reader has shown around its changes. */
    shownLines?: ReadonlyArray<FileLine>;
}

export interface DiffMatch {
    /** The line's position in the patch; `null` for a line shown around a change. */
    at: number | null;
    /** Where the match is in the line, without the line's sign. */
    end: number;
    key: string;
    /** The line's number, on `side`. */
    line: number;
    side: DiffSide;
    start: number;
    /** The line, without its sign. */
    text: string;
}

export interface DiffSearch {
    /** How many files have a match. */
    files: number;
    /** There are more matches than were looked for. */
    isCut: boolean;
    matches: ReadonlyArray<DiffMatch>;
}

const NOTHING: DiffSearch = { files: 0, isCut: false, matches: [] };

const SPECIAL = /[$()*+.?[\\\]^{|}]/gu;

interface SearchedLine {
    at: number | null;
    line: number;
    side: DiffSide;
    text: string;
}

/** Numbered once for a patch: the next letter typed searches the same lines again. */
const numbered = new WeakMap<SearchedFile, ReadonlyArray<SearchedLine>>();

const searchedLine = (line: NumberedDiffLine, at: number): SearchedLine[] => {
    const target = diffLineTarget(line);

    return target === null ? [] : [{ at, line: target.line, side: target.side, text: line.text.slice(1) }];
};

/** The lines of a file from top to bottom: those of its patch, and those shown around its changes where they stand. */
const linesOf = (file: SearchedFile): ReadonlyArray<SearchedLine> => {
    const known = numbered.get(file);

    if (known !== undefined) {
        return known;
    }

    const patch = numberDiffLines(file.patch ?? "");
    const waiting = [...(file.shownLines ?? [])].toSorted((a, b) => a.new - b.new);
    const lines: SearchedLine[] = [];
    let next = 0;
    const passUntil = (end: number): void => {
        for (; next < waiting.length && (waiting[next]?.new ?? 0) < end; next += 1) {
            const { new: line, text } = waiting[next] as FileLine;

            lines.push({ at: null, line, side: "new", text });
        }
    };

    for (const [at, line] of patch.entries()) {
        if (line.place !== null) {
            passUntil(line.place.new);
        }

        lines.push(...searchedLine(line, at));
    }

    passUntil(Infinity);
    numbered.set(file, lines);

    return lines;
};

/**
 * Every place `query` stands in the lines of `files`, in their order, as plain text. What a line's sign, a hunk header or a path says is not
 * searched. A blank query finds nothing.
 */
export const searchDiffs = (files: ReadonlyArray<SearchedFile>, query: string, matchCase: boolean): DiffSearch => {
    const wanted = query.slice(0, MAX_SEARCH_CHARS);

    if (wanted.trim() === "") {
        return NOTHING;
    }

    // Found in the text as it is, never in a lowercase copy: that can be longer, and the places would be wrong.
    const pattern = wanted.replaceAll(SPECIAL, String.raw`\$&`);
    const isThere = new RegExp(pattern, matchCase ? "u" : "iu");
    const every = new RegExp(pattern, matchCase ? "gu" : "giu");
    const matches: DiffMatch[] = [];
    let found = 0;

    for (const file of files) {
        // Most files have none, and need not be taken apart to know it.
        if (!isThere.test(file.patch ?? "") && file.shownLines?.some(({ text }) => isThere.test(text)) !== true) {
            continue;
        }

        const before = matches.length;

        for (const { at, line, side, text } of linesOf(file)) {
            for (const match of text.matchAll(every)) {
                if (matches.length === MAX_SEARCH_MATCHES) {
                    return { files: found + (matches.length > before ? 1 : 0), isCut: true, matches };
                }

                matches.push({ at, end: match.index + match[0].length, key: file.key, line, side, start: match.index, text });
            }
        }

        found += matches.length > before ? 1 : 0;
    }

    return { files: found, isCut: false, matches };
};

/** The files whose path has every part of `query` (parted by blanks) in it, in any case. Those with all of it in the name come first. */
export const findFiles = <File extends { path: string }>(files: ReadonlyArray<File>, query: string): File[] => {
    const parts = query.toLowerCase().split(/\s+/u).filter(Boolean);
    const has = (text: string): boolean => parts.every((part) => text.includes(part));
    const found = files.filter(({ path }) => has(path.toLowerCase()));
    const isByName = ({ path }: File): boolean => has((path.split("/").at(-1) ?? "").toLowerCase());

    return parts.length === 0 ? found : [...found.filter((file) => isByName(file)), ...found.filter((file) => !isByName(file))];
};
