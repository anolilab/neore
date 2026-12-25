/**
 * What a terminal sends, as events: keys, typed text, pastes and the terminal's own answers. Pure and incremental: a sequence
 * may arrive in pieces. A sequence it does not know is dropped whole, never typed into the message.
 */

export interface Key {
    alt?: boolean;
    ctrl?: boolean;
    name: string;
    shift?: boolean;
    type: "key";
}

export type InputEvent =
    | Key
    /** The answer to "what is your background colour": 0 (black) to 1 (white). */
    | { lightness: number; type: "background" }
    /** The answer to "where is your cursor": everything written before the question has been drawn by now. */
    | { column: number; row: number; type: "position" }
    | { text: string; type: "paste" }
    | { text: string; type: "text" };

const ESC = "\u{1B}";
const PASTE_START = "\u{1B}[200~";
const PASTE_END = "\u{1B}[201~";

/** A sequence longer than this is not one a terminal sends. */
const MAX_SEQUENCE = 256;

/** The most one paste keeps, in UTF-16 units. */
export const MAX_PASTE = 1024 * 1024;

const FINAL_NAMES: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", F: "end", H: "home", Z: "tab" };
const TILDE_NAMES: Record<string, string> = { "1": "home", "3": "delete", "4": "end", "5": "pageup", "6": "pagedown", "7": "home", "8": "end" };
const CODE_NAMES: Record<string, string> = { "9": "tab", "13": "enter", "27": "escape", "127": "backspace" };

/** A whole control sequence: parameters, intermediates, one final byte. */
// eslint-disable-next-line no-control-regex, regexp/no-obscure-range -- the escape character and the ranges of ECMA-48 are what this reads
const CSI = /^\u{1B}\[([0-?]*)[ -/]*([@-~])/u;
// eslint-disable-next-line no-control-regex, sonarjs/no-control-regex -- the escape character and the ranges of ECMA-48 are what this reads
const STRING_SEQUENCE = /^\u{1B}[\]P^_X]([^\u{7}\u{1B}]*)(?:\u{7}|\u{1B}\\)/u;
// eslint-disable-next-line no-control-regex, sonarjs/no-control-regex -- the escape character and the ranges of ECMA-48 are what this reads
const STRING_START = /^\u{1B}[\]P^_X]/u;
const BACKGROUND = /^11;rgba?:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})/iu;
const PRINTABLE_RUN = /^\P{Cc}+/u;

const modifiers = (field: string | undefined): Partial<Key> => {
    const bits = Math.max(0, (Number(field) || 1) - 1);

    return { ...((bits & 1) !== 0 && { shift: true }), ...((bits & 2) !== 0 && { alt: true }), ...((bits & 4) !== 0 && { ctrl: true }) };
};

const keyFromCode = (code: string, modifier: string | undefined): Key | undefined => {
    const named = CODE_NAMES[code];
    const held = modifiers(modifier);

    if (named !== undefined) {
        return { name: named, type: "key", ...held };
    }

    const value = Number(code);

    // A letter reported by number: only with Ctrl or Alt, since a terminal types the plain ones.
    return value >= 0x61 && value <= 0x7a && (held.ctrl || held.alt) ? { name: String.fromCodePoint(value), type: "key", ...held } : undefined;
};

const csiEvent = (parameters: string, final: string): InputEvent | undefined => {
    const fields = parameters.split(";");

    // Row 1 is not taken: there `ESC[1;2R` is also how some terminals send Shift+F3, and this program never asks from row 1.
    if (final === "R" && fields.length === 2 && Number(fields[0]) > 1) {
        return { column: Number(fields[1]), row: Number(fields[0]), type: "position" };
    }

    if (final === "~") {
        // `27;<modifier>;<code>~`: a key reported by number.
        if (fields[0] === "27" && fields[2] !== undefined) {
            return keyFromCode(fields[2], fields[1]);
        }

        const name = TILDE_NAMES[fields[0] ?? ""];

        return name === undefined ? undefined : { name, type: "key", ...modifiers(fields[1]) };
    }

    if (final === "u") {
        return keyFromCode(fields[0]?.split(":", 1)[0] ?? "", fields[1]?.split(":", 1)[0]);
    }

    const name = FINAL_NAMES[final];

    return name === undefined ? undefined : { name, type: "key", ...modifiers(fields[1]), ...(final === "Z" && { shift: true }) };
};

const channel = (digits: string | undefined): number => (digits ? Number.parseInt(digits, 16) / (16 ** digits.length - 1) : 0);

const controlKey = (character: string): Key | undefined => {
    switch (character) {
        case "\t": {
            return { name: "tab", type: "key" };
        }
        case "\n": {
            return { ctrl: true, name: "j", type: "key" };
        }
        case "\r": {
            return { name: "enter", type: "key" };
        }
        case "\u{8}":
        case "\u{7F}": {
            return { name: "backspace", type: "key" };
        }
        default: {
            const code = character.codePointAt(0) ?? 0;

            return code >= 1 && code <= 26 ? { ctrl: true, name: String.fromCodePoint(code + 0x60), type: "key" } : undefined;
        }
    }
};

/** Escape and one character is that character with Alt held. Returns how much of `text` that is. */
const takeAlt = (text: string, events: InputEvent[]): number => {
    const character = String.fromCodePoint(text.codePointAt(1) ?? 0);
    const key = controlKey(character);

    if (key) {
        events.push({ ...key, alt: true });
    } else if (character > " ") {
        events.push({ alt: true, name: character.toLowerCase(), type: "key" });
    }

    return 1 + character.length;
};

/** Reads the sequence at the front of `text` and returns its length; 0 waits for more. */
const takeSequence = (text: string, events: InputEvent[]): number => {
    const csi = CSI.exec(text);

    if (csi) {
        const event = csiEvent(csi[1] ?? "", csi[2] ?? "");

        if (event) {
            events.push(event);
        }

        return csi[0].length;
    }

    const string = STRING_SEQUENCE.exec(text);

    if (string) {
        const color = BACKGROUND.exec(string[1] ?? "");

        if (color) {
            events.push({ lightness: 0.2126 * channel(color[1]) + 0.7152 * channel(color[2]) + 0.0722 * channel(color[3]), type: "background" });
        }

        return string[0].length;
    }

    if (text.length === 1 || text.startsWith(`${ESC}[`) || STRING_START.test(text)) {
        // Unfinished, or not a sequence at all: past the limit the escape is dropped and the rest read as it is.
        return text.length > MAX_SEQUENCE ? 1 : 0;
    }

    if (text.startsWith(`${ESC}O`)) {
        if (text.length < 3) {
            return 0;
        }

        const name = FINAL_NAMES[text[2] ?? ""];

        if (name !== undefined) {
            events.push({ name, type: "key" });
        }

        return 3;
    }

    if (text[1] === ESC) {
        events.push({ name: "escape", type: "key" });

        return 1;
    }

    return takeAlt(text, events);
};

export class KeyDecoder {
    private paste: string | undefined;

    private pending = "";

    /** Something is held back that only more input, or `flush`, settles: a lone Escape, half a sequence, an unfinished paste. */
    public get isWaiting(): boolean {
        return this.pending !== "" || this.paste !== undefined;
    }

    public get isPasting(): boolean {
        return this.paste !== undefined;
    }

    public read(chunk: string): InputEvent[] {
        const events: InputEvent[] = [];

        this.pending += chunk;

        while (this.pending !== "") {
            const taken = this.paste === undefined ? this.take(events) : this.takePaste(events);

            if (taken === 0) {
                break;
            }

            this.pending = this.pending.slice(taken);
        }

        return events;
    }

    /**
     * Nothing came for a moment: a lone Escape is the Escape key, half a sequence is dropped, and what has arrived of a paste is
     * handed out. The paste goes on: only its end mark or `endPaste` ends it, so what comes late is never read as keys.
     */
    public flush(): InputEvent[] {
        if (this.paste !== undefined) {
            const text = this.paste;

            this.paste = "";

            return text === "" ? [] : [{ text, type: "paste" }];
        }

        const { pending } = this;

        this.pending = "";

        return pending === ESC ? [{ name: "escape", type: "key" }] : [];
    }

    /** The end mark is not coming any more: what follows is typed again. */
    public endPaste(): InputEvent[] {
        const text = (this.paste ?? "") + this.pending;

        this.paste = undefined;
        this.pending = "";

        return text === "" ? [] : [{ text, type: "paste" }];
    }

    private takePaste(events: InputEvent[]): number {
        const end = this.pending.indexOf(PASTE_END);

        if (end === -1) {
            // The end mark itself may be cut in two: what could be its beginning waits.
            let safe = this.pending.length;

            for (let held = 1; held < PASTE_END.length; held += 1) {
                if (this.pending.endsWith(PASTE_END.slice(0, held))) {
                    safe = this.pending.length - held;
                }
            }

            this.paste = `${this.paste ?? ""}${this.pending.slice(0, safe)}`.slice(0, MAX_PASTE + 1);
            this.pending = this.pending.slice(safe);

            return 0;
        }

        const text = `${this.paste ?? ""}${this.pending.slice(0, end)}`.slice(0, MAX_PASTE + 1);

        if (text !== "") {
            events.push({ text, type: "paste" });
        }

        this.paste = undefined;

        return end + PASTE_END.length;
    }

    /** Reads one event from the front of `pending` and returns how much it took; 0 waits for more. */
    private take(events: InputEvent[]): number {
        const text = this.pending;

        if (!text.startsWith(ESC)) {
            const run = PRINTABLE_RUN.exec(text)?.[0];

            if (run !== undefined) {
                events.push({ text: run, type: "text" });

                return run.length;
            }

            const key = controlKey(text.slice(0, 1));

            if (key) {
                events.push(key);
            }

            return 1;
        }

        if (text.startsWith(PASTE_START)) {
            this.paste = "";

            return PASTE_START.length;
        }

        return takeSequence(text, events);
    }
}
