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

/** Han, kana and Hangul: written without spaces between words, so a phrase of them is looked for anywhere in a run of text. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Text as a label is compared: without case and accents. */
export const foldText = (text: string): string => text.normalize("NFD").replaceAll(/\p{M}/gu, "").toLocaleLowerCase();

const wordsOf = (text: string): string[] => foldText(text).match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Whether a label holds a phrase, by the rule the server's search uses (`matchesPhrases`): whole words, one after another, with the
 * punctuation between them ignored; the last word of a quote still open may go on. For a list the browser filters itself.
 */
export const labelHoldsPhrase = (label: string, { isOpen, text }: SearchPhrase): boolean => {
    const wanted = wordsOf(text);
    const words = wordsOf(label);

    if (UNSPACED.test(text)) {
        return words.join(" ").includes(wanted.join(" "));
    }

    return words.some((_, start) =>
        wanted.every((term, offset) => {
            const word = words[start + offset];

            return word === term || (isOpen && offset === wanted.length - 1 && word?.startsWith(term) === true);
        }),
    );
};
