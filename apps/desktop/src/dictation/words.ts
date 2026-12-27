/**
 * The person's own words, cleaned. Pure (no Node), so the main process, the recogniser and the settings window's page all apply the
 * same rules and the window can tell when a limit cut something.
 */

/** At most this many words, each at most this long, and the prompt they make at most this long, all counted in characters (code points). */
export const MAX_WORDS = 50;
export const MAX_WORD_LENGTH = 40;
export const MAX_PROMPT_LENGTH = 400;
/** What joins the words in the prompt. */
export const WORD_JOINER = ", ";

/** A comma or a line break ends a word. */
const WORD_SEPARATORS = /[\n\r,\u{2028}\u{2029}]+/u;
const CONTROL_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const WHITESPACE_RUNS = /\s+/gu;

const lengthOf = (text: string): number => [...text].length;

/**
 * The words in a list of strings before any limit: split on commas and line breaks, control characters turned into spaces, spaces
 * collapsed, and empty words and repeats dropped. Anything that is not a list gives an empty list.
 */
export const splitWords = (input: unknown): string[] => {
    if (!Array.isArray(input)) {
        return [];
    }

    const seen = new Set<string>();

    return input
        .filter((entry): entry is string => typeof entry === "string")
        .flatMap((entry) => entry.split(WORD_SEPARATORS))
        .map((piece) => piece.replaceAll(CONTROL_CHARACTERS, " ").replaceAll(WHITESPACE_RUNS, " ").trim())
        .filter((word) => {
            if (word === "" || seen.has(word)) {
                return false;
            }

            seen.add(word);

            return true;
        });
};

/**
 * The words that are used: `splitWords`, without the overlong ones, cut at the word limit and where the prompt would pass its total
 * length. The stored list is exactly the list that is used, so what the settings window shows is what the helper hears.
 */
export const normalizeWords = (input: unknown): string[] => {
    const words: string[] = [];
    let promptLength = 0;

    for (const word of splitWords(input)) {
        const length = lengthOf(word);

        if (length <= MAX_WORD_LENGTH) {
            const next = promptLength + (words.length === 0 ? 0 : WORD_JOINER.length) + length;

            if (words.length >= MAX_WORDS || next > MAX_PROMPT_LENGTH) {
                return words;
            }

            words.push(word);
            promptLength = next;
        }
    }

    return words;
};
