// Supported MIME types for images (used in UPLOAD_ALLOWED_MIME)
export const SUPPORTED_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/svg+xml", "image/webp", "image/bmp", "image/x-icon"] as const;

// Supported MIME types for text files
export const SUPPORTED_TEXT_MIME_TYPES = [
    "text/plain",
    "text/markdown",
    "text/html",
    "text/css",
    "text/javascript",
    "text/xml",
    "text/yaml",
    "application/json",
    "application/javascript",
    "application/typescript",
    "application/pdf",
] as const;

// All supported MIME types for uploads (combines images, text, and additional document types).
// The one list: the server checks every upload against it, and the web picker, the knowledge dropzone and the phone derive theirs from it.
// ZIP is not on it: an archive is not a document a person attaches.
export const UPLOAD_ALLOWED_MIME = [
    // Images
    ...SUPPORTED_IMAGE_MIME_TYPES,

    // Documents
    ...SUPPORTED_TEXT_MIME_TYPES,

    // Microsoft Office
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",

    // OpenDocument
    "application/vnd.oasis.opendocument.text",
    "application/vnd.oasis.opendocument.spreadsheet",
    "application/vnd.oasis.opendocument.presentation",

    // Rich text, e-books and delimited text
    "application/rtf",
    "application/epub+zip",
    "text/csv",
    "text/tab-separated-values",

    // Other common formats
    "application/xml",
] as const;

/**
 * The documents the knowledge base can read (`knowledge/documents-shared.ts#isAcceptedDocumentType`), as the server's own types: the knowledge
 * dropzone offers these and nothing else. A type here must be on {@link UPLOAD_ALLOWED_MIME}, or the file is refused after it was picked;
 * `satisfies` holds that at compile time.
 */
export const KNOWLEDGE_DOCUMENT_MIME_TYPES = [
    "application/epub+zip",
    "application/json",
    "application/msword",
    "application/pdf",
    "application/rtf",
    "application/vnd.ms-excel",
    "application/vnd.ms-powerpoint",
    "application/vnd.oasis.opendocument.presentation",
    "application/vnd.oasis.opendocument.spreadsheet",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "text/csv",
    "text/markdown",
    "text/plain",
    "text/tab-separated-values",
] as const satisfies ReadonlyArray<(typeof UPLOAD_ALLOWED_MIME)[number]>;

// File size limits
export const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB
