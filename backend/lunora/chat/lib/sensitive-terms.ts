/**
 * The person's sensitive terms, anonymised before a model sees the text. Pure: no Lunora imports, so the rules are
 * unit-tested directly.
 *
 * `mask` replaces every occurrence of a term (case-insensitively, anywhere in the text, longest term first) with the
 * placeholder `⟦N<k>⟧`, where `k` is the term's position in the list. The placeholder depends only on the list, so each
 * model step can mask the same way without keeping state.
 *
 * `unmask` puts the terms back into the text the model writes. The marker characters are escaped on the way in
 * (`⟦` becomes `⟦L⟧`, `⟧` becomes `⟦R⟧`), so a `⟦…⟧` marker in the masked text only ever comes from a term.
 *
 * Matching is by substring, so "Ann" also masks inside "Annemarie". That over-masks on purpose: a term the model sees
 * is the failure this exists to stop.
 */

export const MIN_SENSITIVE_TERM_LENGTH = 2;
export const MAX_SENSITIVE_TERM_LENGTH = 100;
export const MAX_SENSITIVE_TERMS = 50;

const OPEN = "⟦";
const CLOSE = "⟧";
const ESCAPED_OPEN = "⟦L⟧";
const ESCAPED_CLOSE = "⟦R⟧";
const MARKER = /⟦(?:N(\d+)|([LR]))⟧/gu;

/** A placeholder, captured, so `split` keeps each one as its own part. */
const PLACEHOLDER = /(⟦N\d+⟧)/u;
/** The longest marker a stream holds back while it waits for its closing character: `⟦N` + two digits + `⟧`, with slack. */
const MAX_HELD_CHARACTERS = 8;

export type SensitiveTermsResult = { ok: true; terms: string[] } | { ok: false; problem: "too-many" | "too-short" | "too-long" | "marker-character" };

/**
 * Cleans a list of terms typed by the person: trims each, drops blank ones, drops a repeat (case-insensitively, first
 * spelling kept), and refuses a term that is too short or long, holds a marker character, or a list over the cap.
 */
export const normalizeSensitiveTerms = (input: ReadonlyArray<string>): SensitiveTermsResult => {
    const terms: string[] = [];
    const seen = new Set<string>();

    for (const raw of input) {
        const term = raw.trim().normalize("NFC");

        if (term === "") {
            continue;
        }

        const { length } = [...term];

        if (length < MIN_SENSITIVE_TERM_LENGTH) {
            return { ok: false, problem: "too-short" };
        }

        if (length > MAX_SENSITIVE_TERM_LENGTH) {
            return { ok: false, problem: "too-long" };
        }

        if (term.includes(OPEN) || term.includes(CLOSE)) {
            return { ok: false, problem: "marker-character" };
        }

        const key = term.toLowerCase();

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        terms.push(term);
    }

    if (terms.length > MAX_SENSITIVE_TERMS) {
        return { ok: false, problem: "too-many" };
    }

    return { ok: true, terms };
};

export interface SensitiveTermUnmaskStream {
    /** Restores what is still held, once the stream has ended. */
    flush: () => string;
    /** Restores the markers in a chunk; a marker still open at the chunk's end is held until the next chunk. */
    write: (chunk: string) => string;
}

/** How a restored term is written into the text around its placeholder. */
export type TermEncoder = (term: string) => string;

/** For text that is JSON: a term written inside a JSON string keeps the string valid when it holds quotes or backslashes. */
export const jsonStringContent: TermEncoder = (term) => JSON.stringify(term).slice(1, -1);

export interface SensitiveTermMask {
    mask: (text: string) => string;
    /** Masks the terms in text the model already wrote, leaving its placeholders as they are (`mask` would escape them). */
    maskTerms: (text: string) => string;
    readonly size: number;
    unmask: (text: string, encode?: TermEncoder) => string;
    unmaskStream: (encode?: TermEncoder) => SensitiveTermUnmaskStream;
}

const escapeRegExp = (text: string): string => text.replaceAll(/[\\^$.*+?()[\]{}|]/gu, String.raw`\$&`);

// One pass: a second replace would escape the closing character of the escape it had just written.
const escapeMarkers = (text: string): string => text.replaceAll(/[⟦⟧]/gu, (marker) => (marker === OPEN ? ESCAPED_OPEN : ESCAPED_CLOSE));

/**
 * Builds the mask for a list of terms. The list must be the output of `normalizeSensitiveTerms`; an empty list masks
 * nothing and still escapes the marker characters.
 */
export const createSensitiveTermMask = (terms: ReadonlyArray<string>): SensitiveTermMask => {
    // One capture group per term, longest first, so the regex prefers "Anna Müller" over "Anna" at the same position.
    const order = terms
        .map((term, index) => {
            return { index, term };
        })
        .toSorted((a, b) => [...b.term].length - [...a.term].length);
    const pattern = order.length > 0 ? new RegExp(order.map(({ term }) => `(${escapeRegExp(term)})`).join("|"), "giu") : undefined;

    // The placeholders this mask has written into the model's input. Only these are restored: a placeholder the model invents is no term the model was given.
    const issued = new Set<number>();

    const restore = (text: string, encode: TermEncoder = (term) => term): string =>
        text.replaceAll(MARKER, (marker: string, index: string | undefined, escaped: string | undefined) => {
            if (index !== undefined) {
                const position = Number(index);
                const term = terms[position];

                return issued.has(position) && term !== undefined ? encode(term) : marker;
            }

            return escaped === "L" ? OPEN : CLOSE;
        });

    // A term match becomes its placeholder. Shared by `mask` and `maskTerms`: each decides what else the text keeps.
    const replaceTerms = (text: string): string => {
        if (!pattern) {
            return text;
        }

        return text.replace(pattern, (...args: unknown[]) => {
            // The groups sit between the match and the offset: args[1 .. order.length].
            const groups = args.slice(1, 1 + order.length);
            const index = order[groups.findIndex((group) => group !== undefined)]?.index;

            // Unreachable: a match always has one group set. Fail closed rather than emit a placeholder for no term.
            if (index === undefined) {
                throw new Error("sensitive-term match without a term");
            }

            issued.add(index);

            return `⟦N${index}⟧`;
        });
    };

    const mask = (text: string): string => replaceTerms(escapeMarkers(text.normalize("NFC")));

    // The split keeps each placeholder as its own part (odd indexes), so a term inside one (`N0`) is never masked.
    const maskTerms = (text: string): string =>
        text
            .normalize("NFC")
            .split(PLACEHOLDER)
            .map((part, index) => (index % 2 === 1 ? part : replaceTerms(part)))
            .join("");

    return {
        mask,
        maskTerms,
        size: terms.length,
        unmask: restore,
        unmaskStream: (encode?: TermEncoder) => {
            let held = "";

            return {
                flush: (): string => {
                    const rest = held;

                    held = "";

                    return restore(rest, encode);
                },
                write: (chunk: string): string => {
                    const text = held + chunk;
                    const open = text.lastIndexOf(OPEN);

                    held = "";

                    // A marker still open at the chunk's end could complete in the next chunk: hold it back.
                    if (open !== -1 && !text.includes(CLOSE, open) && text.length - open <= MAX_HELD_CHARACTERS) {
                        held = text.slice(open);

                        return restore(text.slice(0, open), encode);
                    }

                    return restore(text, encode);
                },
            };
        },
    };
};
