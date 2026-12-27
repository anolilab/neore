/**
 * Turning a knowledge source into text: an uploaded or stored document, or a
 * web page by URL. The network and the parser are injected, so every path is
 * tested without either (`sources.test.ts`); `ingest.ts` wires the real ones.
 *
 * URL fetches go through the SSRF guard (`isSafeUrl`, the tools'
 * `fetchWithTimeout`) and follow redirects by hand, re-checking every hop — a
 * public URL that redirects to `169.254.169.254` is refused at the hop, not
 * fetched. When the Browser Rendering worker is configured it renders the page
 * first (JavaScript-built pages have no text in their HTML); it validates the
 * URL on its own side as well.
 */
import { LunoraError } from "lunorash/server";

import { endOfTag, type UnclosedQuotes } from "../lib/html-tag";

/** Largest body read from a URL. Pages are far smaller; a PDF link may not be. */
export const MAX_URL_BYTES = 10 * 1024 * 1024;
export const MAX_URL_LENGTH = 2048;
const MAX_REDIRECTS = 5;

/** MIME types read directly as UTF-8 text. */
const TEXT_MIME_TYPES = new Set([
    "application/json",
    "application/xml",
    "application/yaml",
    "text/csv",
    "text/javascript",
    "text/markdown",
    "text/plain",
    "text/tab-separated-values",
    "text/x-c",
    "text/x-java",
    "text/x-python",
    "text/x-typescript",
    "text/xml",
    "text/yaml",
]);

const HTML_MIME_TYPES = new Set(["application/xhtml+xml", "text/html"]);

export const baseMimeType = (mimeType: string): string => mimeType.split(";", 1)[0]!.trim().toLowerCase();

export const isHtmlMimeType = (mimeType: string): boolean => HTML_MIME_TYPES.has(baseMimeType(mimeType));

/** Text that is not HTML: read as is. */
export const isPlainTextMimeType = (mimeType: string): boolean => {
    const base = baseMimeType(mimeType);

    return !isHtmlMimeType(base) && (TEXT_MIME_TYPES.has(base) || base.startsWith("text/"));
};

/** Text read as it is, with no parser in between. Markdown is the exception: read the same way, but its headings are structure. */
export const isRawText = (mimeType: string): boolean => isPlainTextMimeType(mimeType) && baseMimeType(mimeType) !== "text/markdown";

const MARKDOWN_FILE_NAME_RE = /\.md$/iu;

const PPTX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

/** Formats the parser answers with pages (`pages` in its Markdown response): PDFs, and slide decks (one page per slide). */
export const isPagedMimeType = (mimeType: string): boolean => {
    const base = baseMimeType(mimeType);

    return base === "application/pdf" || base === PPTX_MIME_TYPE;
};

/**
 * Whether text from this file has Markdown structure, so its `#` lines are
 * headings. Parser output and HTML do (the parser and `htmlToText` write them);
 * raw text does not, except a `.md` file. A slide deck is the parser's exception:
 * its text is plain, so a slide that starts with `# ` is not a heading.
 * `name` is a file name or URL path.
 */
export const hasMarkdownStructure = (name: string, mimeType: string): boolean =>
    baseMimeType(mimeType) !== PPTX_MIME_TYPE && (!isRawText(mimeType) || MARKDOWN_FILE_NAME_RE.test(name));

// ─── HTML ────────────────────────────────────────────────────────────────────

const DROPPED_ELEMENTS: ReadonlySet<string> = new Set(["head", "iframe", "noscript", "script", "style", "svg", "template"]);
const BLOCK_ENDS: ReadonlySet<string> = new Set([
    "article",
    "blockquote",
    "dd",
    "div",
    "dl",
    "dt",
    "footer",
    "header",
    "ol",
    "p",
    "pre",
    "section",
    "table",
    "tr",
    "ul",
]);
const CELL_ENDS: ReadonlySet<string> = new Set(["td", "th"]);
const HEADING_NAME_RE = /^h([1-6])$/u;
const WORD_CHAR_RE = /\w/u;
const TAG_START_RE = /[a-z/!?]/iu;
const SPACES_THEN_CLOSE_RE = /\s*>/uy;
const ONLY_SPACES_RE = /^\s*$/u;
const BREAK_REST_RE = /^\s*\/?$/u;
const TITLE_OPEN_RE = /<title\b/i;
const TITLE_CLOSE_RE = /<\/title>/giu;
const NUMERIC_ENTITY_RE = /&#(\d+);/g;
const HEX_ENTITY_RE = /&#x([\da-f]+);/gi;
const NAMED_ENTITY_RE = /&(amp|lt|gt|quot|apos|nbsp|#39);/g;
const INLINE_SPACE_RE = /[ \t\f\v\u{A0}]+/gu;
const MANY_NEWLINES_RE = /\n{3,}/g;

const NAMED_ENTITIES: Record<string, string> = { "#39": "'", amp: "&", apos: "'", gt: ">", lt: "<", nbsp: " ", quot: '"' };

/** How much of a page a reader looked at, in characters. The tests read it to hold the work to a multiple of the page; production passes none. */
export interface ReadStats {
    read: number;
}

/** Adds what a reader looked at to `stats`; with none, counts nothing. */
const counter =
    (stats: ReadStats | undefined) =>
    (characters: number): void => {
        if (stats) {
            stats.read += characters;
        }
    };

const MAX_CODE_POINT = 0x10_ff_ff;

/** The character a numeric entity names; one past the last code point is no character, and `String.fromCodePoint` throws on it. */
const fromCode = (entity: string, code: number): string => (code <= MAX_CODE_POINT ? String.fromCodePoint(code) : entity);

const decodeEntities = (text: string): string =>
    text
        .replaceAll(NUMERIC_ENTITY_RE, (entity, code: string) => fromCode(entity, Number(code)))
        .replaceAll(HEX_ENTITY_RE, (entity, code: string) => fromCode(entity, Number.parseInt(code, 16)))
        .replaceAll(NAMED_ENTITY_RE, (_, name: string) => NAMED_ENTITIES[name] ?? "");

/**
 * The index just past the end tag of `name` that closes an element opened before `from`, or -1 when the page has none. An end tag is
 * `</name`, any spaces, `>`; the name is matched without regard to case.
 */
const endOfElement = (html: string, name: string, from: number, note: (characters: number) => void): number => {
    let close = html.indexOf("</", from);

    while (close !== -1) {
        const nameEnd = close + 2 + name.length;

        SPACES_THEN_CLOSE_RE.lastIndex = nameEnd;

        if (html.slice(close + 2, nameEnd).toLowerCase() === name && SPACES_THEN_CLOSE_RE.test(html)) {
            note(SPACES_THEN_CLOSE_RE.lastIndex - from);

            return SPACES_THEN_CLOSE_RE.lastIndex;
        }

        close = html.indexOf("</", close + 2);
    }

    note(html.length - from);

    return -1;
};

/**
 * HTML → readable text with its paragraph structure, for when no parser is
 * configured. Blank lines between blocks matter: the chunker splits on them.
 *
 * One forward pass over a stranger's page, up to {@link MAX_URL_BYTES}. A tag runs from its `<` to the first `>` outside a quoted
 * attribute value (`endOfTag`). A comment or an element whose end the page never has is looked for once, because nothing after it can
 * close it; so is a quote with no end, after which every tag ends at its first `>`. A `<` with no `>` left ends the search. A pattern per
 * construct would read to the end of the page again from every opener that stays open.
 */
export const htmlToText = (html: string, stats?: ReadStats): string => {
    const parts: string[] = [];
    const note = counter(stats);
    const neverClosed = new Set<string>();
    const unclosedQuotes: UnclosedQuotes = { hasUnclosedQuote: false, note };
    let hasCommentEnd = true;
    let copied = 0;
    let at = 0;

    const replace = (from: number, to: number, text: string): void => {
        parts.push(html.slice(copied, from), text);
        copied = to;
        at = to;
    };

    for (let open = html.indexOf("<", at); open !== -1; open = html.indexOf("<", at)) {
        note(open - at);

        // As a browser reads it, a `<` opens a tag only before a letter, `/`, `!` or `?`: `a <3 b` and `x < y` are text, and the scan goes on
        // right after the `<`.
        if (!TAG_START_RE.test(html.charAt(open + 1))) {
            note(1);
            at = open + 1;
            continue;
        }

        if (hasCommentEnd && html.startsWith("<!--", open)) {
            const end = html.indexOf("-->", open + 4);

            note((end === -1 ? html.length : end) - open);

            if (end !== -1) {
                replace(open, end + 3, "");
                continue;
            }

            hasCommentEnd = false;
        }

        const closing = html.charAt(open + 1) === "/";
        const nameStart = open + (closing ? 2 : 1);
        let nameEnd = nameStart;

        while (nameEnd < html.length && WORD_CHAR_RE.test(html.charAt(nameEnd))) {
            nameEnd += 1;
        }

        // A tag ends at the first `>` outside a quoted attribute value; a quote with no end left in the page is looked for once.
        const close = endOfTag(html, nameEnd, unclosedQuotes);

        note((close === -1 ? html.length : close) - open);

        if (close === -1) {
            break;
        }

        const name = html.slice(nameStart, nameEnd).toLowerCase();
        const rest = html.slice(nameEnd, close);
        const level = !closing && HEADING_NAME_RE.exec(name)?.[1];
        let text = "";

        if (!closing && DROPPED_ELEMENTS.has(name) && !neverClosed.has(name)) {
            const end = endOfElement(html, name, close + 1, note);

            if (end !== -1) {
                replace(open, end, "");
                continue;
            }

            neverClosed.add(name);
        } else if (level) {
            text = `\n\n${"#".repeat(Number(level))} `;
        } else if (!closing && name === "li") {
            text = "\n- ";
        } else if (!closing && name === "br" && BREAK_REST_RE.test(rest)) {
            text = "\n";
        } else if (closing && ONLY_SPACES_RE.test(rest)) {
            text = CELL_ENDS.has(name) ? " | " : "";

            if (BLOCK_ENDS.has(name) || HEADING_NAME_RE.test(name)) {
                text = "\n\n";
            }
        }

        replace(open, close + 1, text);
    }

    note(html.length - at);
    parts.push(html.slice(copied));

    return decodeEntities(parts.join(""))
        .split("\n")
        .map((line) => line.replaceAll(INLINE_SPACE_RE, " ").trim())
        .join("\n")
        .replaceAll(MANY_NEWLINES_RE, "\n\n")
        .trim();
};

export const htmlTitle = (html: string, stats?: ReadStats): string | undefined => {
    const note = counter(stats);
    const open = TITLE_OPEN_RE.exec(html);
    const tagEnd = open ? endOfTag(html, open.index + open[0].length, { hasUnclosedQuote: false, note }) : -1;

    TITLE_CLOSE_RE.lastIndex = tagEnd + 1;

    const close = tagEnd === -1 ? null : TITLE_CLOSE_RE.exec(html);

    note(close ? close.index : html.length);

    const title = close ? html.slice(tagEnd + 1, close.index) : undefined;

    return title ? decodeEntities(title).replaceAll(INLINE_SPACE_RE, " ").trim() || undefined : undefined;
};

// ─── Documents ───────────────────────────────────────────────────────────────

/** Extracts text from a binary document (the document-parser Worker); absent when it is not configured. */
export type ParseDocument = (bytes: ArrayBuffer, mimeType: string) => Promise<string>;

/**
 * A document's text: plain text as is, HTML through the parser when there is
 * one (it keeps tables and structure) or {@link htmlToText}, anything else
 * through the parser.
 */
export const documentToText = async (bytes: ArrayBuffer, mimeType: string, parse: ParseDocument | undefined): Promise<string> => {
    if (isPlainTextMimeType(mimeType)) {
        return new TextDecoder().decode(bytes);
    }

    if (isHtmlMimeType(mimeType)) {
        if (parse) {
            try {
                return await parse(bytes, "text/html");
            } catch {
                // The fallback below is always available for HTML.
            }
        }

        return htmlToText(new TextDecoder().decode(bytes));
    }

    if (!parse) {
        throw new LunoraError("UNPROCESSABLE", `Cannot read ${baseMimeType(mimeType)} files: the document parser is not configured`);
    }

    return await parse(bytes, baseMimeType(mimeType));
};

// ─── URLs ────────────────────────────────────────────────────────────────────

export interface UrlFetchDependencies {
    /** Deadline for reading the BODY once headers arrived; defaults to {@link URL_BODY_READ_TIMEOUT_MS}. */
    bodyTimeoutMs?: number;
    /** The SSRF-guarded fetch (`fetchWithTimeout`): refuses unsafe URLs, never follows redirects itself. */
    fetch: (url: string, init: RequestInit) => Promise<Response>;
    isSafeUrl: (url: string) => boolean;
    parse?: ParseDocument;
    /** Browser Rendering: the page's text after JavaScript ran. Absent when the worker is not configured. */
    render?: (url: string) => Promise<{ content: string; title?: string }>;
}

/**
 * How long a page's body may take to arrive. `fetchWithTimeout`'s deadline ends
 * at the headers, so without this a server sending 1 byte/s up to the size cap
 * held the ingest action until the platform's 15-minute limit — and a user
 * adding URLs could fill their scheduler lanes with such reads.
 */
export const URL_BODY_READ_TIMEOUT_MS = 60_000;

export interface FetchedDocument {
    mimeType: string;
    text: string;
    title?: string;
    /** Where the content came from after redirects. */
    url: string;
}

/** A URL a user may add: public http(s), not too long. Throws BAD_REQUEST otherwise. */
export const normalizeIngestUrl = (raw: string, isSafeUrl: (url: string) => boolean): string => {
    const trimmed = raw.trim();
    let parsed: URL;

    try {
        parsed = new URL(trimmed);
    } catch {
        throw new LunoraError("BAD_REQUEST", "Not a valid URL");
    }

    parsed.hash = "";

    const url = parsed.href;

    if (url.length > MAX_URL_LENGTH || !isSafeUrl(url)) {
        throw new LunoraError("BAD_REQUEST", "Only public http(s) URLs can be added");
    }

    return url;
};

/**
 * The body, refusing (and cancelling) anything over {@link MAX_URL_BYTES} or
 * slower than `timeoutMs` in total.
 */
const readCapped = async (response: Response, timeoutMs: number): Promise<ArrayBuffer> => {
    const declared = Number(response.headers.get("content-length") ?? "0");

    if (declared > MAX_URL_BYTES) {
        await response.body?.cancel();

        throw new LunoraError("PAYLOAD_TOO_LARGE", `The page is larger than ${String(MAX_URL_BYTES / 1024 / 1024)} MB`);
    }

    if (!response.body) {
        return await response.arrayBuffer();
    }

    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
        timer = setTimeout(resolve, timeoutMs, "timeout");
    });

    try {
        for (;;) {
            const chunk = await Promise.race([reader.read(), deadline]);

            if (chunk === "timeout") {
                // Not awaited: a stalled source may never settle the cancel either.
                reader.cancel().catch(() => undefined);

                throw new LunoraError("UNPROCESSABLE", `The page took longer than ${String(timeoutMs / 1000)}s to download`);
            }

            if (chunk.done) {
                break;
            }

            total += chunk.value.byteLength;

            if (total > MAX_URL_BYTES) {
                await reader.cancel();

                throw new LunoraError("PAYLOAD_TOO_LARGE", `The page is larger than ${String(MAX_URL_BYTES / 1024 / 1024)} MB`);
            }

            parts.push(chunk.value);
        }
    } finally {
        clearTimeout(timer);
    }

    const bytes = new Uint8Array(total);
    let offset = 0;

    for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
    }

    return bytes.buffer;
};

/** GET with redirects followed by hand, every hop re-checked. */
const fetchFollowingRedirects = async (url: string, dependencies: UrlFetchDependencies): Promise<{ response: Response; url: string }> => {
    let current = url;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        if (!dependencies.isSafeUrl(current)) {
            throw new LunoraError("BAD_REQUEST", "The URL redirects to an address that cannot be fetched");
        }

        const response = await dependencies.fetch(current, {
            headers: {
                Accept: "text/html,application/xhtml+xml,text/plain,text/markdown,application/pdf;q=0.9,*/*;q=0.5",
                "User-Agent": "Mozilla/5.0 (compatible; NeoreBot/1.0; +knowledge-import)",
            },
            method: "GET",
            redirect: "manual",
        });

        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get("location");

            await response.body?.cancel();

            if (!location) {
                throw new LunoraError("UNPROCESSABLE", `Redirect (${String(response.status)}) without a location`);
            }

            current = new URL(location, current).href;
            continue;
        }

        return { response, url: current };
    }

    throw new LunoraError("UNPROCESSABLE", "Too many redirects");
};

/**
 * A web page (or a document behind a URL) as text. The renderer goes first
 * when there is one; its failure falls back to a plain fetch.
 */
export const fetchUrlDocument = async (url: string, dependencies: UrlFetchDependencies): Promise<FetchedDocument> => {
    if (!dependencies.isSafeUrl(url)) {
        throw new LunoraError("BAD_REQUEST", "Only public http(s) URLs can be added");
    }

    if (dependencies.render) {
        try {
            const rendered = await dependencies.render(url);

            if (rendered.content.trim()) {
                // The renderer returns the page's text content, not its markup or Markdown.
                return { mimeType: "text/plain", text: rendered.content.trim(), title: rendered.title, url };
            }
        } catch {
            // Fall back to fetching the HTML directly.
        }
    }

    const { response, url: finalUrl } = await fetchFollowingRedirects(url, dependencies);

    if (!response.ok) {
        await response.body?.cancel();

        throw new LunoraError("UNPROCESSABLE", `The page answered ${String(response.status)} ${response.statusText}`.trim());
    }

    const mimeType = baseMimeType(response.headers.get("content-type") ?? "text/html") || "text/html";
    const bytes = await readCapped(response, dependencies.bodyTimeoutMs ?? URL_BODY_READ_TIMEOUT_MS);
    const extracted = await documentToText(bytes, mimeType, dependencies.parse);
    const text = extracted.trim();

    if (!text) {
        throw new LunoraError("UNPROCESSABLE", "The page has no readable text");
    }

    return { mimeType, text, title: isHtmlMimeType(mimeType) ? htmlTitle(new TextDecoder().decode(bytes)) : undefined, url: finalUrl };
};
