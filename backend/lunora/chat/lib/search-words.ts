/** How many words a prompt has, for the gates that skip a search on "thanks" or "ok". Pure: no imports. */

/** Fewer words than this and nothing is searched for. */
export const MIN_SEARCH_WORDS = 3;

// Word-like segments by the locale's rules. Splitting on whitespace counts a Chinese or
// Japanese sentence (no spaces) as one word, so such a prompt never reached memory search.
const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "word" });

/** Word-like segments of a prompt, by the locale's rules (see {@link WORD_SEGMENTER}). */
export const countSearchWords = (text: string): number => {
    let count = 0;

    for (const segment of WORD_SEGMENTER.segment(text)) {
        if (segment.isWordLike) {
            count += 1;
        }
    }

    return count;
};
