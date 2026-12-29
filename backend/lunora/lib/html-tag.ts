/**
 * Where an HTML start or end tag ends, for the readers of a page that is a stranger's (the text of a fetched page, the page watcher).
 * A tag runs to its first `>` outside a quoted attribute value, so `<a title="1 > 0">` is one tag.
 */

export const codeAt = (text: string, index: number): number => text.codePointAt(index) ?? 0;
export const isSpace = (code: number): boolean => code === 32 || (code >= 9 && code <= 13);

const END_NAME_STOP_RE = /[\s/>]/u;
const TITLE_SPACE_RE = /\s+/gu;
const NUMERIC_ENTITY_RE = /&#(\d+);/g;
const HEX_ENTITY_RE = /&#x([\da-f]+);/gi;
const NAMED_ENTITY_RE = /&(amp|lt|gt|quot|apos|nbsp|#39);/g;
const NAMED_ENTITIES: Record<string, string> = { "#39": "'", amp: "&", apos: "'", gt: ">", lt: "<", nbsp: " ", quot: '"' };
const MAX_CODE_POINT = 0x10_ff_ff;

/** The character a numeric entity names; one past the last code point is no character, and `String.fromCodePoint` throws on it. */
const fromCode = (entity: string, code: number): string => (code <= MAX_CODE_POINT ? String.fromCodePoint(code) : entity);

export const decodeEntities = (text: string): string =>
    text
        .replaceAll(NUMERIC_ENTITY_RE, (entity, code: string) => fromCode(entity, Number(code)))
        .replaceAll(HEX_ENTITY_RE, (entity, code: string) => fromCode(entity, Number.parseInt(code, 16)))
        .replaceAll(NAMED_ENTITY_RE, (_, name: string) => NAMED_ENTITIES[name] ?? "");

/** The text of a `<title>` on one line, entities decoded; undefined when it is empty. */
export const titleText = (raw: string): string | undefined => decodeEntities(raw).replaceAll(TITLE_SPACE_RE, " ").trim() || undefined;

/**
 * Where a comment that opens at `open` ends: the index of its `-->`, or -1. `<!--` is four characters, so `<!-->` is not closed by itself.
 */
export const endOfComment = (html: string, open: number, note: (characters: number) => void): number => {
    const end = html.indexOf("-->", open + 4);

    note((end === -1 ? html.length : end) - open);

    return end;
};

/**
 * The end tag that closes an element opened before `from`: where it starts and the index just past its `>`; undefined when the page has none
 * (or ends inside it). An end tag is `</name` followed by white space, `/` or `>`, the name matched without regard to case, as a browser reads
 * it. A reader that finds none should not ask again for that name.
 */
export const endOfElement = (html: string, name: string, from: number, note: (characters: number) => void): { end: number; start: number } | undefined => {
    let close = html.indexOf("</", from);

    while (close !== -1) {
        const nameEnd = close + 2 + name.length;

        if (html.slice(close + 2, nameEnd).toLowerCase() === name && END_NAME_STOP_RE.test(html.charAt(nameEnd))) {
            const greater = html.indexOf(">", nameEnd);

            note((greater === -1 ? html.length : greater) - from);

            return greater === -1 ? undefined : { end: greater + 1, start: close };
        }

        close = html.indexOf("</", close + 2);
    }

    note(html.length - from);

    return undefined;
};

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
    /**
     * Read a quote inside an unquoted value (`href=/s?q="a`) as part of it, as a browser does, and not as the start of a quoted one. Left out by
     * the readers a page watcher compares with: the text of a page nobody edited would change.
     */
    hasUnquotedValues?: boolean;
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
            } else if (unclosed?.hasUnquotedValues) {
                while (index < html.length && !isSpace(codeAt(html, index)) && codeAt(html, index) !== 62) {
                    index += 1;
                }
            }
        }
    }

    return -1;
};
