/**
 * The largest request body each session route reads, in bytes; past it the answer is
 * 413. The gateway's own cap (`MAX_FORWARDED_BODY_BYTES`, `routes/v1/chat.ts`)
 * stays at or above every one of these. Kept import-free: `http.ts` reads them at
 * startup, ahead of the handler modules.
 */

const MEBIBYTE = 1024 * 1024;

/**
 * `/chat/start` and `/chat/media`. The large part is `referenceImages`: four
 * (`REFERENCE_MEDIA_CAPS.images`), and a canvas-edited image document is sent as
 * its `data:` URL, up to `MAX_LENGTH.document` (2,000,000 characters) each, 8 MB
 * together. Base64 is not escaped by JSON. The rest, at JSON's worst 6 bytes per
 * character: `prompt` 100,000 (the gateway's limit) is 600 KB, `negativePrompt`
 * the same (it has no limit of its own), `goal.text` 2,000 and
 * `customSystemPrompt` 4,000 are 36 KB, `pageContext` 256 KB, ids and settings a
 * few KB. Under 10 MB together. Attached files arrive as ids.
 */
export const MAX_CHAT_SEND_BODY_BYTES = 12 * MEBIBYTE;

/**
 * `/chat/edit`. The edit's parts have no limit in code. The web app sends text; the
 * saved message is one database row of at most 2 MB, which is 12 MB with every
 * character escaped.
 */
export const MAX_CHAT_EDIT_BODY_BYTES = 12 * MEBIBYTE;

/**
 * `/prompts/optimize`. `content` is a saved prompt, up to `MAX_LENGTH.document`
 * (2,000,000 characters), 12 MB escaped. `improvementInstructions` has no limit.
 */
export const MAX_SAVED_PROMPT_BODY_BYTES = 12 * MEBIBYTE;

/**
 * `/chat/improve-prompt`, `/chat/optimize-system-prompt` and `/chat/iterate-prompt`.
 * `prompt` is at most 100,000 characters at the gateway; `lastOptimizedPrompt` (the
 * web app stops at 20,000), `iterateInput` and `improvementInstructions` have no
 * limit in code. Two 100,000-character fields escaped are 1.2 MB.
 */
export const MAX_OPTIMIZER_BODY_BYTES = 4 * MEBIBYTE;

/**
 * `/voice/transcribe`: the recording itself. Ten minutes (`MAX_DICTATION_SECONDS`) at the phone's 32 kbit/s are 2.4 MB; the rest is
 * for the container and an encoder that runs over its bitrate.
 */
export const MAX_RECORDING_BODY_BYTES = 3 * MEBIBYTE;

/** `/mcp/resource`: a server name and a URI. `MAX_LENGTH.url` (8,192 characters) escaped is 48 KB. */
export const MAX_MCP_RESOURCE_BODY_BYTES = 64 * 1024;

/**
 * `/mcp/tool`: names, ids and the app's tool `arguments`, which have no limit in
 * code and may carry a whole document (`MAX_LENGTH.document`, 12 MB escaped).
 */
export const MAX_MCP_TOOL_BODY_BYTES = 12 * MEBIBYTE;
