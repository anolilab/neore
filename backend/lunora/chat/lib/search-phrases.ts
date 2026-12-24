/**
 * Exact phrases in a search: words in double quotes (`"rollout date"`, also „…“, “…” and «…») must stand together, in that order. Pure
 * and free of the index's analyzer, so the web reads a query the same way (`@neore/backend/chat/search-phrases`).
 */

/** One quoted run. A quote still being typed (`"rollout da`) is open: its last word may go on. */
export interface SearchPhrase {
    isOpen: boolean;
    text: string;
}

const QUOTE = '"“”„‟«»＂';
const PHRASE = new RegExp(`[${QUOTE}]([^${QUOTE}]*)([${QUOTE}]|$)`, "gu");
const QUOTES = new RegExp(`[${QUOTE}]`, "gu");
const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/** The quoted phrases of a query, in order. A quote with no letter or digit in it asks for nothing. */
export const phrasesOf = (query: string): SearchPhrase[] =>
    [...query.matchAll(PHRASE)].flatMap((match) => {
        const text = (match[1] ?? "").trim();

        return WORD_CHARACTER.test(text) ? [{ isOpen: match[2] === "", text }] : [];
    });

/** What the query asks for beside its phrases. */
export const withoutPhrases = (query: string): string => query.replaceAll(PHRASE, " ").replaceAll(/\s+/gu, " ").trim();

/** The query without its quotation marks: the words themselves. */
export const withoutQuotes = (query: string): string => query.replaceAll(QUOTES, " ").replaceAll(/\s+/gu, " ").trim();
