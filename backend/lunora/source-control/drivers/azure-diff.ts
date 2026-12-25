/**
 * A unified patch from the two versions of a file, for a host that hands out no patch text. Pure and bounded: common lines at both
 * ends are set aside first, the rest is compared with Myers' algorithm up to a number of edits, and past that the differing middle is
 * shown as replaced. That is still a correct patch, only not the shortest one.
 */

/** Edits looked for before the middle is shown as replaced. The work grows with its square. */
const MAX_EDITS = 1000;
const CONTEXT_LINES = 3;
/** Git reads this many bytes of a file to tell whether it is binary. */
const BINARY_PROBE_BYTES = 8000;
const NO_NEWLINE = String.raw`\ No newline at end of file`;

interface LineDiff {
    additions: number;
    deletions: number;
    /** The hunks, without file headers; `null` when the two versions are the same. */
    patch: string | null;
}

export const isBinary = (bytes: Uint8Array): boolean => bytes.subarray(0, BINARY_PROBE_BYTES).includes(0);

const LATIN_1_CHUNK = 8192;

/** One character for each byte, so two different contents never read the same. */
const asLatin1 = (bytes: Uint8Array): string => {
    let text = "";

    for (let start = 0; start < bytes.length; start += LATIN_1_CHUNK) {
        text += String.fromCodePoint(...bytes.subarray(start, start + LATIN_1_CHUNK));
    }

    return text;
};

/**
 * Both versions of a file as text, in one encoding. Text that is not UTF-8 is read byte by byte: decoded as if it were, every byte that
 * does not fit becomes the same mark, and a change between two of them would not show. So is the other version, or a file only saved in
 * another encoding would look untouched. The byte order mark is kept, since adding one is a change too.
 */
export const decodeBoth = (before: Uint8Array, after: Uint8Array): [string, string] => {
    try {
        const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

        return [utf8.decode(before), utf8.decode(after)];
    } catch {
        return [asLatin1(before), asLatin1(after)];
    }
};

/** The lines, each with its own line end, so a last line without one differs from the same line with one. */
const linesOf = (text: string): string[] => {
    const lines: string[] = [];
    let start = 0;

    while (start < text.length) {
        const newline = text.indexOf("\n", start);
        const end = newline === -1 ? text.length : newline + 1;

        lines.push(text.slice(start, end));
        start = end;
    }

    return lines;
};

/** Pairs of equal lines (indexes into `before` and `after`), in order; `null` past {@link MAX_EDITS} edits. */
const matchLines = (before: ReadonlyArray<string>, after: ReadonlyArray<string>): [number, number][] | null => {
    const limit = Math.min(before.length + after.length, MAX_EDITS);
    const offset = limit + 1;
    // The furthest line of `before` reached on each diagonal, and a copy of it for each number of edits, to walk back.
    const reached = new Int32Array(2 * offset + 1);
    const steps: Int32Array[] = [];

    for (let edits = 0; edits <= limit; edits += 1) {
        steps.push(reached.slice(offset - edits - 1, offset + edits + 2));

        for (let diagonal = -edits; diagonal <= edits; diagonal += 2) {
            const down = reached[offset + diagonal + 1] ?? 0;
            const right = reached[offset + diagonal - 1] ?? 0;
            let x = diagonal === -edits || (diagonal !== edits && right < down) ? down : right + 1;

            while (x < before.length && x - diagonal < after.length && before[x] === after[x - diagonal]) {
                x += 1;
            }

            reached[offset + diagonal] = x;

            if (x >= before.length && x - diagonal >= after.length) {
                return walkBack(steps, before.length, after.length);
            }
        }
    }

    return null;
};

const walkBack = (steps: ReadonlyArray<Int32Array>, beforeLength: number, afterLength: number): [number, number][] => {
    const pairs: [number, number][] = [];
    let x = beforeLength;
    let y = afterLength;

    for (let edits = steps.length - 1; edits >= 0; edits -= 1) {
        const step = steps[edits] as Int32Array;
        const at = (diagonal: number): number => step[diagonal + edits + 1] ?? 0;
        const diagonal = x - y;
        const previous = diagonal === -edits || (diagonal !== edits && at(diagonal - 1) < at(diagonal + 1)) ? diagonal + 1 : diagonal - 1;
        const fromX = edits === 0 ? 0 : at(previous);
        const fromY = edits === 0 ? 0 : fromX - previous;

        while (x > fromX && y > fromY) {
            x -= 1;
            y -= 1;
            pairs.push([x, y]);
        }

        x = fromX;
        y = fromY;
    }

    return pairs.toReversed();
};

interface Edit {
    line: string;
    sign: " " | "+" | "-";
}

const editsOf = (before: ReadonlyArray<string>, after: ReadonlyArray<string>): Edit[] => {
    let head = 0;

    while (head < before.length && head < after.length && before[head] === after[head]) {
        head += 1;
    }

    let tail = 0;

    while (tail < before.length - head && tail < after.length - head && before.at(-1 - tail) === after.at(-1 - tail)) {
        tail += 1;
    }

    const middleBefore = before.slice(head, before.length - tail);
    const middleAfter = after.slice(head, after.length - tail);
    const signed = (lines: ReadonlyArray<string>, sign: Edit["sign"]): Edit[] =>
        lines.map((line) => {
            return { line, sign };
        });
    const edits = signed(before.slice(0, head), " ");
    let x = 0;
    let y = 0;

    // The last pair stands for the end of both, so what differs after the last common line is written too.
    const pairs = [...(matchLines(middleBefore, middleAfter) ?? []), [middleBefore.length, middleAfter.length] as const];

    for (const [nextX, nextY] of pairs) {
        for (const edit of [...signed(middleBefore.slice(x, nextX), "-"), ...signed(middleAfter.slice(y, nextY), "+")]) {
            edits.push(edit);
        }

        if (nextX < middleBefore.length) {
            edits.push({ line: middleBefore[nextX] as string, sign: " " });
        }

        x = nextX + 1;
        y = nextY + 1;
    }

    return [...edits, ...signed(before.slice(before.length - tail), " ")];
};

/** `@@ -3,4 +3,5 @@`: a side with no lines names the line before it, as git does. */
const rangeOf = (start: number, count: number): string => {
    const first = count === 0 ? start - 1 : start;

    return count === 1 ? String(first) : `${String(first)},${String(count)}`;
};

export const diffLines = (before: string, after: string): LineDiff => {
    const edits = editsOf(linesOf(before), linesOf(after));
    const output: string[] = [];
    let additions = 0;
    let deletions = 0;
    let beforeLine = 1;
    let afterLine = 1;
    let index = 0;

    while (index < edits.length) {
        if (edits[index]?.sign === " ") {
            index += 1;
            beforeLine += 1;
            afterLine += 1;
            continue;
        }

        const start = Math.max(0, index - CONTEXT_LINES);
        let end = index;

        // The hunk goes on while the next change is close enough for their context to touch.
        for (let next = index; next < edits.length && next - end <= 2 * CONTEXT_LINES; next += 1) {
            if (edits[next]?.sign !== " ") {
                end = next + 1;
            }
        }

        const hunk = edits.slice(start, Math.min(edits.length, end + CONTEXT_LINES));
        const added = hunk.filter((edit) => edit.sign === "+").length;
        const removed = hunk.filter((edit) => edit.sign === "-").length;
        const shared = hunk.length - added - removed;
        const lead = index - start;

        output.push(`@@ -${rangeOf(beforeLine - lead, shared + removed)} +${rangeOf(afterLine - lead, shared + added)} @@`);

        for (const { line, sign } of hunk) {
            output.push(line.endsWith("\n") ? `${sign}${line.slice(0, -1)}` : `${sign}${line}\n${NO_NEWLINE}`);
        }

        additions += added;
        deletions += removed;
        beforeLine += shared + removed - lead;
        afterLine += shared + added - lead;
        index = start + hunk.length;
    }

    return { additions, deletions, patch: output.length === 0 ? null : output.join("\n") };
};
