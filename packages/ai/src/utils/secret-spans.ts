import { containsSecret } from "./secret-redaction";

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

/** An inline base64 file (a pasted image). Long, random-looking and not a credential. */
const DATA_URI = /data:[\w.+-]+\/[\w.+-]+;base64,[\w+/=]+/gu;

const matchesFlagged = (text: string, pattern: RegExp): SecretSpan[] =>
    [...text.matchAll(pattern)]
        .filter((match) => containsSecret(match[0]))
        .map((match) => {
            return { end: match.index + match[0].length, start: match.index };
        });

/**
 * Where in `text` the shared secret detector finds a secret; empty when it finds none. It adds no pattern: it asks `containsSecret`
 * about each whitespace-delimited token, then each line, then the whole text, and returns the first set of spans whose removal
 * leaves a text the detector accepts. So a key inside a sentence costs only the key, a `password:` line only that line, and a key
 * block (which no token or line shows on its own) the whole draft. An inline base64 file is not read as a secret.
 */
export const secretSpans = (text: string): SecretSpan[] => {
    // Blanked, not removed, so every offset below is also an offset into `text`.
    const read = text.replaceAll(DATA_URI, (uri) => " ".repeat(uri.length));

    if (!containsSecret(read)) {
        return [];
    }

    for (const pattern of [/\S+/gu, /[^\n]+/gu]) {
        const spans = matchesFlagged(read, pattern);

        if (spans.length > 0 && !containsSecret(removeSecretSpans(read, spans))) {
            return spans;
        }
    }

    return [{ end: text.length, start: 0 }];
};
