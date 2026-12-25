/**
 * Text a model wrote that is stored as the person approved it on a card, byte for byte: what would change when stored, or must
 * never be stored, is refused rather than cleaned.
 */
import { stripHiddenText } from "@neore/ai/utils";

import { containsSecret } from "../../lib/secret-redaction";

const LINE_BREAK = /[\n\r\u{2028}\u{2029}]/u;

/** Why `text` may not be stored as written, or `undefined` when it may. */
export const storedTextProblem = (label: string, text: string): string | undefined => {
    if (stripHiddenText(text).removed > 0) {
        return `${label} holds hidden characters, which are never stored`;
    }

    return containsSecret(text) ? `${label} looks like it holds a secret (a key, token or password). Leave it out` : undefined;
};

/** The {@link storedTextProblem} check for a required field of its own: trimmed, at most `max` characters, and one line unless `multiline`. */
export const storedFieldProblem = (label: string, text: string, max: number, multiline = false): string | undefined => {
    if (text.trim() === "") {
        return `${label} is required`;
    }

    if (text !== text.trim()) {
        return `${label} must not start or end with whitespace`;
    }

    if (text.length > max) {
        return `${label} must be ${String(max)} characters or less`;
    }

    if (!multiline && LINE_BREAK.test(text)) {
        return `${label} must be one line`;
    }

    return storedTextProblem(label, text);
};
