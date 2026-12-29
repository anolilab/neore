import { phrasesOf } from "@neore/backend/chat/search-phrases";

/** What stands between two words of a search, the quotation marks of a phrase among it. */
const BETWEEN_WORDS = /[\s"“”„]+/u;

const SPECIAL = /[$()*+.?[\\\]^{|}]/g;

/** What to mark for a search: its quoted phrases whole, and every other word. The longest first, so a word inside a phrase does not split it. */
export const termsOf = (query: string): string[] => {
    const phrases = phrasesOf(query).map(({ text }) => text.trim());
    const words = query.split(BETWEEN_WORDS);

    return [...new Set([...phrases, ...words].filter(Boolean).map((term) => term.toLowerCase()))].toSorted((a, b) => b.length - a.length);
};

/** The text with the words of the search marked. The search matches whole words and their beginnings, so a text without the exact words has no mark. */
const Highlight = ({ query, text }: { query: string; text: string }) => {
    const terms = termsOf(query);

    if (terms.length === 0) {
        return text;
    }

    // A capturing split keeps the matches: they are the odd parts.
    const parts = text.split(new RegExp(`(${terms.map((term) => term.replaceAll(SPECIAL, String.raw`\$&`)).join("|")})`, "giu"));

    return parts.map((part, index) =>
        index % 2 === 1 ? (
            <mark className="bg-muted text-foreground rounded-[3px] font-semibold" key={index}>
                {part}
            </mark>
        ) : (
            part
        ),
    );
};

export default Highlight;
