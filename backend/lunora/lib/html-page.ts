/**
 * What an HTML page says, read in ONE forward pass. The page is a stranger's and can be cut anywhere: a pattern such as
 * `/<script[^>]*>[\s\S]*?<\/script>/g` leaves the script of a cut page in its text, and reads to the end again from every `<` of a page that
 * never closes one (25 s for 1 MiB of `<script>`).
 */

import { codeAt, endOfComment, endOfElement, endOfTag, isSpace, titleText, type UnclosedQuotes } from "./html-tag";

const noNote = (): void => {};

/** Their content is neither text nor markup. One that is never closed runs to the end of the page, as in a browser. */
const RAW_ELEMENTS: ReadonlySet<string> = new Set(["script", "style"]);

const ATTRIBUTE_NAME_CHAR_RE = /[\w:-]/u;
const LETTER_RE = /[a-z]/iu;
const SPACE_CHAR_RE = /\s/u;
const WHITESPACE_RE = /\s+/gu;

/**
 * `name="value"` pairs of one tag, first occurrence wins. A hand-written,
 * single-pass scanner rather than a regex: an attribute regex over hostile
 * markup backtracks super-linearly, and this runs on arbitrary pages.
 */
export const parseAttributes = (source: string): Map<string, string> => {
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

interface HtmlPage {
    description?: string;
    /** The visible text on one line, from `<body>` on when the page has one. */
    text: string;
    title?: string;
}

/**
 * Reads a page, whole or cut. Left out of the text: comments, scripts, styles and the elements named in `without`, and a tag, comment, script
 * or style the page ends in. One of `without` that is never closed loses only its tag: what follows can be the page itself.
 */
export const readHtmlPage = (html: string, without: ReadonlyArray<string> = []): HtmlPage => {
    // A quote with no closing quote in one tag must not end the read: once the page has shown one, every later tag ends at its first `>`.
    const unclosedQuotes: UnclosedQuotes = { hasUnclosedQuote: false, note: noNote };
    // An element whose end tag the page does not have is looked for once.
    const neverClosed = new Set<string>();
    const meta = new Map<string, string>();
    let parts: string[] = [];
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
            const end = endOfComment(html, open, noNote);

            if (end === -1) {
                break;
            }

            parts.push(" ");
            index = end + 3;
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

        const close = endOfTag(html, nameEnd, unclosedQuotes);

        if (close === -1) {
            break;
        }

        index = close + 1;

        if (isClosing) {
            parts.push(" ");
            continue;
        }

        const name = html.slice(nameStart, nameEnd).toLowerCase();

        if ((RAW_ELEMENTS.has(name) || without.includes(name)) && !neverClosed.has(name)) {
            const end = endOfElement(html, name, index, noNote);

            if (end) {
                // Its end tag is read next, as any other.
                index = end.start;
                continue;
            }

            if (RAW_ELEMENTS.has(name)) {
                break;
            }

            neverClosed.add(name);
        }

        if (name === "title" && title === undefined && !neverClosed.has(name)) {
            const end = endOfElement(html, name, index, noNote);

            if (end) {
                title = titleText(html.slice(index, end.start));
            } else {
                neverClosed.add(name);
            }
        } else if (name === "meta") {
            const attributes = parseAttributes(html.slice(nameEnd, close));
            const key = (attributes.get("property") ?? attributes.get("name"))?.toLowerCase();
            const content = attributes.get("content");

            if (key && content && !meta.has(key)) {
                meta.set(key, content);
            }
        } else if (name === "body" && !hasBody) {
            hasBody = true;
            parts = [];
        }

        parts.push(" ");
    }

    const description = meta.get("og:description") ?? meta.get("description");

    return { ...(description && { description }), text: parts.join("").replaceAll(WHITESPACE_RE, " ").trim(), ...(title && { title }) };
};
