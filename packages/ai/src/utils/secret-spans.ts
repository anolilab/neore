import { containsSecret, redactSecrets } from "./secret-redaction";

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
