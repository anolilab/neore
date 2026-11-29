/**
 * The words of memory keyword search, split the way the search index splits them, so a term the retrieval looks up
 * and a token it scores are the ones the index holds. Pure, no I/O.
 */
import { extractKeywordTerms } from "../knowledge/hybrid";
import { CJK_RE, foldMarks, MAX_TOKEN_LENGTH, normalizeForSearch, searchTokensOf, TOKEN_RE } from "../lib/search-tokens";

/** A word joined of letters and digits, with `-`, `_`, `.`, `/` or `#` inside, such as `KX-2291` or `E4012`. */
const CHUNK_RE = /[\p{L}\p{N}]+(?:[-_./#][\p{L}\p{N}]+)*/gu;
const SEPARATOR_RE = /[-_./#]/gu;
/** Letters, then digits: `KX-2291`, `E4012`, `ECON-204`. Digits first is an ordinal or a unit (`21st`, `100km`, `1080p`). */
const LETTERS_THEN_DIGITS_RE = /^\p{L}+[-_./#]?\p{N}/u;
/**
 * Several letter groups, then digits: `MX-RTA-4471`, `ABC-DEF123`. Only in capitals, joined by `-`, `_`, `/` or `#`: a
 * phrase before a number (`state-of-the-art-2024`, `Wi-Fi-6`) is words, and `U.S.A.` an abbreviation.
 */
const LETTER_GROUPS_THEN_DIGITS_RE = /^\p{Lu}+(?:[-_/#]\p{Lu}+)+[-_/#]?\p{N}/u;
const DIGIT_RE = /\p{N}/u;
const LETTER_RE = /\p{L}/u;
/** `v2.3` and `B12` are identifiers; `v2` is too short to tell from a word. */
const MIN_CODE_LENGTH = 3;
/** Digit groups joined by `-`, `_`, `/` or `#` (`12-345`); a `.` joins a decimal or a date instead. */
const DIGIT_GROUPS_RE = /^\p{N}+(?:[-_/#]\p{N}+)+$/u;
const GROUP_SEPARATOR_RE = /[-_/#]/u;

/** `2026-11-27`, `11/27/2026`, `2026-11`: a year beside groups of at most two digits. */
const isDateShaped = (groups: string[]): boolean =>
    groups.some((group) => group.length === 4) && groups.every((group) => group.length === 4 || group.length <= 2);

/** Letter groups a code has before its digits at most (`MX-RTA-4471`); more is a phrase (`STATE-OF-THE-ART-2024`). */
const MAX_LETTER_GROUPS = 3;
const DIGITS_ONLY_RE = /^\p{N}+$/u;
/** Month and weekday names, English and German, full and short: `JAN-MAR-2025` and `MO-FR-9` are times, not codes. */
const CALENDAR_WORDS = new Set(
    (
        "jan january januar feb february februar mar march marz apr april may mai jun june juni jul july juli aug august " +
        "sep sept september oct october okt oktober nov november dec december dez dezember " +
        "mon monday montag tue tues tuesday dienstag wed wednesday mittwoch thu thur thurs thursday donnerstag " +
        "fri friday freitag sat saturday samstag sonnabend sun sunday sonntag mo di mi do fr sa so"
    ).split(" "),
);

/** `LETTER_GROUPS_THEN_DIGITS_RE`, unless its letter groups are a phrase or a time, or its digits a date (`ABC-DEF-2026-11`). */
const isLetterGroupsCode = (chunk: string): boolean => {
    if (!LETTER_GROUPS_THEN_DIGITS_RE.test(chunk)) {
        return false;
    }

    const digitsAt = chunk.search(DIGIT_RE);
    const letterGroups = chunk.slice(0, digitsAt).split(GROUP_SEPARATOR_RE).filter(Boolean);
    const digitGroups = chunk.slice(digitsAt).split(GROUP_SEPARATOR_RE);

    return (
        letterGroups.length <= MAX_LETTER_GROUPS &&
        letterGroups.some((group) => !CALENDAR_WORDS.has(group.toLowerCase())) &&
        !(digitGroups.length > 1 && digitGroups.every((group) => DIGITS_ONLY_RE.test(group)) && isDateShaped(digitGroups))
    );
};

/** Whether a run, as written (its case kept), is an identifier. */
const isIdentifier = (chunk: string): boolean => {
    if (isLetterGroupsCode(chunk)) {
        return true;
    }

    if (chunk.replaceAll(SEPARATOR_RE, "").length >= MIN_CODE_LENGTH && LETTERS_THEN_DIGITS_RE.test(chunk)) {
        return true;
    }

    if (!DIGIT_GROUPS_RE.test(chunk)) {
        return false;
    }

    const groups = chunk.split(GROUP_SEPARATOR_RE);

    return !isDateShaped(groups) && groups.some((group) => group.length >= 3);
};

/**
 * The identifiers of `text`, each once, as the tokens it splits into: `qz 5508` of `QZ-5508`, `e4012` of `E4012`,
 * `v2 3` of `v2.3`, `12 345` of `12-345`. Two that share a part (`QZ-5508`, `AB-5508`) are two identifiers. An
 * identifier is letters then digits, at least 3 of them (`R2-D2` too), several letter groups in capitals then digits
 * (`MX-RTA-4471`), or digit groups joined by a separator. A number alone never is
 * one: a year, a count, a price, a decimal or a date (`2026-11-27`); nor a mix that starts with digits, a time, an
 * ordinal or a unit (`5pm`, `21st`, `100km`).
 */
const SEPARATORS = new Set(["#", "-", ".", "/", "_"]);

/**
 * The runs of letters and digits of normalized text, each with where it starts. A run breaks where the script changes
 * between Han, kana or Hangul and anything else, as the search index splits them, so `E4012` is a run of its own in
 * `错误代码E4012` and in `部品番号はE4012です`.
 */
const runsOf = function* (normalized: string): Generator<{ index: number; text: string }> {
    const matches = normalized.matchAll(CHUNK_RE);

    for (const match of matches) {
        const [chunk] = match;
        let start = 0;
        let position = 0;
        let cjk: boolean | undefined;

        for (const char of chunk) {
            const isCjk = CJK_RE.test(char);

            if (cjk !== undefined && isCjk !== cjk) {
                yield* trimmedRun(chunk.slice(start, position), match.index + start);
                start = position;
            }

            cjk = isCjk;
            position += char.length;
        }

        yield* trimmedRun(chunk.slice(start), match.index + start);
    }
};

/** A run without the separators a script break left at its edges (`-E4012` of `代码-E4012`). */
const trimmedRun = function* (text: string, index: number): Generator<{ index: number; text: string }> {
    let start = 0;
    let end = text.length;

    while (start < end && SEPARATORS.has(text[start]!)) {
        start += 1;
    }

    while (end > start && SEPARATORS.has(text[end - 1]!)) {
        end -= 1;
    }

    if (end > start) {
        yield { index: index + start, text: text.slice(start, end) };
    }
};

const identifiersOf = (text: string): string[][] => {
    const identifiers = new Map<string, string[]>();

    // Runs as written: whether letter groups are capitals decides `LETTER_GROUPS_THEN_DIGITS_RE`.
    const runs = runsOf(foldMarks(text));

    for (const { text: run } of runs) {
        // Any part longer than the index keeps (256 characters) is dropped from the tokens: such a run is no identifier.
        if (!isIdentifier(run) || run.match(TOKEN_RE)!.some((part) => part.length > MAX_TOKEN_LENGTH)) {
            continue;
        }

        const tokens = searchTokensOf(run);

        if (tokens.length > 0 && !identifiers.has(canonicalOf(tokens))) {
            identifiers.set(canonicalOf(tokens), tokens);
        }
    }

    return [...identifiers.values()];
};

/** A salient query term: its key, and the tokens a row must hold. */
export interface SalientTerm {
    /** An identifier: a row holds it only as a whole run of its own (`AB-5508` and `QZ-5508-9000` do not hold `QZ-5508`). */
    code: boolean;
    /** The token, or an identifier's canonical form (`qz5508`, `canonicalOf`). */
    term: string;
    tokens: string[];
}

/**
 * What matching reads of a memory: its tokens, and each stretch of runs of letters and digits (joined by `-`, `_`, `.`,
 * `/` or `#`) that only whitespace parts, as one string of their letters and digits.
 */
export interface TermIndex {
    stretches: {
        /** Whether each run holds a digit. */
        digits: boolean[];
        /** Where each run ends in `text`, to that run's position. */
        ends: Map<number, number>;
        text: string;
    }[];
    tokens: string[];
}

const WHITESPACE_RE = /^\s+$/u;

/** An identifier as compared: its letters and digits, lowercased, so `QZ-5508`, `QZ 5508` and `QZ5508` are all `qz5508`. */
export const canonicalOf = (tokens: ReadonlyArray<string>): string => tokens.join("");

export const termIndexOf = (text: string): TermIndex => {
    const normalized = normalizeForSearch(text);
    const stretches: TermIndex["stretches"] = [];
    let end = 0;

    const pieces = runsOf(normalized);

    for (const run of pieces) {
        const canonical = canonicalOf(searchTokensOf(run.text));
        const stretch = stretches.at(-1);

        if (canonical !== "") {
            if (stretch !== undefined && WHITESPACE_RE.test(normalized.slice(end, run.index))) {
                stretch.text += canonical;
                stretch.ends.set(stretch.text.length, stretch.digits.length);
                stretch.digits.push(DIGIT_RE.test(canonical));
            } else {
                stretches.push({ digits: [DIGIT_RE.test(canonical)], ends: new Map([[canonical.length, 0]]), text: canonical });
            }
        }

        end = run.index + run.text.length;
    }

    return { stretches, tokens: searchTokensOf(text) };
};

/** Characters a match compared, counted when a caller passes one (the linear bound is tested by it). */
export interface MatchSteps {
    steps: number;
}

/** Runs a code of digits alone may be spelled across with spaces (`12 345`): digits written further apart are a list. */
const MAX_SPACED_DIGIT_RUNS = 4;

/** For each prefix of `text`, the length of its longest proper prefix that is also its suffix (Knuth-Morris-Pratt). */
const borderLengths = (text: string, work: MatchSteps | undefined): number[] => {
    const borders = [0];

    for (let index = 1; index < text.length; index += 1) {
        let length = borders[index - 1]!;

        while (length > 0 && text[index] !== text[length]) {
            if (work) {
                work.steps += 1;
            }

            length = borders[length - 1]!;
        }

        if (work) {
            work.steps += 1;
        }

        borders.push(text[index] === text[length] ? length + 1 : length);
    }

    return borders;
};

/**
 * How often a memory holds a term: a word as a whole token; an identifier as whole runs, joined by spaces only, that
 * spell it, so `QZ-5508` is in `part QZ 5508.` and `QZ5508`, and not in `AB-5508`, `QZ-5508-9000` or `AB/QZ-5508`.
 * Spelled across spaces, over as many runs as it takes (`LK 4 7 1 9` holds `LK-4719`; digits alone over at most
 * four, so `steps 1 2 3 4 5` does not hold `12-345`), it must also end there: a next
 * run with a digit (`QZ 5508 9000`, `QZ 5508 B2`) makes it a longer code. One pass over each stretch, so a long code
 * against a long row costs their lengths, not their product.
 */
export const termCount = (index: TermIndex, term: { code: boolean; tokens: ReadonlyArray<string> }, work?: MatchSteps): number => {
    if (term.tokens.length === 0) {
        return 0;
    }

    if (!term.code) {
        return index.tokens.filter((token) => token === term.tokens[0]).length;
    }

    const wanted = canonicalOf(term.tokens);
    const maxRuns = LETTER_RE.test(wanted) ? Infinity : MAX_SPACED_DIGIT_RUNS;
    const borders = borderLengths(wanted, work);
    let count = 0;

    for (const { digits, ends, text } of index.stretches) {
        let matched = 0;

        // Code units, as `ends` counts them.
        for (const [position, char] of text.split("").entries()) {
            while (matched > 0 && char !== wanted[matched]) {
                if (work) {
                    work.steps += 1;
                }

                matched = borders[matched - 1]!;
            }

            if (work) {
                work.steps += 1;
            }

            if (char === wanted[matched]) {
                matched += 1;
            }

            if (matched < wanted.length) {
                continue;
            }

            matched = borders[matched - 1]!;

            const start = position + 1 - wanted.length;
            const last = ends.get(position + 1);
            // The run before the spelling, which ends where it starts; at 0 the spelling starts the stretch.
            const before = ends.get(start);

            if (last === undefined || (start > 0 && before === undefined)) {
                continue;
            }

            const first = before === undefined ? 0 : before + 1;

            if (last - first < maxRuns && (first === last || digits[last + 1] !== true)) {
                count += 1;
            }
        }
    }

    return count;
};

/** Scoring reads at most this much of a search: a pasted document is not a question, and every term costs a pass. */
export const MAX_SCORED_TEXT_LENGTH = 4000;

/** And at most this many distinct salient terms, the most distinctive first. */
export const MAX_SCORED_TERMS = 32;

/**
 * The salient terms of a query (no stopwords, no single letters, each once), the most distinctive first: identifiers,
 * then words longest first, then numbers and times (`2019`, `5pm`); at most `MAX_SCORED_TERMS` of the first
 * `MAX_SCORED_TEXT_LENGTH` characters. The first is the query's leading term; the lookups take only the first
 * `MAX_KEYWORD_TERMS`, scoring takes them all.
 */
export const salientTermsOf = (searchText: string): SalientTerm[] => {
    const text = searchText.slice(0, MAX_SCORED_TEXT_LENGTH);
    const identifiers = identifiersOf(text);
    // The identifier with the longest digit run first, as `extractKeywordTerms` ranks digits; then the earlier one.
    const longestDigits = (tokens: string[]): number => Math.max(0, ...tokens.filter((token) => DIGIT_RE.test(token)).map((token) => token.length));
    const codes = identifiers
        .map((tokens, position) => {
            return { position, tokens };
        })
        .toSorted((a, b) => longestDigits(b.tokens) - longestDigits(a.tokens) || a.position - b.position)
        .map(({ tokens }) => {
            return { code: true, term: canonicalOf(tokens), tokens };
        });
    // An identifier's tokens are the identifier: its letters (`qz`, `hr`) are no words of their own, or a sibling code
    // (`HR-7501` for `HR-9934`) would share them.
    const inCodes = new Set(identifiers.flat());
    const words = extractKeywordTerms(text, Infinity)
        .filter((term) => !inCodes.has(term))
        .toSorted((a, b) => Number(DIGIT_RE.test(a)) - Number(DIGIT_RE.test(b)))
        .map((term) => {
            return { code: false, term, tokens: [term] };
        });

    return [...codes, ...words].slice(0, MAX_SCORED_TERMS);
};
