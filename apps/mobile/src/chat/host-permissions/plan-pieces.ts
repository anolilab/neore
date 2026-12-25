/** The most characters and lines of one piece: a text far taller than the screen can be drawn blank, and a plan may hold 40,000 characters. */
const PIECE_CHARACTERS = 2000;
const PIECE_LINES = 40;

/**
 * `plan` cut into pieces short enough to be drawn, one below the other. Nothing is left out: the breaks fall between lines, and inside a
 * line only when it alone is longer than a piece.
 */
export const planPieces = (plan: string): string[] => {
    const pieces: string[] = [];
    let lines: string[] = [];
    let length = 0;
    const close = () => {
        if (lines.length === 0) {
            return;
        }

        pieces.push(lines.join("\n"));
        lines = [];
        length = 0;
    };

    for (const line of plan.split("\n")) {
        if (lines.length >= PIECE_LINES || length + line.length > PIECE_CHARACTERS) {
            close();
        }

        // By whole characters, so that none is split in two.
        const characters = line.length > PIECE_CHARACTERS ? [...line] : undefined;

        if (characters === undefined) {
            lines.push(line);
            length += line.length + 1;
        } else {
            for (let start = 0; start < characters.length; start += PIECE_CHARACTERS) {
                pieces.push(characters.slice(start, start + PIECE_CHARACTERS).join(""));
            }
        }
    }

    close();

    return pieces;
};
