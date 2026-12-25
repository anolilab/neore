/**
 * Questions to the terminal: "where is your cursor", each asked from a place of its own, so the answer names its question. A
 * terminal answers in the order it reads, after it has drawn what came before, so an answer proves that much is on the screen.
 *
 * Each question also has the terminal go as far to the lower right as it can and say where that is: its real size. A window
 * smaller than the system says it is would cut what was drawn, at an edge nobody knows of.
 */

export interface Size {
    columns: number;
    rows: number;
}

interface Outstanding {
    column: number;
    onAnswer: (isLatest: boolean, size: Size | undefined) => void;
    row: number;
}

/** The places questions are asked from: inside the smallest screen a permission request is shown on, and never in row 1 (`keys.ts`). */
const COLUMNS = 20;
const ROWS = 6;
const MAX_OUTSTANDING = 50;

export class Questions {
    private next = 0;

    private outstanding: Outstanding[] = [];

    /** The corner the terminal reported since the last answer: it comes just before the answer it belongs to. */
    private size: Size | undefined;

    public constructor(private readonly ask: (row: number, column: number) => void) {}

    public put(onAnswer: Outstanding["onAnswer"]): void {
        const row = 2 + (Math.floor(this.next / COLUMNS) % ROWS);
        const column = 2 + (this.next % COLUMNS);

        this.next = (this.next + 1) % (COLUMNS * ROWS);
        this.outstanding = [...this.outstanding, { column, onAnswer, row }].slice(-MAX_OUTSTANDING);
        this.ask(row, column);
    }

    /** An answer that names no open question is not one. */
    public answer(row: number, column: number): void {
        // Outside the places questions are asked from.
        if (row > ROWS + 1 || column > COLUMNS + 1) {
            this.size = { columns: column, rows: row };

            return;
        }

        const index = this.outstanding.findIndex((question) => question.row === row && question.column === column);
        const question = this.outstanding[index];

        if (question) {
            // Those before it were read before it, and their answers are lost.
            this.outstanding = this.outstanding.slice(index + 1);
            question.onAnswer(this.outstanding.length === 0, this.size);
            this.size = undefined;
        }
    }

    /** Answers still on their way are for nobody: the terminal was someone else's in the meantime. */
    public forget(): void {
        this.outstanding = [];
        this.size = undefined;
    }
}
