export const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** Text files the chat previews by name (`TEXT_PREVIEW_EXTENSIONS` in `@neore/ui`; the web adapter's test holds the two together). */
const TEXT_PREVIEW_SUFFIXES = [".jsonl", ".ndjson", ".mermaid", ".mmd", ".csv", ".tsv"] as const;

/**
 * Extension to upload type, in order; the first match wins and the browser's
 * own type is ignored. Browsers leave `file.type` empty for some extensions
 * (`.md` on most systems) and name others by a type the chat does not treat as
 * its own (`application/x-ndjson`, a Mermaid type), so these are sent as a type
 * the allowlist has, sniffed as text, and previewed by file name. `.csv` and
 * `.tsv` are sent as `text/plain` as well, though the allowlist now names their
 * own types: a Windows browser reports a `.csv` as Excel, and the chat previews
 * them by name. The Office, OpenDocument, RTF and EPUB extensions are named so a
 * browser that reports no type for them still sends the one the server takes.
 */
const EXTENSION_TYPES: ReadonlyArray<readonly [extension: string, type: string]> = [
    ...TEXT_PREVIEW_SUFFIXES.map((extension) => [extension, "text/plain"] as const),
    [".md", "text/markdown"],
    [".markdown", "text/markdown"],
    [".txt", "text/plain"],
    [".docx", DOCX_TYPE],
    [".doc", "application/msword"],
    [".xls", "application/vnd.ms-excel"],
    [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    [".ppt", "application/vnd.ms-powerpoint"],
    [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    [".odt", "application/vnd.oasis.opendocument.text"],
    [".ods", "application/vnd.oasis.opendocument.spreadsheet"],
    [".odp", "application/vnd.oasis.opendocument.presentation"],
    [".rtf", "application/rtf"],
    [".epub", "application/epub+zip"],
];

const BINARY_DOCUMENT_TYPES = new Set([
    "application/msword",
    "application/epub+zip",
    "application/pdf",
    "application/rtf",
    "application/vnd.ms-excel",
    "application/vnd.ms-powerpoint",
    "application/vnd.oasis.opendocument.presentation",
    "application/vnd.oasis.opendocument.spreadsheet",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/zip",
    DOCX_TYPE,
]);

/** A browser type whose bytes are binary, which a file extension must not turn into text. */
const BINARY_MEDIA_RE = /^(?:image|video|audio)\//u;
const DELIMITED_NAME_RE = /\.(?:csv|tsv)$/iu;

const isKnownBinaryType = (type: string): boolean => BINARY_MEDIA_RE.test(type) || BINARY_DOCUMENT_TYPES.has(type);

/**
 * The type an attachment is uploaded — and checked — as: by extension where
 * {@link EXTENSION_TYPES} knows it, otherwise the browser's own type. Anything
 * still unknown is `application/octet-stream`, which the backend refuses with a
 * readable error.
 */
export const attachmentContentType = (file: { name: string; type: string }): string => {
    // Windows reports a .csv or .tsv as Excel. A real spreadsheet fails the server's NUL-byte check, so the name decides here.
    if (file.type === "application/vnd.ms-excel" && DELIMITED_NAME_RE.test(file.name)) {
        return "text/plain";
    }

    // A declared binary type is kept whatever the name says, so a renamed PDF is not read as text.
    if (isKnownBinaryType(file.type)) {
        return file.type;
    }

    const name = file.name.toLowerCase();

    return EXTENSION_TYPES.find(([extension]) => name.endsWith(extension))?.[1] || file.type || "application/octet-stream";
};
