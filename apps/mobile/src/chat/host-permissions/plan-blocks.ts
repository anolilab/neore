import type { UnseenPiece } from "@neore/ai/utils/unseen-text";

/** The most characters and lines of one block: a text far taller than the screen can be drawn blank, and a plan may hold 40,000 characters. */
const BLOCK_CHARACTERS = 2000;
const BLOCK_LINES = 40;
const AFTER_LINE_FEED = /(?<=\n)/u;

const lengthOf = (pieces: ReadonlyArray<UnseenPiece>): number => {
    let length = 0;

    for (const piece of pieces) {
        length += piece.kind === "mark" ? piece.label.length : piece.text.length;
    }

    return length;
};

/** The parts of a piece, of which only the first says that the rest of the text is folded. */
const split = (piece: UnseenPiece, partsOf: (text: string) => string[]): UnseenPiece[] => {
    if (piece.kind === "mark") {
        return [piece];
    }

    return partsOf(piece.text).map((text, index) => {
        return { kind: index === 0 ? piece.kind : "text", text };
    });
};

/** That many whole characters at a time. */
const chunksOf = (text: string): string[] => {
    const characters = [...text];
    const chunks: string[] = [];

    for (let start = 0; start < characters.length; start += BLOCK_CHARACTERS) {
        chunks.push(characters.slice(start, start + BLOCK_CHARACTERS).join(""));
    }

    return chunks;
};

/** The pieces of each line, the last of which ends with the line feed. */
const linesOf = (pieces: ReadonlyArray<UnseenPiece>): UnseenPiece[][] => {
    const parts = pieces.flatMap((piece) => split(piece, (text) => text.split(AFTER_LINE_FEED)));
    const lines: UnseenPiece[][] = [[]];

    for (const part of parts) {
        lines.at(-1)?.push(part);

        if (part.kind !== "mark" && part.text.endsWith("\n")) {
            lines.push([]);
        }
    }

    return lines;
};

/** `runs` one after the other, as many in a group as fit in a block. */
const grouped = (runs: ReadonlyArray<UnseenPiece[]>, most: number): UnseenPiece[][] => {
    const groups: UnseenPiece[][] = [[]];
    let characters = 0;
    let count = 0;

    for (const run of runs) {
        const length = lengthOf(run);

        const isFull = count >= most || characters + length > BLOCK_CHARACTERS;

        if (isFull && count > 0) {
            groups.push([]);
            characters = 0;
            count = 0;
        }

        groups.at(-1)?.push(...run);
        characters += length;
        count += 1;
    }

    return groups;
};

/** The pieces of a block with one element for its lines, not one each, and without the line feed it ends on, which is the break itself. */
const joined = (block: ReadonlyArray<UnseenPiece>): UnseenPiece[] => {
    const pieces: UnseenPiece[] = [];

    for (const [index, piece] of block.entries()) {
        const last = pieces.at(-1);

        if (piece.kind === "mark") {
            pieces.push(piece);
            continue;
        }

        const isLast = index === block.length - 1;
        const text = isLast && piece.text.endsWith("\n") ? piece.text.slice(0, -1) : piece.text;

        if (last !== undefined && piece.kind === "text" && last.kind !== "mark") {
            pieces[pieces.length - 1] = { ...last, text: last.text + text };
        } else {
            pieces.push({ ...piece, text });
        }
    }

    return pieces;
};

/**
 * The marked pieces of a plan in blocks short enough to be drawn, one below the other. Nothing is left out: the breaks fall between
 * lines, and inside a line only when it alone is longer than a block, so one command never reads as two.
 */
export const planBlocks = (pieces: ReadonlyArray<UnseenPiece>): UnseenPiece[][] => {
    const runs = linesOf(pieces).flatMap((line) => {
        const parts = line.flatMap((piece) => split(piece, chunksOf));

        // One run for a line that fits.
        return grouped(
            parts.map((part) => [part]),
            Infinity,
        );
    });

    return grouped(runs, BLOCK_LINES).map((block) => joined(block));
};
