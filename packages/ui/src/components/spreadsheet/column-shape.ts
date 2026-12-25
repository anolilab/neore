/** What a table column holds, read from all its cells: whether it is numbers, how they are written, and how wide it wants to be. */

const MIN_WIDTH_CH = 6;
const MAX_WIDTH_CH = 40;
/** Past this many digits a number is an id, and two of them can no longer be told apart by value. */
const MAX_DIGITS = 15;
/** A `+` before more digits than this, or before groups parted by spaces, is a phone number. */
const MAX_SIGNED_DIGITS = 6;

/** A currency sign on either side, or a percent sign after. */
const UNITS = /^[$€£¥]\s?|\s?[%$€£¥]$/gu;
const NOT_A_DIGIT = /\D/gu;
const SPACE = /\s/u;
/** Characters a proportional font draws wider than a digit: a full-width one takes two. */
const FULL_WIDTH = /[\u{1100}-\u{115F}\u{2E80}-\u{A4CF}\u{AC00}-\u{D7A3}\u{F900}-\u{FAFF}\u{FE30}-\u{FE6F}\u{FF00}-\u{FF60}\u{FFE0}-\u{FFE6}]/gu;
const CAPITAL = /\p{Lu}/gu;

/** The sign that starts the decimals. The other one, and a space or an apostrophe, can only group thousands. */
type Decimal = "," | ".";

export interface ColumnShape {
    /** How its text is read as numbers. Unset for a column of cells that are numbers already, and for one that is not numbers. */
    decimal?: Decimal;
    /** Every cell that is not empty is a number: right-aligned, and sorted by value. */
    numeric: boolean;
    widthCh: number;
}

export const isEmpty = (cell: unknown): boolean => cell == null || cell === "";

/** A whole number as most are written: the rest of the rules have nothing to say about it (`MAX_DIGITS` is in here). */
const PLAIN = /^-?(?:0|[1-9]\d{0,14})$/u;
const EXPONENT = /e([-+]?)\d{1,3}$/iu;
const DIGITS = /^\d+$/u;
const WHOLE = /^(?:0|[1-9]\d*)$/u;
/** Thousands in threes, parted by one separator throughout. */
const GROUPED: Record<Decimal, RegExp> = {
    ",": /^[1-9]\d{0,2}([.'’\s])\d{3}(?:\1\d{3})*$/u,
    ".": /^[1-9]\d{0,2}([,'’\s])\d{3}(?:\1\d{3})*$/u,
};

interface NumberParts {
    digits: string;
    exponent: string;
    fraction: string;
    sign: string;
}

/**
 * The parts of `text` read as a number whose decimals start at `decimal`, or `undefined` when it is not surely one: a code with a leading
 * zero (`007`) or an `E` in it (`E12`, `1E5`), a phone number, a long id.
 */
const partsOf = (text: string, decimal: Decimal): NumberParts | undefined => {
    const bare = text.trim().replaceAll(UNITS, "");
    const sign = bare.startsWith("+") || bare.startsWith("-") ? bare.slice(0, 1) : "";
    const [exponent = "", exponentSign = ""] = EXPONENT.exec(bare) ?? [];
    const [whole = "", fraction = "", ...more] = bare.slice(sign.length, bare.length - exponent.length).split(decimal);
    const isGrouped = GROUPED[decimal].test(whole);
    const digits = whole.replaceAll(NOT_A_DIGIT, "");

    if (
        more.length > 0 ||
        (whole === "" ? fraction === "" : !isGrouped && !WHOLE.test(whole)) ||
        (fraction !== "" && !DIGITS.test(fraction)) ||
        digits.length + fraction.length > MAX_DIGITS ||
        (sign === "+" && (digits.length > MAX_SIGNED_DIGITS || SPACE.test(whole))) ||
        // `1.5e3` and `1e-5` are written by a program; `1e3` is as likely a part number.
        (exponent !== "" && fraction === "" && exponentSign === "")
    ) {
        return undefined;
    }

    return { digits, exponent, fraction, sign };
};

const valueOf = ({ digits, exponent, fraction, sign }: NumberParts): number => Number(`${sign}${digits || "0"}.${fraction}${exponent}`);

/** `text` as a number whose decimals start at `decimal`, or `undefined` when it is not surely one. */
export const numberOf = (text: string, decimal: Decimal = "."): number | undefined => {
    const parts = partsOf(text, decimal);

    return parts && valueOf(parts);
};

/**
 * How the filled cells of a column are written, when every one is a number: with the decimal sign that reads all its texts, or without one
 * for cells that are numbers already. `undefined` when a cell is no number, or when it is not clear which sign it is: `1,200` beside `950`
 * is either more or less than it. A column of only such numbers has the same order either way, so it stays a column of numbers.
 *
 * Read in one go, and no further than the first cell that rules numbers out: a long sheet has half a million of them.
 */
const numbersIn = (cells: ReadonlyArray<unknown>): Pick<ColumnShape, "decimal"> | undefined => {
    let hasNumbers = false;
    let hasTexts = false;
    let readings: ReadonlyArray<Decimal> = [".", ","];
    let endsInZero = false;
    const fractionLengths = new Set<number>();
    /** How many times one reading is the other, for each text both read. */
    const factors = new Set<number>();

    for (const cell of cells) {
        if (isEmpty(cell)) {
            continue;
        }

        if (typeof cell === "number") {
            hasNumbers = true;
            continue;
        }

        if (typeof cell !== "string") {
            return undefined;
        }

        hasTexts = true;

        if (PLAIN.test(cell)) {
            // The same number with either sign. Zero is that whatever the other texts are.
            if (cell !== "0" && cell !== "-0") {
                factors.add(1);
            }

            continue;
        }

        const dot = readings.includes(".") ? partsOf(cell, ".") : undefined;
        const comma = readings.includes(",") ? partsOf(cell, ",") : undefined;

        if (dot === undefined && comma === undefined) {
            return undefined;
        }

        if (dot === undefined || comma === undefined) {
            readings = dot === undefined ? [","] : ["."];
        } else if (valueOf(dot) !== 0) {
            factors.add(Math.round((valueOf(dot) / valueOf(comma)) * 1e6) / 1e6);
        }

        if (dot !== undefined && dot.fraction !== "") {
            fractionLengths.add(dot.fraction.length);
            endsInZero ||= dot.fraction.endsWith("0");
        }
    }

    if (!hasTexts) {
        return hasNumbers ? {} : undefined;
    }

    // Decimals of uneven length where one ends in a zero (`1.9`, `1.10`): versions as likely as amounts.
    if (fractionLengths.size > 1 && endsInZero) {
        readings = readings.filter((decimal) => decimal !== ".");
    }

    const [decimal, other] = readings;

    // With both left, the values differ by the same factor everywhere, or the order is a guess.
    return decimal === undefined || (other !== undefined && factors.size > 1) ? undefined : { decimal };
};

/** About how many digits wide `text` is drawn. */
export const widthOf = (text: string): number => {
    const start = text.slice(0, MAX_WIDTH_CH * 2);

    return text.length + (start.match(FULL_WIDTH)?.length ?? 0) + Math.ceil((start.match(CAPITAL)?.length ?? 0) * 0.3);
};

/** `readsNumbers` off leaves out whether the column is numbers: for a sheet still being written, whose next piece changes the answer. */
export const columnShape = (header: string, cells: ReadonlyArray<unknown>, readsNumbers = true): ColumnShape => {
    const numbers = readsNumbers ? numbersIn(cells) : undefined;
    let widthCh = Math.max(MIN_WIDTH_CH, widthOf(header));

    for (const cell of cells) {
        if (widthCh >= MAX_WIDTH_CH) {
            break;
        }

        if (!isEmpty(cell)) {
            widthCh = Math.max(widthCh, widthOf(String(cell)));
        }
    }

    return { ...numbers, numeric: numbers !== undefined, widthCh: Math.min(MAX_WIDTH_CH, widthCh) };
};
