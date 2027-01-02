/**
 * A unified diff of two texts, and its line counts. Pure: the texts are whatever an agent wrote, so every size here
 * is bounded and nothing is evaluated.
 */

/** Marks a last line that had no newline; the text of a file cannot hold a NUL (`changes.ts` refuses those). */
const NO_EOL = "\u{0}";
const CONTEXT_LINES = 3;
/** The most cells the line-matching table may have (4 bytes each). Past it, a shortest edit script is searched for. */
const MAX_TABLE_CELLS = 4_000_000;

/**
 * The most differing lines that search goes to: its trace is about this squared, the table's own size. Past it too, the changed middle is
 * shown as removed, then added.
 */
const MAX_EDITS = 2000;
/** The cells of both, for a whole turn: past it, every further file is counted as all removed, then all added. */
const MAX_TURN_CELLS = 16_000_000;

interface Op {
    kind: " " | "+" | "-";
    line: string;
}

/**
 * What one turn may spend on diffs, shared by all its files and spent as they are diffed: table cells (CPU and
 * memory of the line matching) and bytes of patch text. A file past either still gets its counts.
 */
export class DiffLimits {
    public constructor(
        private cells: number,
        private patchBytes: number,
    ) {}

    /** Takes `cells` of the table budget when there are that many left. */
    public spendCells(cells: number): boolean {
        if (cells > this.cells) {
            return false;
        }

        this.cells -= cells;

        return true;
    }

    /** Whether a patch of this many bytes still fits; it is not taken until {@link spendBytes}. */
    public fits(bytes: number): boolean {
        return bytes <= this.patchBytes;
    }

    public spendBytes(bytes: number): void {
        this.patchBytes -= bytes;
    }

    public get exhausted(): boolean {
        return this.patchBytes <= 0;
    }
}

export const newDiffLimits = (patchBytes: number): DiffLimits => new DiffLimits(MAX_TURN_CELLS, patchBytes);

export interface FileDiff {
    added: number;
    /** The changed middle was too large to match line by line (`isExactOnly` asked): nothing was built or counted. */
    coarse?: boolean;
    /** The patch would not fit the limits, so it was not built. */
    overflow?: boolean;
    /** The patch text; empty when it was not printed (`overflow`) or the texts are equal. */
    patch: string;
    removed: number;
}

const ops = (kind: Op["kind"], lines: string[]): Op[] =>
    lines.map((line) => {
        return { kind, line };
    });

const splitLines = (text: string): string[] => {
    if (text === "") {
        return [];
    }

    const lines = text.split("\n");

    if (lines.at(-1) === "") {
        lines.pop();
    } else {
        lines[lines.length - 1] += NO_EOL;
    }

    return lines;
};

/** How many lines of `a[i..]` and `b[j..]` match, for every pair: the longest common subsequence table. */
const matchTable = (a: string[], b: string[]): Uint32Array => {
    const width = b.length + 1;
    const table = new Uint32Array((a.length + 1) * width);

    for (let i = a.length - 1; i >= 0; i -= 1) {
        for (let j = b.length - 1; j >= 0; j -= 1) {
            const down = table[(i + 1) * width + j];
            const right = table[i * width + j + 1];

            table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(down, right);
        }
    }

    return table;
};

/** The matched pairs of lines of the shortest edit script, read back from the furthest points each round of the search reached. */
const matchedPairs = (trace: ReadonlyArray<Int32Array>, n: number, m: number): [number, number][] => {
    const pairs: [number, number][] = [];
    let x = n;
    let y = m;

    for (let d = trace.length - 1; d >= 0; d -= 1) {
        // Round `d` holds the diagonals `-d - 1` to `d + 1`.
        const furthest = (diagonal: number): number => trace[d][diagonal + d + 1];
        const k = x - y;
        const previous = k === -d || (k !== d && furthest(k - 1) < furthest(k + 1)) ? k + 1 : k - 1;
        const previousX = furthest(previous);
        const previousY = previousX - previous;

        while (x > previousX && y > previousY) {
            x -= 1;
            y -= 1;
            pairs.push([x, y]);
        }

        x = previousX;
        y = previousY;
    }

    // eslint-disable-next-line unicorn/no-array-reverse -- built here; this package's TypeScript lib predates `toReversed`
    return pairs.reverse();
};

/** The script of the matched pairs: what lies before each, and after the last, is removed, then added. */
const scriptOf = (pairs: ReadonlyArray<[number, number]>, a: string[], b: string[]): Op[] => {
    const parts: Op[][] = [];
    let i = 0;
    let j = 0;

    for (const [x, y] of [...pairs, [a.length, b.length] as const]) {
        parts.push(ops("-", a.slice(i, x)), ops("+", b.slice(j, y)), ops(" ", a.slice(x, x + 1)));
        i = x + 1;
        j = y + 1;
    }

    return parts.flat();
};

/**
 * One round of the search: the furthest each diagonal gets with `d` lines that differ. `matched` is the equal lines walked over, and
 * `isDone` says one diagonal reached the end of both.
 */
const searchRound = (furthest: Int32Array, offset: number, d: number, a: string[], b: string[]): { isDone: boolean; matched: number } => {
    let matched = 0;

    for (let k = -d; k <= d; k += 2) {
        const isDown = k === -d || (k !== d && furthest[offset + k - 1] < furthest[offset + k + 1]);
        let x = isDown ? furthest[offset + k + 1] : furthest[offset + k - 1] + 1;
        let y = x - k;

        while (x < a.length && y < b.length && a[x] === b[y]) {
            x += 1;
            y += 1;
            matched += 1;
        }

        // eslint-disable-next-line no-param-reassign -- the search's own rows, kept from round to round
        furthest[offset + k] = x;

        if (x >= a.length && y >= b.length) {
            return { isDone: true, matched };
        }
    }

    return { isDone: false, matched };
};

/**
 * Myers' shortest edit script, for two runs too long for the table that differ in few lines: two changes far apart in a long file. Every
 * round and every matched line is spent from the turn's cells. Undefined past {@link MAX_EDITS} or the budget.
 */
const searchedMiddle = (a: string[], b: string[], limits: DiffLimits): Op[] | undefined => {
    const max = Math.min(a.length + b.length, MAX_EDITS);
    const offset = max + 1;
    const furthest = new Int32Array(2 * max + 3);
    const trace: Int32Array[] = [];

    for (let d = 0; d <= max; d += 1) {
        trace.push(furthest.slice(offset - d - 1, offset + d + 2));

        const { isDone, matched } = searchRound(furthest, offset, d, a, b);

        if (!limits.spendCells(2 * d + 3 + matched)) {
            return undefined;
        }

        if (isDone) {
            return scriptOf(matchedPairs(trace, a.length, b.length), a, b);
        }
    }

    return undefined;
};

/** The edit script of the changed middle; undefined when neither the table nor the search could match it. */
const diffMiddle = (a: string[], b: string[], limits: DiffLimits): Op[] | undefined => {
    // One side empty is all removed or all added, with nothing to match.
    if (a.length === 0 || b.length === 0) {
        return [...ops("-", a), ...ops("+", b)];
    }

    const cells = (a.length + 1) * (b.length + 1);

    if (cells > MAX_TABLE_CELLS || !limits.spendCells(cells)) {
        return searchedMiddle(a, b, limits);
    }

    const width = b.length + 1;
    const table = matchTable(a, b);
    const script: Op[] = [];
    let i = 0;
    let j = 0;

    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
            script.push({ kind: " ", line: a[i] });
            i += 1;
            j += 1;
        } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
            script.push({ kind: "-", line: a[i] });
            i += 1;
        } else {
            script.push({ kind: "+", line: b[j] });
            j += 1;
        }
    }

    return [...script, ...ops("-", a.slice(i)), ...ops("+", b.slice(j))];
};

/** `isCoarse`: the changed middle was shown as removed, then added, and may name lines that stayed. */
const diffLines = (a: string[], b: string[], limits: DiffLimits): { isCoarse: boolean; script: Op[] } => {
    let start = 0;

    while (start < a.length && start < b.length && a[start] === b[start]) {
        start += 1;
    }

    let endA = a.length;
    let endB = b.length;

    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
        endA -= 1;
        endB -= 1;
    }

    const removed = a.slice(start, endA);
    const added = b.slice(start, endB);
    const middle = diffMiddle(removed, added, limits);

    return {
        isCoarse: middle === undefined,
        script: [...ops(" ", a.slice(0, start)), ...(middle ?? [...ops("-", removed), ...ops("+", added)]), ...ops(" ", a.slice(endA))],
    };
};

const printLine = (op: Op): string => op.line.endsWith(NO_EOL) ? `${op.kind}${op.line.slice(0, -1)}\n\\ No newline at end of file` : `${op.kind}${op.line}`;

/** The stretches of the script that show a change with its context, nearby ones joined into one. */
const hunkRanges = (script: Op[]): { end: number; start: number }[] => {
    const ranges: { end: number; start: number }[] = [];

    for (const [index, op] of script.entries()) {
        if (op.kind === " ") {
            continue;
        }

        const start = Math.max(0, index - CONTEXT_LINES);
        const end = Math.min(script.length, index + CONTEXT_LINES + 1);
        const last = ranges.at(-1);

        if (last !== undefined && start <= last.end) {
            last.end = end;
        } else {
            ranges.push({ end, start });
        }
    }

    return ranges;
};

/** How many lines of one side come before each op: `kind` is the op kind that is NOT on that side. */
const linesBefore = (script: Op[], absent: Op["kind"]): number[] => {
    const counts: number[] = [];
    let seen = 0;

    for (const op of script) {
        counts.push(seen);
        seen += op.kind === absent ? 0 : 1;
    }

    return counts;
};

const printHunk = (script: Op[], start: number, end: number, before: number[], after: number[], heading: string): string[] => {
    const slice = script.slice(start, end);
    const oldLines = slice.filter((op) => op.kind !== "+").length;
    const newLines = slice.filter((op) => op.kind !== "-").length;
    // A side with no lines in the hunk is named by the line before it.
    const oldStart = before[start] + Math.sign(oldLines);
    const newStart = after[start] + Math.sign(newLines);

    return [`@@ -${String(oldStart)},${String(oldLines)} +${String(newStart)},${String(newLines)} @@${heading}`, ...slice.map((op) => printLine(op))];
};

/**
 * `null` for a side that does not exist (a created or a deleted file). Identical texts give no patch and zero
 * counts. The patch is built hunk by hunk and abandoned (`overflow`) once it passes what `limits` has left.
 * `heading` follows every hunk header, as a section heading does. With `isExactOnly` a middle too large to match is `coarse`, not shown.
 */
export const unifiedDiff = (
    path: string,
    before: string | null,
    after: string | null,
    limits: DiffLimits = newDiffLimits(Number.MAX_SAFE_INTEGER),
    { heading = "", isExactOnly = false }: { heading?: string; isExactOnly?: boolean } = {},
): FileDiff => {
    const { isCoarse, script } = diffLines(splitLines(before ?? ""), splitLines(after ?? ""), limits);

    if (isCoarse && isExactOnly) {
        return { added: 0, coarse: true, patch: "", removed: 0 };
    }

    const added = script.filter((op) => op.kind === "+").length;
    const removed = script.filter((op) => op.kind === "-").length;

    if (added === 0 && removed === 0 && before === after) {
        return { added, patch: "", removed };
    }

    if (limits.exhausted) {
        return { added, overflow: true, patch: "", removed };
    }

    const oldBefore = linesBefore(script, "+");
    const newBefore = linesBefore(script, "-");
    const out = [`--- ${before === null ? "/dev/null" : `a/${path}`}`, `+++ ${after === null ? "/dev/null" : `b/${path}`}`];
    let size = out.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);

    for (const { end, start } of hunkRanges(script)) {
        const hunk = printHunk(script, start, end, oldBefore, newBefore, heading);

        size += hunk.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);

        if (!limits.fits(size)) {
            return { added, overflow: true, patch: "", removed };
        }

        out.push(...hunk);
    }

    limits.spendBytes(size);

    return { added, patch: `${out.join("\n")}\n`, removed };
};

/**
 * The diff of a file from its two recorded texts, the one reading of them that the turn's change summary shows and the block undo finds
 * its blocks in: a middle too large to match is `coarse` and not shown, never matched loosely. A change here moves both.
 */
export const recordedDiff = (path: string, before: string | null, after: string | null, limits?: DiffLimits): FileDiff =>
    unifiedDiff(path, before, after, limits, { isExactOnly: true });

/**
 * The heading of a hunk whose texts are a part of a file: its numbers count within the part. `part` keeps the headers of one file apart,
 * which is how the clients tell its hunks. `isPartial`: the file's own diff is known and did not fit. Every reader of a patch takes a heading.
 */
export const excerptHeading = (part: number, isPartial = false): string =>
    ` excerpt ${String(part)}: line numbers are not the file's${isPartial ? "; the whole change is too large to show" : ""}`;

/** One change of one text into another; `null` for a side that does not exist. */
export interface Edit {
    after: string | null;
    before: string | null;
}

/**
 * Edits reported as parts of a file, each diffed on its own under one file header: joining the first part to the last would show a change
 * nobody made. A file that ends up deleted shows that alone, as the read that saw it go had it: no line added is how a reader tells.
 */
export const excerptDiff = (path: string, edits: ReadonlyArray<Edit>, limits: DiffLimits, isPartial = false): FileDiff => {
    const first = edits[0]?.before ?? null;
    const last = edits.at(-1);

    if (last !== undefined && last.after === null) {
        return unifiedDiff(path, first === null ? null : last.before, null, limits);
    }

    const diffs = edits.map(({ after, before }, index) => unifiedDiff(path, before, after, limits, { heading: excerptHeading(index + 1, isPartial) }));
    // Each without its own two header lines: the file's is from its first side to its last.
    const hunks = diffs.map(({ patch }) => patch.slice(patch.indexOf("\n@@ ") + 1)).filter((patch) => patch.startsWith("@@ "));
    const header = `--- ${first === null ? "/dev/null" : `a/${path}`}\n+++ b/${path}\n`;

    return {
        added: diffs.reduce((total, { added }) => total + added, 0),
        removed: diffs.reduce((total, { removed }) => total + removed, 0),
        ...(diffs.some(({ overflow }) => overflow === true) && { overflow: true }),
        patch: hunks.length === 0 ? "" : header + hunks.join(""),
    };
};
