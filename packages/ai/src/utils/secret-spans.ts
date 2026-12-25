import { containsSecret, REDACTED, redactSecrets } from "./secret-redaction";

/** A stretch of a draft the shared detector flags: `start` to `end`, end exclusive. */
export interface SecretSpan {
    end: number;
    start: number;
}

/** `text` without `spans`; where a cut leaves a space on both sides, one of them goes too. */
export const removeSecretSpans = (text: string, spans: ReadonlyArray<SecretSpan>): string => {
    let result = text;
    const fromTheEnd = spans.toSorted((a, b) => b.start - a.start);

    for (const span of fromTheEnd) {
        const before = result.slice(0, span.start);
        const after = result.slice(span.end);

        result = before.endsWith(" ") && after.startsWith(" ") ? `${before}${after.slice(1)}` : `${before}${after}`;
    }

    return result;
};

/**
 * An inline base64 file (a pasted image). Long and random-looking, so the detector reads it as a secret; in a draft it is a picture,
 * and the guard leaves it alone. This is the one thing the guard decides itself: everything else is the detector's answer.
 */
const DATA_URI = /data:[\w.+-]+\/[\w.+-]+;base64,[\w+/=]+/gu;

/** The stretch of `line` the detector rewrites: from the first character it changes to the last. */
const changedRegion = (line: string): SecretSpan => {
    const redacted = redactSecrets(line);
    const limit = Math.min(line.length, redacted.length);
    let start = 0;

    while (start < limit && line[start] === redacted[start]) {
        start += 1;
    }

    let end = 0;

    while (end < limit - start && line.at(-1 - end) === redacted.at(-1 - end)) {
        end += 1;
    }

    return { end: line.length - end, start };
};

/**
 * Where in `text` the shared secret detector finds a secret; empty when it finds none. It asks the detector and adds no pattern of
 * its own: for each flagged line, the stretch the detector rewrites there (so a key inside a sentence costs only the key, and a
 * `password:` value the detector reads to the end of its clause costs that whole clause); for a text no single line shows (a key
 * block), the whole draft. The first answer whose removal leaves a text the detector accepts is returned. The one exception it makes
 * is an inline base64 file, which is not read as a secret.
 */
export const secretSpans = (text: string): SecretSpan[] => {
    // Blanked, not removed, so every offset below is also an offset into `text`.
    const read = text.replaceAll(DATA_URI, (uri) => " ".repeat(uri.length));

    if (!containsSecret(read)) {
        return [];
    }

    const spans = [...read.matchAll(/[^\n]+/gu)]
        .filter((line) => containsSecret(line[0]))
        .map((line) => {
            const { end, start } = changedRegion(line[0]);

            return { end: line.index + end, start: line.index + start };
        });

    if (spans.length > 0 && !containsSecret(removeSecretSpans(read, spans))) {
        return spans;
    }

    return [{ end: text.length, start: 0 }];
};

/** A quoted value that a list or an object goes on after: `"hunter22","api_key":…`. An escaped quote is part of the value. */
const QUOTED_MEMBER = /^(["'])((?:\\.|(?!\1)[^\\\n])+)\1\s*[,}\]]/u;
const CLOSERS: ReadonlyArray<readonly [opener: string, closer: string]> = [
    ['"', '"'],
    ["'", "'"],
    ["`", "`"],
    ["(", ")"],
    ["[", "]"],
    ["{", "}"],
];

const QUOTES = new Set(['"', "'", "`"]);
const DELIMITERS = new Set(CLOSERS.flat());

/** How often each quote and bracket stands in `value`. */
const delimiterCounts = (value: string): Map<string, number> => {
    const counts = new Map<string, number>();

    for (const char of value) {
        if (DELIMITERS.has(char)) {
            counts.set(char, (counts.get(char) ?? 0) + 1);
        }
    }

    return counts;
};

/**
 * Whether `last`, the end of a value with these `counts`, closes something that was opened before the value: the quote of a `-H "…"`,
 * the brace of an object.
 */
const isStrayCloser = (last: string, counts: ReadonlyMap<string, number>): boolean =>
    CLOSERS.some(([opener, closer]) => {
        if (last !== closer) {
            return false;
        }

        const closers = counts.get(closer) ?? 0;

        return opener === closer ? closers % 2 === 1 : closers > (counts.get(opener) ?? 0);
    });

/** `span` without what belongs to the text around the value: its quotes, a comma or a closing quote or bracket after it. */
const valueOnly = (text: string, span: SecretSpan): SecretSpan => {
    const { start } = span;
    // Counted once and kept up as the end moves: a value can end in thousands of brackets.
    const counts = delimiterCounts(text.slice(start, span.end));
    const first = text[start] ?? "";
    let { end } = span;

    for (;;) {
        const last = text[end - 1] ?? "";

        if (end - start > 2 && first === last && QUOTES.has(first)) {
            return { end: end - 1, start: start + 1 };
        }

        if (end - start < 2 || !(last === "," || last === ";" || isStrayCloser(last, counts))) {
            return { end, start };
        }

        counts.set(last, (counts.get(last) ?? 0) - 1);
        end -= 1;
    }
};

/** Lists and objects this deep in one another's values are read member by member; past it, all of the rest is one value. */
const MAX_MEMBERS = 50;
/** Each member reads the rest of the text again, so a text this long gets fewer. */
const LONG_TEXT = 100_000;
const MAX_MEMBERS_LONG = 5;

/**
 * Every value the detector takes out of `text`, one span each and in order, where `secretSpans` gives one stretch a line. The
 * detector's own answer says where they are: between two of its replacements stands text it kept, so the values are what lies between
 * those texts. The whole text is read at once, so a value over several lines, or on the line after its label, is found as the detector
 * finds it. Where a kept text also stands inside a value the cut can fall early, which moves text from one value to the next and never
 * out of both. The one exception is `secretSpans`' (an inline base64 file).
 *
 * A password's value reads on to the end of its clause, which in compact JSON is the rest of the object: there the value is the quoted
 * text alone, and the rest is read by itself.
 */
export const secretValues = (text: string, members = text.length > LONG_TEXT ? MAX_MEMBERS_LONG : MAX_MEMBERS): SecretSpan[] => {
    // Blanked, not removed, so every offset below is also an offset into `text`.
    const read = text.replaceAll(DATA_URI, (uri) => " ".repeat(uri.length));
    const [first = "", ...rest] = redactSecrets(read).split(REDACTED);
    const values: SecretSpan[] = [];
    let at = first.length;

    for (const [index, kept] of rest.entries()) {
        const isLast = index === rest.length - 1;
        const found = isLast ? read.length - kept.length : read.indexOf(kept, at);
        const end = Math.max(at, found === -1 ? read.length : found);
        const region = read.slice(at, end);
        const quoted = members > 0 ? QUOTED_MEMBER.exec(region)?.[2] : undefined;

        if (quoted !== undefined) {
            const start = at + 1;
            // From the closing quote on.
            const next = start + quoted.length + 1;

            values.push(
                { end: start + quoted.length, start },
                ...secretValues(read.slice(next, end), members - 1).map((value) => {
                    return { end: next + value.end, start: next + value.start };
                }),
            );
        } else if (region !== "" && region !== REDACTED) {
            // A text that already says "redacted" there holds no value.
            values.push(valueOnly(read, { end, start: at }));
        }

        at = end + (isLast ? 0 : kept.length);
    }

    return values;
};
