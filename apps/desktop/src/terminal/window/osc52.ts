/**
 * OSC 52 ("set clipboard"): a program in the terminal (tmux, vim, anything over SSH) asks the terminal to put text on the system
 * clipboard. The data after `52;` is `<selection>;<base64 text>`.
 *
 * Write only. The query form (`?`) would hand the clipboard back to whatever is printing to the terminal, so it is dropped: a
 * program must never read what the user copied elsewhere.
 */

/** What to do with one OSC 52 sequence. */
export type Osc52Action = { kind: "copy"; text: string } | { kind: "ignore" } | { kind: "too-large" };

const IGNORE: Osc52Action = { kind: "ignore" };
const BASE64 = /^[\d+/A-Za-z]*={0,2}$/u;
/** A UTF-16 unit takes at most 3 bytes in UTF-8 (a surrogate pair takes 4 for two units), so a longer payload is over any cap in characters. */
const MAX_BYTES_PER_UNIT = 3;
const BASE64_CHARS_PER_3_BYTES = 4;
/** `c` clipboard, `p` primary and `s` select all land on the one system clipboard; the cut buffers (`0`-`7`) and `q` are not offered. */
const CLIPBOARD_SELECTIONS = /^[cps]*$/u;

const decodeUtf8 = (base64: string): string | undefined => {
    try {
        const binary = atob(base64);
        const bytes = Uint8Array.from(binary, (character) => character.codePointAt(0) ?? 0);

        // ignoreBOM keeps a leading U+FEFF as text the program sent, instead of dropping it.
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        // Not base64 after all, or not UTF-8: nothing is copied and the program is not told.
        return undefined;
    }
};

/** Judges the data of an OSC 52 sequence (everything after `52;`). `maxChars` is the most the clipboard write takes. */
export const parseOsc52 = (data: string, maxChars: number): Osc52Action => {
    const separator = data.indexOf(";");

    if (separator === -1 || !CLIPBOARD_SELECTIONS.test(data.slice(0, separator))) {
        return IGNORE;
    }

    // Empty is a selection the program left to the terminal; `c` and the like are named ones. Both mean the clipboard.
    const payload = data.slice(separator + 1);

    // An empty payload clears nothing, and `?` is the read-back query.
    if (payload === "" || !BASE64.test(payload)) {
        return IGNORE;
    }

    if (payload.length > Math.ceil((maxChars * MAX_BYTES_PER_UNIT * BASE64_CHARS_PER_3_BYTES) / 3) + 4) {
        return { kind: "too-large" };
    }

    // Unpadded base64 is common; a single stray character at the end is not, and neither is partial padding such as `YQ=`.
    const malformed = payload.length % 4 === 1 || (payload.includes("=") && payload.length % 4 !== 0);
    const text = malformed ? undefined : decodeUtf8(payload.padEnd(Math.ceil(payload.length / 4) * 4, "="));

    if (text === undefined || text === "") {
        return IGNORE;
    }

    return text.length > maxChars ? { kind: "too-large" } : { kind: "copy", text };
};
