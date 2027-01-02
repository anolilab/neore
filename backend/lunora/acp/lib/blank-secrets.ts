/**
 * Takes secrets out of text a server sent (`acp/mcp-proxy.ts#withoutCredentials`). Each is looked for in any letter case, as it is and in the forms servers put text in
 * without meaning to hide it: escaped for JSON, a URL or HTML, up to three deep, and in base64, also as a part of a longer text.
 */
import { bytesOfBase64, MIN_SECRET_CHARS, withoutPadding } from "../../lib/header-secret";

const BLANK = "[redacted]";
/** JSON in JSON in JSON: an answer of a server that hands on another's. */
const MAX_DEPTH = 3;
/**
 * Characters read in texts with their escapes taken out, for one answer: each costs time, and a server can nest escapes on purpose. Counted from the text alone, never
 * by where a secret is found or nearly found: a refusal, or a long wait, would tell an agent which of its guesses came close.
 */
const MAX_DECODED = 128 * 1024 * 1024;
/** A long text is read in pieces, so that what is kept beside it stays small. */
const PIECE = 128 * 1024;
/** Read again before a piece, so that it does not begin within an escape. */
const LEAD = 1024;
/** How much longer a character can get, escaped three times over. */
const GROWTH = 20;
const NOT_ASCII = /\P{ASCII}/u;
const CASED = /[A-Z\P{ASCII}]/gu;
const FINAL_SIGMA = /ς/gu;
const SPACES = /\s+/gu;
const BEGINS_AS_BASE64 = /^[\s\w+/-]{11}/u;
const BASE64_TEXT = /^[\w+/-]{11,}={0,2}$/u;
const BASE64_CHARACTER = /[\w+/-]/u;
const URL_ALPHABET = /[_-]/u;
const WHOLE_NUMBER = /^\d+$/u;
const ZEROS_BEFORE = /^0+/u;
const NUMBER = /^\d+(?:\.\d+)?$/u;

/** A text that may be decoded from another: `at` holds where in the sent text each of its characters began, and where the text ended. */
interface View {
    at?: Uint32Array;
    text: string;
}

/** `isBase64`: the characters beside it hold a few bits of it too. */
interface Needle {
    isBase64?: true;
    text: string;
}

/** An answer with more escapes than are read through. It must not be passed on. */
export class TooManyEscapesError extends Error {
    override name = "TooManyEscapesError";
}

type Range = [start: number, end: number];

const JSON_LETTERS: Partial<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const HTML_NAMES: Partial<Record<string, string>> = { amp: "&", apos: "'", gt: ">", lt: "<", quot: '"' };

const characterOf = (code: number): string | undefined => (code <= 0x10_ff_ff ? String.fromCodePoint(code) : undefined);

const ESCAPES: { decode: (match: RegExpExecArray) => string | undefined; form: RegExp }[] = [
    {
        decode: ([, hex, letter = ""]) => (hex === undefined ? (JSON_LETTERS[letter] ?? letter) : characterOf(Number.parseInt(hex, 16))),
        form: /\\(?:u([\da-f]{4})|([^u]))/giu,
    },
    { decode: ([, hex = ""]) => characterOf(Number.parseInt(hex, 16)), form: /%([\da-f]{2})/giu },
    {
        decode: ([, hex, digits, name = ""]) => {
            if (hex === undefined && digits === undefined) {
                return HTML_NAMES[name.toLowerCase()];
            }

            return characterOf(hex === undefined ? Number(digits) : Number.parseInt(hex, 16));
        },
        form: /&(?:#x([\da-f]{1,6})|#(\d{1,7})|([a-z]{2,4}));/giu,
    },
];

/** One kind of escape taken out of a text once; undefined where it has none. */
const decoded = ({ at, text }: View, { decode, form }: (typeof ESCAPES)[number]): View | undefined => {
    const pieces: string[] = [];
    let places: Uint32Array | undefined;
    let length = 0;
    let read = 0;
    const take = (piece: string, from: number, isEscape: boolean): void => {
        places ??= new Uint32Array(text.length + 1);

        for (let index = 0; index < piece.length; index += 1) {
            const source = isEscape ? from : from + index;

            places[length] = at?.[source] ?? source;
            length += 1;
        }

        pieces.push(piece);
    };

    for (const match of text.matchAll(form)) {
        const character = decode(match);

        if (character !== undefined) {
            take(text.slice(read, match.index), read, false);
            take(character, match.index, true);
            read = match.index + match[0].length;
        }
    }

    if (read === 0) {
        return undefined;
    }

    take(text.slice(read), read, false);
    places![length] = at?.[text.length] ?? text.length;

    return { at: places!, text: pieces.join("") };
};

/** In small letters, with every character where it was: some get longer in small letters, and a sigma depends on its neighbours. */
const folded = (text: string): string => {
    const small = text.toLowerCase();

    if (!NOT_ASCII.test(text)) {
        return small;
    }

    const inPlace =
        small.length === text.length
            ? small
            : text.replaceAll(CASED, (character) => {
                  const one = character.toLowerCase();

                  return one.length === character.length ? one : character;
              });

    return inPlace.replaceAll(FINAL_SIGMA, "σ");
};

/** A text's bytes in UTF-8, one character each. */
const utf8 = (text: string): string => Array.from(new TextEncoder().encode(text), (byte) => String.fromCodePoint(byte)).join("");

/** What of the base64 of a longer text these bytes alone decide, when they begin `offset` bytes into a group of three. */
const insideBase64 = (bytes: string, offset: number): string =>
    btoa("\0".repeat(offset) + bytes).slice(Math.ceil((offset * 4) / 3), Math.floor(((offset + bytes.length) * 4) / 3));

/** Percent-encoded; empty for a text that is cut within a character, which cannot be. */
const inAddress = (text: string): string => {
    try {
        return encodeURIComponent(text);
    } catch {
        return "";
    }
};

const needlesOf = (secret: string): Needle[] => {
    const inUtf8 = utf8(secret);
    // A header is sent in Latin-1, and a server may read it so.
    const isLatin = [...secret].every((character) => (character.codePointAt(0) ?? 0) <= 0xff);
    const inJson = JSON.stringify(secret).slice(1, -1);
    // In a file it can stand in JSON.
    const bytes = [...new Set([inUtf8, ...(isLatin ? [secret] : []), utf8(inJson)])];
    const texts = [
        secret,
        inUtf8,
        withoutPadding(secret),
        // A space in the query of an address.
        secret.replaceAll(" ", "+"),
        inUtf8.replaceAll(" ", "+"),
        // As they are too: what stands before an escaped one can read as an escape together with how it begins.
        inJson,
        inAddress(secret),
        ...(WHOLE_NUMBER.test(secret) ? [secret.replace(ZEROS_BEFORE, "")] : []),
    ].map((text) => {
        return { text };
    });
    const inBase64 = bytes
        .flatMap((text) => [withoutPadding(btoa(text)), ...[0, 1, 2].map((offset) => insideBase64(text, offset))])
        .flatMap((text) => [text, text.replaceAll("+", "-").replaceAll("/", "_")])
        .map((text) => {
            return { isBase64: true as const, text };
        });

    return [...texts, ...inBase64].filter(({ text }) => text.length >= MIN_SECRET_CHARS);
};

/** Ranges in order, those that touch or overlap as one. */
const merged = (ranges: Range[]): Range[] => {
    const inOrder = ranges.toSorted((left, right) => left[0] - right[0]);
    const all: Range[] = [];

    for (const [start, end] of inOrder) {
        const last = all.at(-1);

        if (last === undefined || start > last[1]) {
            all.push([start, end]);
        } else {
            last[1] = Math.max(last[1], end);
        }
    }

    return all;
};

const withoutRanges = (text: string, ranges: Range[]): string => {
    const pieces: string[] = [];
    let read = 0;

    for (const [start, end] of merged(ranges)) {
        pieces.push(text.slice(read, start), BLANK);
        read = end;
    }

    return pieces.length === 0 ? text : pieces.join("") + text.slice(read);
};

/**
 * Blanks these secrets in the texts of one answer, and tells a number that is one of them. Those under {@link MIN_SECRET_CHARS} are left. Throws
 * {@link TooManyEscapesError} for an answer that takes too much to read.
 */
export const blankerOf = (secrets: Iterable<string>): { blank: (text: string) => string; isSecretNumber: (value: number) => boolean } => {
    const long = [...new Set(secrets)].filter((secret) => secret.length >= MIN_SECRET_CHARS);
    const needles: Needle[] = [
        ...new Map(
            long
                .flatMap((secret) => needlesOf(secret))
                .map(({ text, ...needle }) => {
                    const small = folded(text);

                    return [small, { ...needle, text: small }];
                }),
        ).values(),
    ];
    const reach = GROWTH * (needles.toSorted((left, right) => right.text.length - left.text.length)[0]?.text.length ?? 0);
    const step = Math.max(PIECE, reach);
    let left = MAX_DECODED;
    const numbers = new Set(
        long
            .filter((secret) => NUMBER.test(secret))
            .map(Number)
            .filter((value) => String(value).length >= MIN_SECRET_CHARS),
    );

    const search = ({ at, text }: View, offset: number, ranges: Range[]): void => {
        const searched = folded(text);

        for (const needle of needles) {
            for (let index = searched.indexOf(needle.text); index !== -1; index = searched.indexOf(needle.text, index + needle.text.length)) {
                let start = index;
                let end = index + needle.text.length;

                if (needle.isBase64 === true) {
                    start -= BASE64_CHARACTER.test(text[start - 1] ?? "") ? 1 : 0;
                    end += BASE64_CHARACTER.test(text[end] ?? "") ? 1 : 0;
                }

                ranges.push([offset + (at?.[start] ?? start), offset + (at?.[end] ?? end)]);
            }
        }
    };
    /** `seen`: the texts this piece gave already, since taking out two kinds of escape in either order mostly gives the same. */
    const searchDecoded = (view: View, offset: number, ranges: Range[], depth: number, seen: Set<string>): void => {
        for (const escape of ESCAPES) {
            const next = decoded(view, escape);

            if (next === undefined) {
                continue;
            }

            left -= next.text.length;

            if (left < 0) {
                throw new TooManyEscapesError("Too many escapes to read through");
            }

            if (!seen.has(next.text)) {
                seen.add(next.text);
                search(next, offset, ranges);

                if (depth > 1) {
                    searchDecoded(next, offset, ranges, depth - 1, seen);
                }
            }
        }
    };
    const blankText = (text: string): string => {
        const ranges: Range[] = [];

        for (let start = 0; start < text.length; start += step) {
            const offset = Math.max(0, start - LEAD);
            const piece = text.slice(offset, start + step + reach);

            search({ text: piece }, offset, ranges);
            searchDecoded({ text: piece }, offset, ranges, MAX_DEPTH, new Set());
        }

        return withoutRanges(text, ranges);
    };
    /** A text that is base64 as a whole, as a file in an answer is: blanked inside, and base64 again. */
    const blankFile = (text: string): string => {
        const encoded = BEGINS_AS_BASE64.test(text) ? text.replaceAll(SPACES, "") : "";
        const bytes = BASE64_TEXT.test(encoded) ? bytesOfBase64(encoded) : undefined;
        const cleaned = bytes === undefined ? undefined : blankText(bytes);

        if (cleaned === undefined || cleaned === bytes) {
            return text;
        }

        const again = btoa(cleaned);
        const isPadded = encoded.endsWith("=") || encoded.length % 4 === 0;
        const padded = isPadded ? again : withoutPadding(again);

        return URL_ALPHABET.test(encoded) ? padded.replaceAll("+", "-").replaceAll("/", "_") : padded;
    };

    return {
        blank: (text) => (needles.length === 0 || text.length < MIN_SECRET_CHARS ? text : blankText(blankFile(text))),
        isSecretNumber: (value) => numbers.has(Math.abs(value)),
    };
};
