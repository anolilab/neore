/** The body of a page a tool was asked to read, as text for the model. */
import { PAGE_MAX_BYTES, readHtmlPage } from "../../lib/html-page";
import { readCappedText } from "../../lib/read-body";

/** What the model is told beside a page whose end was not read. */
export const PAGE_CUT_NOTES = {
    size: "Only the start of this page was read: it is too long.",
    time: "Only the start of this page was read: it answered too slowly.",
} as const;

const HTML_TYPE_RE = /^(?:text\/html|application\/xhtml\+xml)$/u;
const XML_TYPE_RE = /[/+]xml$/u;
const TEXT_TYPE_RE = /^text\/|[/+](?:javascript|json|x-ndjson|x-yaml|yaml)$/u;
const WHITESPACE_RE = /\s+/gu;

interface ReadPage {
    description?: string;
    /** Set when the end of the page was not read. */
    note?: string;
    text: string;
    title?: string;
}

/**
 * Reads the answer to a request sent at `startedAt`; `timeoutMs` covers the request and the body together. Only HTML and XML are read as
 * markup: in a README or a source file `<script>` is a word, and what follows it is no script. `null` for an answer that is no text, and
 * for one that was cut before it said anything. `without`: the elements of a page to leave out.
 */
export const readPage = async (response: Response, startedAt: number, timeoutMs: number, without?: ReadonlyArray<string>): Promise<ReadPage | null> => {
    // An answer that names no type is taken for a page, as a browser would.
    const type = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase() || "text/html";
    const isXml = XML_TYPE_RE.test(type);
    const isMarkup = isXml || HTML_TYPE_RE.test(type);

    if (!isMarkup && !TEXT_TYPE_RE.test(type)) {
        await response.body?.cancel();

        return null;
    }

    const { cut, text: body } = await readCappedText(response, PAGE_MAX_BYTES, timeoutMs - (Date.now() - startedAt));
    const note = cut && PAGE_CUT_NOTES[cut];

    if (!isMarkup) {
        const text = body.replaceAll(WHITESPACE_RE, " ").trim();

        return cut && !text ? null : { ...(note && { note }), text };
    }

    const { meta, text, title } = readHtmlPage(body, { isXml, without });
    const description = meta.get("og:description") ?? meta.get("description");

    return cut && !text && !title && !description ? null : { ...(description && { description }), ...(note && { note }), text, ...(title && { title }) };
};
