/**
 * Takes secrets out of text a server sent (`acp/mcp-proxy.ts#withoutCredentials`). Each is looked for in any letter case, as it is and in the forms servers put text in
 * without meaning to hide it: escaped for JSON, a URL or HTML, up to three deep, and in base64, also as a part of a longer text.
 */
import { bytesOfBase64, MIN_SECRET_CHARS, withoutPadding } from "../../lib/header-secret";

const BLANK = "[redacted]";
/** JSON in JSON in JSON: an answer of a server that hands on another's. */
const MAX_DEPTH = 3;
const NOT_ASCII = /\P{ASCII}/u;
const CASED = /[A-Z\P{ASCII}]/gu;
const SPACES = /\s+/gu;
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

/** In small letters, with every character where it was: some get longer in small letters, and some depend on their neighbours. */
const folded = (text: string): string =>
    NOT_ASCII.test(text)
        ? text.replaceAll(CASED, (character) => {
              const small = character.toLowerCase();

              return small.length === character.length ? small : character;
          })
        : text.toLowerCase();

/** A text's bytes in UTF-8, one character each. */
const utf8 = (text: string): string => Array.from(new TextEncoder().encode(text), (byte) => String.fromCodePoint(byte)).join("");

/** What of the base64 of a longer text these bytes alone decide, when they begin `offset` bytes into a group of three. */
const insideBase64 = (bytes: string, offset: number): string =>
    btoa("\0".repeat(offset) + bytes).slice(Math.ceil((offset * 4) / 3), Math.floor(((offset + bytes.length) * 4) / 3));

const needlesOf = (secret: string): Needle[] => {
    const inUtf8 = utf8(secret);
    // A header is sent in Latin-1, and a server may read it so.
    const isLatin = [...secret].every((character) => (character.codePointAt(0) ?? 0) <= 0xff);
    const bytes = isLatin && inUtf8 !== secret ? [inUtf8, secret] : [inUtf8];
    const texts = [
        secret,
        inUtf8,
        withoutPadding(secret),
        // A space in the query of an address.
        secret.replaceAll(" ", "+"),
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

const withoutRanges = (text: string, ranges: Range[]): string => {
    const pieces: string[] = [];
    const inOrder = ranges.toSorted((left, right) => left[0] - right[0]);
    let read = 0;

    for (const [start, end] of inOrder) {
        // One that overlaps the one before it is blanked with it.
        if (start >= read) {
            pieces.push(text.slice(read, start), BLANK);
        }

        read = Math.max(read, end);
    }

    return pieces.length === 0 ? text : pieces.join("") + text.slice(read);
};

/** Blanks these secrets in a text, and tells a number that is one of them. Those under {@link MIN_SECRET_CHARS} are left. */
export const blankerOf = (secrets: Iterable<string>): { blank: (text: string) => string; isSecretNumber: (value: number) => boolean } => {
    const long = [...new Set(secrets)].filter((secret) => secret.length >= MIN_SECRET_CHARS);
    const needles = [
        ...new Map(long.flatMap((secret) => needlesOf(secret)).map(({ text, ...needle }) => [folded(text), { ...needle, text: folded(text) }])).values(),
    ];
    const numbers = new Set(
        long
            .filter((secret) => NUMBER.test(secret))
            .map(Number)
            .filter((value) => String(value).length >= MIN_SECRET_CHARS),
    );

    const find = (view: View, depth: number, ranges: Range[]): void => {
        const { at, text } = view;
        const searched = folded(text);

        for (const needle of needles) {
            for (let index = searched.indexOf(needle.text); index !== -1; index = searched.indexOf(needle.text, index + needle.text.length)) {
                let start = index;
                let end = index + needle.text.length;

                if (needle.isBase64 === true) {
                    start -= BASE64_CHARACTER.test(text[start - 1] ?? "") ? 1 : 0;
                    end += BASE64_CHARACTER.test(text[end] ?? "") ? 1 : 0;
                }

                ranges.push([at?.[start] ?? start, at?.[end] ?? end]);
            }
        }

        if (depth === 0) {
            return;
        }

        for (const escape of ESCAPES) {
            const next = decoded(view, escape);

            if (next !== undefined) {
                find(next, depth - 1, ranges);
            }
        }
    };
    const blankText = (text: string): string => {
        const ranges: Range[] = [];

        find({ text }, MAX_DEPTH, ranges);

        return withoutRanges(text, ranges);
    };
    /** A text that is base64 as a whole, as a file in an answer is: blanked inside, and base64 again. */
    const blankFile = (text: string): string => {
        const encoded = text.replaceAll(SPACES, "");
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
