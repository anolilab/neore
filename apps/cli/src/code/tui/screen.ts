/**
 * Draws frames on the terminal: only the rows that changed, a scrolled part by scrolling it, and each row placed by its own
 * address, so a character the terminal draws wider than expected can spoil its own row and no other. Every byte the UI sends
 * to the terminal passes through here or is one of the fixed sequences of `terminal.ts`; text always goes through
 * `encodeLine`, which lets no control character out.
 */
import type { Line, Theme } from "./style";
import { encodeLine } from "./style";

export interface Frame {
    cursor?: { column: number; row: number };
    rows: ReadonlyArray<Line>;
}

/** Asks for the background colour. Not every terminal answers; every one answers `Screen.ask`. */
export const ASK_BACKGROUND = "\u{1B}]11;?\u{7}";

const moveTo = (row: number, column = 0): string => `\u{1B}[${String(row + 1)};${String(column + 1)}H`;

/** The fewest rows a scroll must save to be worth its own commands. */
const MIN_SAVED = 4;

interface Shift {
    /** The rows of the region: from (inclusive), to (exclusive). */
    from: number;
    lines: number;
    to: number;
}

/** Whether `next` is `before` with a run of rows moved up by a few lines, which the terminal can do itself. */
const findShift = (before: ReadonlyArray<string>, next: ReadonlyArray<string>): Shift | undefined => {
    const from = next.findIndex((row, index) => row !== before[index]);

    if (from === -1) {
        return undefined;
    }

    for (let lines = 1; lines <= 10; lines += 1) {
        let end = from;

        while (end + lines < before.length && next[end] === before[end + lines]) {
            end += 1;
        }

        const saved = next.slice(from, end).filter((row, index) => row !== before[from + index]).length;

        if (saved >= MIN_SAVED) {
            return { from, lines, to: end + lines };
        }
    }

    return undefined;
};

export class Screen {
    private rows: string[] | undefined;

    private cursor = "";

    public constructor(private readonly write: (text: string) => void) {}

    /** What is on the terminal is unknown: the next frame draws everything. */
    public invalidate(): void {
        this.rows = undefined;
    }

    public draw(frame: Frame, columns: number, theme: Theme): void {
        const next = frame.rows.map((row) => encodeLine(row, columns, theme));
        const cursor = frame.cursor ? `${moveTo(frame.cursor.row, Math.min(frame.cursor.column, columns - 1))}\u{1B}[?25h` : "";
        let before = this.rows;
        let out = "";

        if (before?.length === next.length) {
            const shift = findShift(before, next);

            if (shift) {
                out += `\u{1B}[${String(shift.from + 1)};${String(shift.to)}r\u{1B}[${String(shift.lines)}S\u{1B}[r`;
                before = [
                    ...before.slice(0, shift.from),
                    ...before.slice(shift.from + shift.lines, shift.to),
                    ...next.slice(0, shift.lines).map(() => ""),
                    ...before.slice(shift.to),
                ];
            }
        } else {
            out += "\u{1B}[0m\u{1B}[2J";
            before = next.map(() => "");
        }

        for (const [index, row] of next.entries()) {
            if (row !== before[index]) {
                out += `${moveTo(index)}${row}\u{1B}[K`;
            }
        }

        this.rows = next;

        if (out === "" && cursor === this.cursor) {
            return;
        }

        this.cursor = cursor;
        // Hidden while the rows are written, and between the marks of a synchronized update where the terminal knows them.
        this.write(`\u{1B}[?2026h\u{1B}[?25l${out}${cursor}\u{1B}[?2026l`);
    }

    /**
     * Asks where the cursor is, first from as far as it can go, then from a place of the question's own, and puts it back. The
     * first answer is the terminal's real size, the second names the question it belongs to.
     */
    public ask(row: number, column: number): void {
        this.write(`\u{1B}[999;999H\u{1B}[6n${moveTo(row - 1, column - 1)}\u{1B}[6n${this.cursor}`);
    }

    /** The clipboard of the person's own terminal, also over SSH. The text travels encoded, so nothing in it is a command. */
    public copy(text: string): void {
        this.write(`\u{1B}]52;c;${Buffer.from(text, "utf8").toString("base64")}\u{7}`);
    }
}
