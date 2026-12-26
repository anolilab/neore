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

// Only these models currently support file inputs. Update as new ones roll out.
export const FILE_UPLOAD_MODELS = [
    // Anthropic models
    "claude-3-5-sonnet-20241022",
    "claude-3-7-sonnet-20250219",
    "claude-3-7-sonnet-reasoning",
    "claude-4-opus",
    "claude-4-sonnet",
    "claude-4-sonnet-reasoning",

    // OpenAI models
    "gpt-4o",
    "gpt-4o-mini",
    "o4-mini",
    "o3",
    "o3-pro",
    "gpt-4.1",
    "gpt-4.1-mini",
    "gpt-4.1-nano",
    "gpt-4.5",
    "gpt-5",
    "gpt-5-mini",
    "gpt-5-nano",

    "glm-4.5v",

    // Google models
    "gemini-2.0-flash",
    "gemini-2.0-flash-lite",
    "gemini-2.5-flash",
    "gemini-2.5-flash-thinking",
    "gemini-2.5-flash-lite",
    "gemini-2.5-flash-lite-thinking",
    "gemini-2.5-pro",

    // Meta models
    "meta-llama/llama-4-maverick:free",
    "meta-llama/llama-4-scout:free",

    // Mistral models
    "pixtral-large-latest",

    // Grok models
    "grok-3",
    "grok-3-mini",
    "x-ai/grok-4-fast-thinking",
    "x-ai/grok-4-fast",
] as const;
