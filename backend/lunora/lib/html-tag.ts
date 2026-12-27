/**
 * Where an HTML start or end tag ends, for the readers of a page that is a stranger's (the text of a fetched page, the page watcher).
 * A tag runs to its first `>` outside a quoted attribute value, so `<a title="1 > 0">` is one tag.
 */

export const codeAt = (text: string, index: number): number => text.codePointAt(index) ?? 0;
export const isSpace = (code: number): boolean => code === 32 || (code >= 9 && code <= 13);

/**
 * What a reader that goes on past a quote with no end keeps from one tag to the next.
 *
 * Once the page has shown a quote with no closing quote, its quotes can no longer be trusted: every later tag ends at the first `>` after
 * its `<`. A scan that went on to look for the quote again from each tag would read to that quote from every tag before it, and a page of
 * thousands of tags would be read thousands of times.
 */
export interface UnclosedQuotes {
    /** Set by `endOfTag` when it met a quote with no closing quote. */
    hasUnclosedQuote: boolean;
    /** Told how many characters a search looked at, for the readers that count their work. */
    note: (characters: number) => void;
}

/**
 * The index of the `>` that ends the tag whose name ends at `from`, or -1 when the page ends first. A quote counts as opening a value only
 * right after an `=` (and the white space after it).
 *
 * A quote with no closing quote ends the search (-1) unless `unclosed` is given; with it, the tag ends at the first `>` after `from`, as it
 * would had the quote been text, and so does every tag after it.
 */
export const endOfTag = (html: string, from: number, unclosed?: UnclosedQuotes): number => {
    const plainEnd = (): number => {
        const end = html.indexOf(">", from);

        unclosed?.note((end === -1 ? html.length : end) - from);

        return end;
    };

    if (unclosed?.hasUnclosedQuote) {
        return plainEnd();
    }

    let index = from;

    while (index < html.length) {
        const code = codeAt(html, index);

        if (code === 62) {
            return index;
        }

        index += 1;

        if (code === 61) {
            while (isSpace(codeAt(html, index))) {
                index += 1;
            }

            const quote = html.charAt(index);

            if (quote === '"' || quote === "'") {
                const close = html.indexOf(quote, index + 1);

                unclosed?.note((close === -1 ? html.length : close) - index);

                if (close === -1) {
                    if (!unclosed) {
                        return -1;
                    }

                    unclosed.hasUnclosedQuote = true;

                    return plainEnd();
                }

                index = close + 1;
            }
        }
    }

    return -1;
};
