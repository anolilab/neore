/**
 * A diff without the changes that are only whitespace. A way to look at a patch: every line keeps its position in it, so what is known of a line,
 * and where a comment on it lands, is the same as before.
 *
 * Whitespace is a space or a tab, and the carriage return of a line end; any other blank character is a change like a letter, since nobody would
 * see it. Only what stands before the first and after the last character of a line counts: between two characters it can be part of a string.
 */
import type { DiffPair } from "./pull-request-diff";

/**
 * What may be hidden in a file. `indentation`: indentation, blanks at the end of a line, blank lines and line ends. `ends`: the same without
 * indentation, where that is or can be part of the program. `line-ends`: nothing but line ends, where blanks and blank lines are part of the text.
 */
export type QuietRule = "ends" | "indentation" | "line-ends";

/** Languages that read a line the same however far it is indented. Any other file keeps its indentation, one of an unknown kind too. */
const FREE_INDENTATION = new Set(
    "c cc cjs cpp cs css cts cxx dart go gql gradle graphql groovy h hh hpp htm html java js json json5 jsonc jsx kt kts less lua mjs mts proto rs scss sql svg swift ts tsx xml".split(
        " ",
    ),
);
const MEANT_BLANKS = new Set(["adoc", "csv", "diff", "markdown", "md", "mdx", "patch", "rst", "snap", "tsv"]);

/** The rule for a file by its name. */
export const quietRuleOf = (path: string | undefined): QuietRule => {
    const [, ...extensions] = (path?.split("/").at(-1) ?? "").toLowerCase().split(".");

    // Wherever it stands in the name: a template of such a text (`README.md.erb`) is one as well.
    if (extensions.some((extension) => MEANT_BLANKS.has(extension))) {
        return "line-ends";
    }

    return FREE_INDENTATION.has(extensions.at(-1) ?? "") ? "indentation" : "ends";
};

const isBlank = (character: string | undefined): boolean => character === " " || character === "\t";

/** What a changed line says apart from the whitespace that may be hidden, without its `+` or `-`. */
const contentOf = (text: string, rule: QuietRule): string => {
    let start = 1;
    let end = text.endsWith("\r") ? text.length - 1 : text.length;

    while (rule !== "line-ends" && end > start && isBlank(text[end - 1])) {
        end -= 1;
    }

    // A backslash goes on in the next line only as the very last character.
    if (text[end - 1] === "\\" && isBlank(text[end])) {
        end += 1;
    }

    while (rule === "indentation" && start < end && isBlank(text[start])) {
        start += 1;
    }

    return text.slice(start, end);
};

/** A changed line of one side, with the "No newline at end of file" that may follow it. */
interface ChangedLine {
    at: number;
    content: string;
    note: number | null;
}

/** Lines found once on each side, in the order both have them: the longest run of them that does not cross. */
const anchorsOf = (old: ReadonlyArray<ChangedLine>, current: ReadonlyArray<ChangedLine>): [number, number][] => {
    const places = (lines: ReadonlyArray<ChangedLine>): Map<string, number | null> => {
        const found = new Map<string, number | null>();

        for (const [index, { content }] of lines.entries()) {
            found.set(content, found.has(content) ? null : index);
        }

        return found;
    };
    const inOld = places(old);
    const inNew = places(current);
    const common = [...inNew].flatMap(([content, place]): [number, number][] => {
        const before = inOld.get(content);

        return content === "" || place === null || before == null ? [] : [[before, place]];
    });
    // The smallest last place in the old file of a run of each length, by its index in `common`.
    const ends: number[] = [];
    const previous: (number | undefined)[] = [];

    for (const [index, [before]] of common.entries()) {
        let low = 0;
        let high = ends.length;

        while (low < high) {
            const middle = Math.floor((low + high) / 2);

            if ((common[ends[middle] ?? 0]?.[0] ?? 0) < before) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        previous[index] = ends[low - 1];
        ends[low] = index;
    }

    const anchors: [number, number][] = [];

    for (let index = ends.at(-1); index !== undefined; index = previous[index]) {
        anchors.push(common[index] as [number, number]);
    }

    return anchors.toReversed();
};

/** Which old line each new one is, apart from whitespace. Lines that are found more than once are matched next to those that are not. */
const matchLines = (old: ReadonlyArray<ChangedLine>, current: ReadonlyArray<ChangedLine>): ReadonlyMap<number, number> => {
    const matches = new Map<number, number>();
    const matchBetween = (oldStart: number, oldEnd: number, newStart: number, newEnd: number): void => {
        let [top, left, bottom, right] = [oldStart, newStart, oldEnd, newEnd];
        const isEmpty = (line: ChangedLine | undefined): boolean => line?.content === "";

        while (top < bottom && left < right) {
            const [before, after] = [old[top], current[left]];

            if (before?.content === after?.content) {
                matches.set(left, top);
                top += 1;
                left += 1;
            } else if (isEmpty(before)) {
                top += 1;
            } else if (isEmpty(after)) {
                left += 1;
            } else {
                break;
            }
        }

        while (top < bottom && left < right) {
            const [before, after] = [old[bottom - 1], current[right - 1]];

            if (before?.content === after?.content) {
                matches.set(right - 1, bottom - 1);
                bottom -= 1;
                right -= 1;
            } else if (isEmpty(before)) {
                bottom -= 1;
            } else if (isEmpty(after)) {
                right -= 1;
            } else {
                break;
            }
        }
    };
    let [oldStart, newStart] = [0, 0];

    for (const [before, after] of anchorsOf(old, current)) {
        matchBetween(oldStart, before, newStart, after);
        matches.set(after, before);
        [oldStart, newStart] = [before + 1, after + 1];
    }

    matchBetween(oldStart, old.length, newStart, current.length);

    return matches;
};

/** A hunk of which nothing is left, by the position of its header. */
export interface FoldedHunk {
    folded: number;
}

export interface QuietDiff {
    /** How many changes are not shown: a line that was only re-spaced is one, a blank line that came or went is one. */
    hidden: number;
    /** Whether nothing else has changed in the file. */
    isAll: boolean;
    pairs: ReadonlyArray<DiffPair | FoldedHunk>;
    /** A place for each line of the patch that stays the same whichever lines are kept. */
    places: ReadonlyArray<number>;
}

interface QuietOptions {
    /** Lines to show as they are, by position in the patch: those a comment, a box or a selection is on. */
    kept: ReadonlySet<number>;
    rule: QuietRule;
    /** Hunks to show as they are, by the position of their header. */
    shown: ReadonlySet<number>;
}

/** The rows of a patch side by side, without the changes that are only whitespace. */
export const quietDiff = (
    lines: ReadonlyArray<{ kind: string; text: string }>,
    pairs: ReadonlyArray<DiffPair>,
    { kept, rule, shown }: QuietOptions,
): QuietDiff => {
    const result: (DiffPair | FoldedHunk)[] = [];
    const places = Array.from<number>({ length: lines.length }).fill(0);
    let place = 0;
    let hidden = 0;
    let hunk: { at: number; hidden: number; isKept: boolean; start: number } | undefined;
    let left = 0;
    let removed: number[] = [];
    let added: number[] = [];

    /** Whether the line before, in the same file, goes on in this one: then a blank line that comes or goes ends what it says. */
    const goesOn = (at: number, sign: "+" | "-"): boolean => {
        for (let before = at - 1; before >= 0; before -= 1) {
            const text = lines[before]?.text ?? "";

            if (text.startsWith(sign) || text.startsWith(" ")) {
                return text.replace("\r", "").endsWith("\\");
            }

            if (lines[before]?.kind === "hunk") {
                return false;
            }
        }

        return false;
    };
    const isKept = (...at: (number | null)[]): boolean => (hunk !== undefined && shown.has(hunk.at)) || at.some((line) => line !== null && kept.has(line));
    const push = (pair: DiffPair): void => {
        result.push(pair);

        if (hunk !== undefined && !("full" in pair)) {
            hunk.isKept ||= isKept(pair.new, pair.old) || (pair.same !== true && pair.new !== pair.old);
        }
    };
    const pushChanged = (old: ReadonlyArray<number>, current: ReadonlyArray<number>): void => {
        for (let row = 0; row < Math.max(old.length, current.length); row += 1) {
            push({ new: current[row] ?? null, old: old[row] ?? null });
        }
    };
    const withNote = ({ at, note }: ChangedLine): number[] => (note === null ? [at] : [at, note]);

    /** The lines of a block of changes, each with its note. */
    const changedLines = (positions: ReadonlyArray<number>): ChangedLine[] => {
        const found: ChangedLine[] = [];

        for (const at of positions) {
            const text = lines[at]?.text ?? "";
            const last = found.at(-1);

            if (text.startsWith("\\") && last !== undefined) {
                last.note = at;
            } else {
                found.push({ at, content: contentOf(text, rule), note: null });
            }
        }

        return found;
    };

    const givePlace = (...at: ReadonlyArray<number>): void => {
        place += 1;

        for (const line of at) {
            places[line] = place;
        }
    };

    /** Between two lines that stay, what is gone comes before what is new. */
    const placeBlock = (old: ReadonlyArray<ChangedLine>, current: ReadonlyArray<ChangedLine>, matches: ReadonlyMap<number, number>): void => {
        let [oldStart, newStart] = [0, 0];
        const placeUntil = (oldEnd: number, newEnd: number): void => {
            for (const line of [...old.slice(oldStart, oldEnd), ...current.slice(newStart, newEnd)]) {
                givePlace(...withNote(line));
            }
        };

        for (const [index, line] of current.entries()) {
            const match = matches.get(index);

            if (match !== undefined) {
                placeUntil(match, index);
                givePlace(...withNote(old[match] as ChangedLine), ...withNote(line));
                [oldStart, newStart] = [match + 1, index + 1];
            }
        }

        placeUntil(old.length, current.length);
    };

    const finishBlock = (): void => {
        const old = changedLines(removed);
        const current = changedLines(added);
        const matches = matchLines(old, current);

        placeBlock(old, current, matches);

        const hidesBlankLines = rule !== "line-ends";
        let waitingOld: number[] = [];
        let waitingNew: number[] = [];
        let next = 0;
        const flush = (): void => {
            pushChanged(waitingOld, waitingNew);
            waitingOld = [];
            waitingNew = [];
        };
        const hide = (): void => {
            hidden += 1;

            if (hunk !== undefined) {
                hunk.hidden += 1;
            }
        };
        const passOld = (end: number): void => {
            for (; next < end; next += 1) {
                const line = old[next] as ChangedLine;

                if (hidesBlankLines && line.content === "" && line.note === null && !isKept(line.at) && !goesOn(line.at, "-")) {
                    hide();
                } else {
                    waitingOld.push(...withNote(line));
                }
            }
        };

        for (const [index, line] of current.entries()) {
            const match = matches.get(index);

            if (match !== undefined) {
                passOld(match);
            }

            const before = match === undefined ? undefined : old[match];

            if (before === undefined) {
                if (hidesBlankLines && line.content === "" && !isKept(line.at) && !goesOn(line.at, "+")) {
                    // The line is there in the new file, so it is shown as one that did not change.
                    hide();
                    flush();
                    push({ new: line.at, old: null, same: true });
                } else {
                    waitingNew.push(...withNote(line));
                }

                continue;
            }

            next += 1;
            flush();

            if (isKept(line.at, line.note, before.at, before.note)) {
                pushChanged(withNote(before), withNote(line));
            } else {
                hide();
                push({ new: line.at, old: before.at, same: true });

                if (line.note !== null) {
                    result.push({ full: line.note });
                }
            }
        }

        passOld(old.length);
        flush();
        removed = [];
        added = [];
    };

    const finishHunk = (): void => {
        finishBlock();

        if (hunk === undefined) {
            return;
        }

        if (hunk.hidden > 0 && !hunk.isKept) {
            result.splice(hunk.start, result.length - hunk.start, { folded: hunk.at });
        } else {
            left += 1;
        }

        hunk = undefined;
    };

    for (const pair of pairs) {
        const isFull = "full" in pair;
        const isHeader = isFull && lines[pair.full]?.kind === "hunk";

        if (isHeader) {
            finishHunk();
            hunk = { at: pair.full, hidden: 0, isKept: shown.has(pair.full), start: result.length };
        }

        if (!isFull && pair.old !== pair.new && hunk !== undefined) {
            // Removed lines after added ones are the next block.
            if (pair.old !== null && pair.old > (added.at(-1) ?? pair.old)) {
                finishBlock();
            }

            if (pair.old !== null) {
                removed.push(pair.old);
            }

            if (pair.new !== null) {
                added.push(pair.new);
            }

            continue;
        }

        finishBlock();
        givePlace(...(isFull ? [pair.full] : [pair.new, pair.old].filter((at) => at !== null)));
        push(pair);
    }

    finishHunk();

    return { hidden, isAll: hidden > 0 && left === 0, pairs: result, places };
};
