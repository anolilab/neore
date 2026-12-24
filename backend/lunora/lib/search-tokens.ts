/**
 * The tokens Lunora's search index stores for a text, repeats included, mirrored here because Lunora exports only a query's
 * terms (`searchTerms`, each once); `search-tokens.test.ts` holds the copy to it. Memory
 * and knowledge keyword search both split with it, so a term they look up is a term the index holds. Pure, no I/O.
 */

// Lunora's analyzer: diacritics dropped, except the breve and diaeresis on a Cyrillic letter (`й`, `ё` stay apart
// from `и`, `е`); runs of Han, kana and Hangul split into overlapping pairs, as the index stores them.
const MARKS_RE = /(?<=\p{Script=Cyrillic})[\u{300}-\u{305}\u{307}\u{309}-\u{36F}]|(?<!\p{Script=Cyrillic})[\u{300}-\u{36F}]/gu;
const NON_ASCII_RE = /[\u{80}-\u{10FFFF}]/u;

export const TOKEN_RE = /[\p{L}\p{N}]+/gu;
export const CJK_RE = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]/u;
const CJK_RUN_RE = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]+/gu;

/** The longest token the index keeps; a longer one is dropped. */
export const MAX_TOKEN_LENGTH = 256;

/** `text` with the marks the analyzer drops removed, its case kept. */
export const foldMarks = (text: string): string => (NON_ASCII_RE.test(text) ? text.normalize("NFD").replaceAll(MARKS_RE, "").normalize("NFC") : text);

/** `text` as the analyzer reads it: marks folded, lowercased. */
export const normalizeForSearch = (text: string): string => foldMarks(text).toLowerCase();

const splitCjk = (token: string): string[] => {
    const parts: string[] = [];
    let end = 0;

    for (const run of token.matchAll(CJK_RUN_RE)) {
        const chars = [...run[0]];

        if (run.index > end) {
            parts.push(token.slice(end, run.index));
        }

        end = run.index + run[0].length;

        if (chars.length === 1) {
            parts.push(run[0]);
            continue;
        }

        for (let index = 0; index + 1 < chars.length; index += 1) {
            parts.push(chars.slice(index, index + 2).join(""));
        }
    }

    if (end < token.length) {
        parts.push(token.slice(end));
    }

    return parts;
};

/** The tokens the search index stores for `text`. */
export const searchTokensOf = (text: string): string[] => {
    const normalized = normalizeForSearch(text);
    const tokens = normalized.match(TOKEN_RE) ?? [];

    return (CJK_RE.test(normalized) ? tokens.flatMap((token) => splitCjk(token)) : tokens).filter((token) => token.length <= MAX_TOKEN_LENGTH);
};
