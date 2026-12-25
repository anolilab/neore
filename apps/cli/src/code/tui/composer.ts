/**
 * The message being written: text, a cursor and the history. Pure; positions are UTF-16 offsets that always stand between two
 * characters a person counts as one.
 */
import type { Key } from "./keys";
import { cells, clean, clusters } from "./text";

/** The longest message: what a model can take in one prompt is less, and every key press lays the text out again. */
export const MAX_MESSAGE = 200_000;

const WORD = /[\p{L}\p{N}_]/u;
const WORD_AFTER = /^[^\p{L}\p{N}_]*[\p{L}\p{N}_]+|^[^\p{L}\p{N}_]+/u;

export interface ComposerRow {
    /** The offset in the text where this row starts. */
    start: number;
    text: string;
}

export interface ComposerLayout {
    column: number;
    row: number;
    rows: ComposerRow[];
}

/** The text in rows of `width` cells, and where the cursor stands in them. */
export const layoutComposer = (text: string, cursor: number, width: number): ComposerLayout => {
    const rows: ComposerRow[] = [];
    let row = 0;
    let column = 0;
    let offset = 0;

    for (const line of text.split("\n")) {
        let start = offset;
        let shown = "";
        let used = 0;

        for (const cluster of clusters(line)) {
            // A tab may be several cells of one character: they stay together.
            const drawn = cells(cluster);
            const size = drawn.reduce((sum, cell) => sum + cell.width, 0);

            if (used + size > width && used > 0) {
                rows.push({ start, text: shown });
                start = offset;
                shown = "";
                used = 0;
            }

            if (offset === cursor) {
                row = rows.length;
                column = used;
            }

            shown += drawn.map((cell) => cell.text).join("");
            used += size;
            offset += cluster.length;
        }

        if (offset === cursor) {
            // After the last character of a full row the cursor stands on the row below.
            if (used >= width) {
                rows.push({ start, text: shown });
                start = offset;
                shown = "";
                used = 0;
            }

            row = rows.length;
            column = used;
        }

        rows.push({ start, text: shown });
        offset += 1;
    }

    return { column, row, rows };
};

export class Composer {
    private at = 0;

    private draft = "";

    /** The place in the history shown now; the length of the history is the draft. */
    private place: number;

    private value = "";

    public constructor(private readonly history: string[] = []) {
        this.place = history.length;
    }

    public get cursor(): number {
        return this.at;
    }

    public get text(): string {
        return this.value;
    }

    public set(text: string): void {
        this.value = text.slice(0, MAX_MESSAGE);
        this.at = this.value.length;
    }

    /** Puts typed or pasted text at the cursor. Returns false when it did not fit whole. */
    public insert(text: string): boolean {
        const added = clean(text);
        const room = MAX_MESSAGE - this.value.length;
        const kept = added.slice(0, Math.max(0, room));

        this.value = this.value.slice(0, this.at) + kept + this.value.slice(this.at);
        this.at += kept.length;

        return kept.length === added.length;
    }

    /** Takes the message out and remembers it. */
    public submit(): string {
        const text = this.value;

        this.remember(text);
        this.clear();

        return text;
    }

    public clear(): void {
        this.value = "";
        this.at = 0;
        this.draft = "";
        this.place = this.history.length;
    }

    /** Adds a message to the history unless it repeats the last one. */
    public remember(text: string): void {
        if (text.trim() !== "" && this.history.at(-1) !== text) {
            this.history.push(text);
        }

        this.place = this.history.length;
    }

    /** Handles an editing key; false when it is not one. `width` is the width of a row, for moving up and down. */
    public press(key: Key, width: number): boolean {
        const name = `${key.ctrl ? "ctrl+" : ""}${key.alt ? "alt+" : ""}${key.name}`;

        switch (name) {
            case "alt+b":
            case "alt+left":
            case "ctrl+left": {
                this.at -= this.wordBefore();

                return true;
            }
            case "alt+backspace":
            case "ctrl+w": {
                this.remove(this.at - this.wordBefore(), this.at);

                return true;
            }
            case "alt+d": {
                this.remove(this.at, this.at + this.after(WORD_AFTER));

                return true;
            }
            case "alt+enter":
            case "ctrl+j": {
                this.insert("\n");

                return true;
            }
            case "alt+f":
            case "alt+right":
            case "ctrl+right": {
                this.at += this.after(WORD_AFTER);

                return true;
            }
            case "backspace":
            case "ctrl+h": {
                this.remove(this.at - this.step(-1), this.at);

                return true;
            }
            case "ctrl+a":
            case "home": {
                this.at = this.lineStart();

                return true;
            }
            case "ctrl+b":
            case "left": {
                this.at -= this.step(-1);

                return true;
            }
            case "ctrl+d":
            case "delete": {
                this.remove(this.at, this.at + this.step(1));

                return true;
            }
            case "ctrl+e":
            case "end": {
                this.at = this.lineEnd();

                return true;
            }
            case "ctrl+f":
            case "right": {
                this.at += this.step(1);

                return true;
            }
            case "ctrl+k": {
                this.remove(this.at, this.at === this.lineEnd() ? this.at + this.step(1) : this.lineEnd());

                return true;
            }
            case "ctrl+n":
            case "down": {
                this.vertical(1, width);

                return true;
            }
            case "ctrl+p":
            case "up": {
                this.vertical(-1, width);

                return true;
            }
            case "ctrl+u": {
                this.remove(this.lineStart(), this.at);

                return true;
            }
            case "enter": {
                if (key.shift) {
                    this.insert("\n");
                }

                return key.shift === true;
            }
            default: {
                return false;
            }
        }
    }

    private lineStart(): number {
        return this.at === 0 ? 0 : this.value.lastIndexOf("\n", this.at - 1) + 1;
    }

    private lineEnd(): number {
        const end = this.value.indexOf("\n", this.at);

        return end === -1 ? this.value.length : end;
    }

    /** The length of the character before (-1) or after (1) the cursor. */
    private step(direction: -1 | 1): number {
        if (direction === -1) {
            const line = this.value.slice(this.lineStart(), this.at);

            return line === "" ? Math.min(1, this.at) : (clusters(line).at(-1)?.length ?? 0);
        }

        const line = this.value.slice(this.at, this.lineEnd());

        return line === "" ? Math.min(1, this.value.length - this.at) : (clusters(line)[0]?.length ?? 0);
    }

    /** The length of the word before the cursor, with what stands between them. */
    private wordBefore(): number {
        const characters = clusters(this.value.slice(Math.max(0, this.at - 1000), this.at).replaceAll("\n", " "));
        let count = characters.length;

        while (count > 0 && !WORD.test(characters[count - 1] ?? "")) {
            count -= 1;
        }

        while (count > 0 && WORD.test(characters[count - 1] ?? "")) {
            count -= 1;
        }

        return characters.slice(count).join("").length;
    }

    private after(pattern: RegExp): number {
        return pattern.exec(this.value.slice(this.at, this.at + 1000))?.[0].length ?? 0;
    }

    private remove(from: number, to: number): void {
        this.value = this.value.slice(0, from) + this.value.slice(to);
        this.at = from;
    }

    /** Up and down move in the text, and past its first or last row through the history. */
    private vertical(direction: -1 | 1, width: number): void {
        const { column, row, rows } = layoutComposer(this.value, this.at, width);
        const target = rows[row + direction];

        if (!target) {
            this.recall(direction);

            return;
        }

        let used = 0;
        let offset = target.start;
        const next = rows[row + direction + 1];
        const end = next?.start ?? this.value.length;
        const characters = clusters(this.value.slice(target.start, end).replace("\n", ""));

        for (const cluster of characters) {
            const size = cells(cluster).reduce((sum, cell) => sum + cell.width, 0);

            if (used + size > column) {
                break;
            }

            used += size;
            offset += cluster.length;
        }

        this.at = offset;
    }

    private recall(direction: -1 | 1): void {
        const place = this.place + direction;

        if (place < 0 || place > this.history.length) {
            return;
        }

        if (this.place === this.history.length) {
            this.draft = this.value;
        }

        this.place = place;
        this.set(place === this.history.length ? this.draft : (this.history[place] ?? ""));
    }
}
