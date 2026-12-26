/**
 * What an HTML page says, read in ONE forward pass. The page is a stranger's and can be cut anywhere: a pattern such as
 * `/<script[^>]*>[\s\S]*?<\/script>/g` leaves the script of a cut page in its text, and reads to the end again from every `<` of a page that
 * never closes one (25 s for 1 MiB of `<script>`).
 */

import { codeAt, endOfElement, endOfTag, isSpace, titleText, type UnclosedQuotes } from "./html-tag";

const noNote = (): void => {};

/** At most this much of a page someone else names is taken into memory. */
export const PAGE_MAX_BYTES = 1024 * 1024;

/** Their content is neither text nor markup. One that is never closed runs to the end of the page, as in a browser. */
const RAW_ELEMENTS: ReadonlySet<string> = new Set(["script", "style"]);
/** Their content is text, also where it looks like a tag: `<title>The <script> tag</title>`. */
const TEXT_ELEMENTS: ReadonlySet<string> = new Set(["textarea", "title", "xmp"]);
/** What stands inside follows the rules of XML: a tag that ends in `/>` is empty, and a CDATA section is text. */
const FOREIGN_ELEMENTS: ReadonlySet<string> = new Set(["math", "svg"]);

const CDATA_START = "<![CDATA[";
const CDATA_END = "]]>";
const CDATA_MARK_RE = /<!\[CDATA\[|\]\]>/gu;
const ATTRIBUTE_NAME_CHAR_RE = /[\w:-]/u;
const LETTER_RE = /[a-z]/iu;
const SPACE_CHAR_RE = /\s/u;
const WHITESPACE_RE = /\s+/gu;

/**
 * `name="value"` pairs of one tag, first occurrence wins. A hand-written,
 * single-pass scanner rather than a regex: an attribute regex over hostile
 * markup backtracks super-linearly, and this runs on arbitrary pages.
 */
const parseAttributes = (source: string): Map<string, string> => {
    const attributes = new Map<string, string>();
    const { length } = source;
    let index = 0;

    const skip = (test: (character: string) => boolean): void => {
        while (index < length && test(source.charAt(index))) {
            index += 1;
        }
    };

    while (index < length) {
        skip((character) => !ATTRIBUTE_NAME_CHAR_RE.test(character));

        const nameStart = index;

        skip((character) => ATTRIBUTE_NAME_CHAR_RE.test(character));

        const name = source.slice(nameStart, index).toLowerCase();

        skip((character) => SPACE_CHAR_RE.test(character));

        if (source.charAt(index) !== "=") {
            continue;
        }

        index += 1;
        skip((character) => SPACE_CHAR_RE.test(character));

        const quote = source.charAt(index);
        let value: string;

        if (quote === '"' || quote === "'") {
            const close = source.indexOf(quote, index + 1);
            const end = close === -1 ? length : close;

            value = source.slice(index + 1, end);
            index = end + 1;
        } else {
            const valueStart = index;

            skip((character) => !SPACE_CHAR_RE.test(character));
            value = source.slice(valueStart, index);
        }

        if (name && !attributes.has(name)) {
            attributes.set(name, value);
        }
    }

    return attributes;
};

/** Where the comment that starts at `open` is over, or -1. Browsers end one at `--!>` too. */
const endOfComment = (html: string, open: number): number => {
    const pattern = /--!?>/gu;

    // `<!-->` is a whole comment.
    pattern.lastIndex = open + 2;

    return pattern.test(html) ? pattern.lastIndex : -1;
};

interface HtmlPage {
    /** The attributes of each `<link>`. */
    links: Map<string, string>[];
    /** The `<meta>` tags that say something, by `property` or `name` in lower case. The first of a name wins. */
    meta: Map<string, string>;
    /** The visible text on one line, from `<body>` on when the page has one. */
    text: string;
    title?: string;
}

interface ReadHtmlOptions {
    /** The page is XML: XHTML, or a feed, whose CDATA sections hold the HTML of its entries. */
    isXml?: boolean;
    /** Elements left out of the text. One that is never closed loses only its tag: what follows can be the page itself. */
    without?: ReadonlyArray<string>;
}

/**
 * Reads a page, whole or cut. Left out of the text: comments, scripts, styles, frames, the elements named in `without`, and a tag, comment,
 * script or style the page ends in.
 */
export const readHtmlPage = (html: string, { isXml = false, without = [] }: ReadHtmlOptions = {}): HtmlPage => {
    // A quote with no closing quote in one tag must not end the read: once the page has shown one, every later tag ends at its first `>`.
    const quotes: UnclosedQuotes = { hasUnclosedQuote: false, hasUnquotedValues: true, note: noNote };
    // An element whose end tag the page does not have is looked for once.
    const neverClosed = new Set<string>();
    const links: Map<string, string>[] = [];
    const meta = new Map<string, string>();
    let parts: string[] = [];
    let foreignDepth = 0;
    let hasBody = false;
    let title: string | undefined;
    let index = 0;

    while (index < html.length) {
        const open = html.indexOf("<", index);

        if (open === -1) {
            parts.push(html.slice(index));
            break;
        }

        parts.push(html.slice(index, open));

        if (html.startsWith("<!--", open)) {
            const end = endOfComment(html, open);

            if (end === -1) {
                break;
            }

            parts.push(" ");
            index = end;
            continue;
        }

        if ((isXml || foreignDepth > 0) && html.startsWith(CDATA_START, open)) {
            const end = html.indexOf(CDATA_END, open);
            const content = html.slice(open + CDATA_START.length, end === -1 ? undefined : end);

            // Read as HTML, not as XML again: a section holds no section, so this goes one level deep.
            parts.push(isXml ? readHtmlPage(content, { without }).text : content);

            if (end === -1) {
                break;
            }

            index = end + CDATA_END.length;
            continue;
        }

        const next = html.charAt(open + 1);
        const isClosing = next === "/";

        if (!LETTER_RE.test(next) && !isClosing && next !== "!" && next !== "?") {
            // Text, such as `a < b`; at the very end, the start of a tag that was cut.
            parts.push(next === "" ? "" : "<");
            index = open + 1;
            continue;
        }

        const nameStart = open + (isClosing ? 2 : 1);
        let nameEnd = nameStart;

        while (nameEnd < html.length && !isSpace(codeAt(html, nameEnd)) && html.charAt(nameEnd) !== "/" && html.charAt(nameEnd) !== ">") {
            nameEnd += 1;
        }

        const close = endOfTag(html, nameEnd, quotes);

        if (close === -1) {
            break;
        }

        const name = html.slice(nameStart, nameEnd).toLowerCase();
        const isForeign = FOREIGN_ELEMENTS.has(name);

        index = close + 1;
        parts.push(" ");

        if (isClosing) {
            foreignDepth = Math.max(0, foreignDepth - (isForeign ? 1 : 0));
            continue;
        }

        const isEmpty = (isXml || isForeign || foreignDepth > 0) && html.charAt(close - 1) === "/";

        if (isForeign && !isEmpty) {
            foreignDepth += 1;
        } else if (name === "meta") {
            const attributes = parseAttributes(html.slice(nameEnd, close));
            const key = (attributes.get("property") ?? attributes.get("name"))?.toLowerCase();
            const content = attributes.get("content")?.trim();

            if (key && content && !meta.has(key)) {
                meta.set(key, content);
            }
        } else if (name === "link") {
            links.push(parseAttributes(html.slice(nameEnd, close)));
        } else if (name === "body" && !hasBody) {
            hasBody = true;
            parts = [];
        } else if (!isEmpty && !neverClosed.has(name)) {
            const isText = TEXT_ELEMENTS.has(name) && !isXml && foreignDepth === 0;
            const isDropped = RAW_ELEMENTS.has(name) || name === "iframe" || without.includes(name);
            const isTitle = name === "title" && title === undefined;

            if (!isText && !isDropped && !isTitle) {
                continue;
            }

            const end = endOfElement(html, name, index, noNote);

            if (!end) {
                if (RAW_ELEMENTS.has(name)) {
                    break;
                }

                neverClosed.add(name);
                continue;
            }

            const content = html.slice(index, end.start);

            if (isTitle) {
                title = titleText(content.replaceAll(CDATA_MARK_RE, ""));
            }

            if (isText) {
                parts.push(content);
            }

            if (isText || isDropped) {
                index = end.start;
            }
        }
    }

    return { links, meta, text: parts.join("").replaceAll(WHITESPACE_RE, " ").trim(), ...(title && { title }) };
};
