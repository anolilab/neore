/**
 * Where an HTML start or end tag ends, for the readers of a page that is a stranger's (the text of a fetched page, the page watcher).
 * A tag runs to its first `>` outside a quoted attribute value, so `<a title="1 > 0">` is one tag.
 */

export const codeAt = (text: string, index: number): number => text.codePointAt(index) ?? 0;
export const isSpace = (code: number): boolean => code === 32 || (code >= 9 && code <= 13);

/**
 * What a reader that goes on past a quote with no end keeps from one tag to the next. A closing quote that is missing from the rest of the
 * page is missing for every later tag too, so it is looked for once per quote character, not once per tag.
 */
export interface UnclosedQuotes {
    /** The quote characters that have no closing quote left in the page. */
    missing: Set<string>;
    /** Told how many characters a search looked at, for the readers that count their work. */
    note: (characters: number) => void;
}

/**
 * The index of the `>` that ends the tag whose name ends at `from`, or -1 when the page ends first. A quote counts as opening a value only
 * right after an `=` (and the white space after it).
 *
 * A quote with no closing quote ends the search (-1) unless `unclosed` is given; with it, the tag ends at the first `>` after `from`, as it
 * would had the quote been text.
 */
export const endOfTag = (html: string, from: number, unclosed?: UnclosedQuotes): number => {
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
                const isKnownMissing = unclosed?.missing.has(quote) === true;
                const close = isKnownMissing ? -1 : html.indexOf(quote, index + 1);

                if (!isKnownMissing) {
                    unclosed?.note((close === -1 ? html.length : close) - index);
                }

                if (close === -1) {
                    if (!unclosed) {
                        return -1;
                    }

                    unclosed.missing.add(quote);

                    const end = html.indexOf(">", from);

                    unclosed.note((end === -1 ? html.length : end) - from);

                    return end;
                }

                index = close + 1;
            }
        }
    }

    return -1;
};
