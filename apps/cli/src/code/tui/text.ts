/**
 * Text as a terminal shows it: what may be printed, how many cells it takes and where it wraps. Pure.
 *
 * Two ways to clean text that is not ours. `clean` is for reading: escape sequences and invisible characters are taken out.
 * `reveal` is for deciding (the permission view): nothing is taken out, and whatever a person could not see is written as
 * `<U+202E>`. Neither ever returns a control character, except the line breaks (and tabs) they document.
 */
// eslint-disable-next-line import/no-extraneous-dependencies -- bundled into `dist` like `@neore/ai`: the CLI installs nothing
import { eastAsianWidth } from "get-east-asian-width";

/** A tab is this many cells, wherever it stands. */
const TAB = " ".repeat(4);

/** A drawn character longer (in UTF-16 units) or wider (in cells) than this is taken apart: it would paint over its neighbours or fit no row. */
const MAX_CLUSTER = 24;
const MAX_CLUSTER_WIDTH = 4;

/** The joiner and the emoji selector are kept while reading: without them an emoji falls apart. */
const KEPT = new Set(["\n", "\t", "\u{200D}", "\u{FE0F}"]);
const PLAIN_ASCII = /^[\u{20}-\u{7E}]*$/u;
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u{2028}\u{2029}]/gu;

/**
 * What the permission view always spells out: every control, format, private and unassigned character, every space but the
 * ordinary one, and what fonts draw as nothing (an empty braille cell, a note without a head, a missing object).
 */
const HIDDEN =
    /[\u{16FE4}\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u{A0}\u{1680}\u{2000}-\u{200A}\u{202F}\u{205F}\u{2800}\u{3000}\u{FFFC}\u{1D159}\u{1D15A}]/u;

/**
 * One character alone, letters with at most three marks each (which join in some scripts), or a Thai or Lao letter and the
 * vowel that is written behind it and belongs to it. Anything else that is drawn as one is spelled out.
 */
const PLAIN_CLUSTER = /^(?:\P{M}|(?:\p{L}\p{M}{1,3})+\p{L}?|\p{L}\p{M}{0,3}[\u{E33}\u{EB3}])$/u;
/** A Korean syllable of today written in its parts, as some file systems do: every terminal draws it as one, or its parts beside each other. */
const SYLLABLE = /^[\u{1100}-\u{1112}][\u{1161}-\u{1175}][\u{11A8}-\u{11C2}]?$/u;
/** The blocks Unicode keeps for writing from right to left, those with no letters yet too. */
const RIGHT_TO_LEFT = /[\u{590}-\u{8FF}\u{FB1D}-\u{FDFF}\u{FE70}-\u{FEFE}\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
const MARK_FIRST = /^\p{M}/u;
const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}\p{Default_Ignorable_Code_Point}]$/u;
/** Korean vowels and finals: drawn inside the syllable they follow, and on their own when they follow none. */
const JAMO_REST = /[\u{1160}-\u{11FF}\u{D7B0}-\u{D7FF}]/u;
const SYLLABLE_START = /^[\u{1100}-\u{115F}\u{A960}-\u{A97F}\u{AC00}-\u{D7A3}]/u;
const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\u{FE0F}|\p{Emoji}\u{FE0F}\u{20E3}/u;
const EMOJI_PART = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}]/u;
const REGIONAL_PAIR = /^\p{Regional_Indicator}{2}$/u;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const isAscii = (text: string): boolean => PLAIN_ASCII.test(text);

/** What starts a string for the terminal (a title, a clipboard, a device command), after an Escape and as one character. */
const STRING_STARTS = new Set(["\u{90}", "\u{98}", "\u{9D}", "\u{9E}", "\u{9F}", "]", "^", "_", "P", "X"]);
/** The longest string that is taken out with its text. Past it the start is a stray, and hiding the text would hide too much. */
const MAX_STRING = 4096;

/** The end of the escape sequence whose introducer (`[`, `]`, ...) is at `at`; `stringEnd` finds where a string stops. */
const sequenceEnd = (text: string, at: number, stringEnd: (from: number) => number): number => {
    const introducer = text[at] ?? "";
    let end = at + 1;

    if (STRING_STARTS.has(introducer)) {
        const stop = stringEnd(end);

        if (stop === -1 || stop - end > MAX_STRING) {
            return end;
        }

        return stop + (text[stop] === "\u{1B}" ? 2 : 1);
    }

    if (introducer === "[" || introducer === "\u{9B}") {
        while (end < text.length && end - at < 256 && (text[end] ?? "") >= " " && (text[end] ?? "") <= "?") {
            end += 1;
        }

        return (text[end] ?? "") >= "@" && (text[end] ?? "") <= "~" ? end + 1 : end;
    }

    // `ESC ( B` and its like have one character more.
    if (introducer >= " " && introducer <= "/") {
        return at + 2;
    }

    return introducer >= "0" && introducer <= "~" ? at + 1 : at;
};

// eslint-disable-next-line no-control-regex, sonarjs/no-control-regex -- control characters are what this looks for
const ESCAPES = /[\u{1B}\u{90}\u{98}\u{9B}\u{9D}-\u{9F}]/gu;
// eslint-disable-next-line no-control-regex, sonarjs/no-control-regex -- control characters are what this looks for
const STRING_ENDS = /[\u{7}\u{9C}]|\u{1B}\\/gu;

/** `text` without escape sequences. In one pass: text full of unfinished ones must not take long (Node's own function is quadratic there). */
const withoutEscapes = (text: string): string => {
    let known = -2;
    // The next end of a string from `from` on; found once for all the starts before it.
    const stringEnd = (from: number): number => {
        if (known !== -1 && known < from) {
            STRING_ENDS.lastIndex = from;
            known = STRING_ENDS.exec(text)?.index ?? -1;
        }

        return known;
    };
    let out = "";
    let from = 0;

    for (const found of text.matchAll(ESCAPES)) {
        if (found.index < from) {
            continue;
        }

        out += text.slice(from, found.index);
        from = sequenceEnd(text, found[0] === "\u{1B}" ? found.index + 1 : found.index, stringEnd);
    }

    return out + text.slice(from);
};

/** `text` without the line breaks at its ends. By hand: a pattern would look at a long run of them again and again. */
export const trimLines = (text: string): string => {
    let from = 0;
    let to = text.length;

    while (from < to && text[from] === "\n") {
        from += 1;
    }

    while (to > from && text[to - 1] === "\n") {
        to -= 1;
    }

    return text.slice(from, to);
};

/** Text for reading: whole escape sequences and every invisible character gone, `\n` and `\t` kept, a lone `\r` a line break. */
export const clean = (text: string): string =>
    withoutEscapes(text)
        .replaceAll(/\r\n?|[\u{2028}\u{2029}]/gu, "\n")
        .replaceAll(INVISIBLE, (character) => {
            if (KEPT.has(character)) {
                return character;
            }

            return character.length === 1 && character >= "\u{D800}" && character <= "\u{DFFF}" ? "\u{FFFD}" : "";
        });

/** `clean` on one line, cut to `limit` characters (never through the middle of one). */
export const label = (text: string, limit = 200): string => {
    const flat = clean(text.slice(0, limit * 8))
        .replaceAll(/\s+/gu, " ")
        .trim();
    const characters = [...flat];

    // Also when all that was looked at is invisible: what comes after it is not hidden without a word.
    return characters.length > limit || text.length > limit * 8 ? `${characters.slice(0, limit).join("")}...` : flat;
};

const ASCII_CHARACTERS = /[\u{20}-\u{7E}]/gu;

/** The characters of `text` as a person counts them. */
export const clusters = (text: string): string[] =>
    isAscii(text) ? (text.match(ASCII_CHARACTERS) ?? []) : Array.from(segmenter.segment(text), (part) => part.segment);

/** The cells one character takes. */
const clusterWidth = (cluster: string): number => {
    if (cluster.length === 1 && cluster >= " " && cluster <= "~") {
        return 1;
    }

    if (EMOJI.test(cluster) || REGIONAL_PAIR.test(cluster)) {
        return 2;
    }

    const isSyllable = SYLLABLE_START.test(cluster);
    let width = 0;

    for (const character of cluster) {
        const isInside = ZERO_WIDTH.test(character) || (isSyllable && JAMO_REST.test(character));

        width += isInside ? 0 : eastAsianWidth(character.codePointAt(0) ?? 0);
    }

    return width;
};

export interface Cell {
    text: string;
    width: number;
}

const PARTS = /\P{M}?\p{M}{0,3}/gu;

/** One part of a line as a cell. A mark with nothing under it stands on a dotted circle, so it cannot settle on the character before it (which may be ours). */
const cellOf = (text: string): Cell => {
    if (MARK_FIRST.test(text)) {
        return { text: `\u{25CC}${text}`, width: Math.max(1, clusterWidth(text)) };
    }

    return { text, width: clusterWidth(text) };
};

/**
 * The characters of one line with their widths. A tab becomes spaces. A character too long or too wide to be one is several
 * cells, so nothing is lost where it would fit no row. Drawing the cells of a line and reading them again gives the same width
 * or less: a row that was measured once never grows.
 */
export const cells = (line: string): Cell[] => {
    if (isAscii(line)) {
        return clusters(line).map((text) => {
            return { text, width: 1 };
        });
    }

    return clusters(line.split("\t").join(TAB)).flatMap((cluster) => {
        const cell = cellOf(cluster);

        return cluster.length <= MAX_CLUSTER && cell.width <= MAX_CLUSTER_WIDTH
            ? [cell]
            : (cluster.match(PARTS) ?? []).filter((part) => part !== "").map((part) => cellOf(part));
    });
};

export interface Revealed {
    /** How many characters had to be spelled out. */
    hidden: number;
    /** The text holds letters a terminal may show from right to left, so in another order than they stand. */
    isRightToLeft: boolean;
    text: string;
}

const spell = (character: string): string => `<U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`;

/** Whether a terminal may draw whatever comes next as a part of `cluster` (some letters go before another one and merge with it). */
const isJoiner = (cluster: string): boolean => clusters(`${cluster};`).length === 1;

const isPlain = (cluster: string): boolean => {
    if (cluster.length === 1 && isAscii(cluster)) {
        return true;
    }

    // Outside a syllable some terminals draw a Korean vowel or final as nothing.
    if (JAMO_REST.test(cluster)) {
        return SYLLABLE.test(cluster);
    }

    return PLAIN_CLUSTER.test(cluster) && !HIDDEN.test(cluster) && clusterWidth(cluster) > 0 && !isJoiner(cluster);
};

/**
 * Text for deciding: every character a person could not see, or that would be drawn as a part of another, is spelled out. Only
 * `\n` stays as it is. Nothing is lost: putting the characters back where they are spelled gives the text again, which is why
 * a `<U+` that was there before is spelled too.
 */
export const reveal = (text: string): Revealed => {
    let hidden = 0;
    const spellOut = (character: string): string => {
        if (character === "\n" || (character.length === 1 && isAscii(character))) {
            return character;
        }

        hidden += 1;

        return spell(character);
    };
    const shown = text.split("<U+").map((part) =>
        isAscii(part)
            ? part
            : clusters(part)
                  .map((cluster) => (isPlain(cluster) ? cluster : [...cluster].map((character) => spellOut(character)).join("")))
                  .join(""),
    );

    hidden += shown.length - 1;

    return { hidden, isRightToLeft: RIGHT_TO_LEFT.test(text), text: shown.join(`${spell("<")}U+`) };
};

/** A spelled character stays on one row, a Korean syllable in parts too, and marks stay on their letter. */
const DECISION_CELLS = /<U\+[\dA-F]{4,6}>|[\u{1100}-\u{1112}][\u{1161}-\u{1175}][\u{11A8}-\u{11C2}]?|\p{L}\p{M}{0,3}[\u{E33}\u{EB3}]|\p{L}\p{M}{1,3}|[\s\S]/gu;

/**
 * The cells of revealed text, with the most room any terminal gives each: ambiguous characters as wide, marks as if they stood
 * alone. Terminals do not agree on these, and a row laid out with less could end outside the screen, where nobody reads it.
 * Every character is in exactly one cell.
 */
export const widestCells = (line: string): Cell[] =>
    (line.match(DECISION_CELLS) ?? []).map((text) => {
        if (isAscii(text)) {
            return { text, width: text.length };
        }

        const width = [...text].reduce(
            (sum, character) =>
                sum + (EMOJI_PART.test(character) || JAMO_REST.test(character) ? 2 : eastAsianWidth(character.codePointAt(0) ?? 0, { ambiguousAsWide: true })),
            0,
        );

        return { text, width };
    });

export const widthOf = (text: string): number => (isAscii(text) ? text.length : cells(text).reduce((sum, cell) => sum + cell.width, 0));

/** The cells at the start of `row` that fit in `width`. */
const cellsWithin = (row: ReadonlyArray<Cell>, width: number): Cell[] => {
    let used = 0;
    const end = row.findIndex((cell) => {
        used += cell.width;

        return used > width;
    });

    return row.slice(0, end === -1 ? row.length : end);
};

const joined = (row: ReadonlyArray<Cell>): string => row.map((cell) => cell.text).join("");

const cutMark = (width: number): string => (width >= 8 ? "..." : "");

/** `text` cut to `width` cells, with `...` where it was cut and there is room for it. */
export const fit = (text: string, width: number): string => {
    if (widthOf(text) <= width) {
        return isAscii(text) ? text : joined(cells(text));
    }

    const mark = cutMark(width);

    return joined(cellsWithin(cells(text), width - mark.length)) + mark;
};

/** `text` cut to `width` cells at its beginning: the end of a path is what tells it from others. */
export const fitEnd = (text: string, width: number): string => {
    if (widthOf(text) <= width) {
        return fit(text, width);
    }

    const mark = cutMark(width);
    const kept = cellsWithin(cells(text).toReversed(), width - mark.length);

    return mark + joined(kept.toReversed());
};
