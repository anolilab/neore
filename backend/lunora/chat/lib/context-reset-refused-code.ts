/**
 * Marks `chat/http.ts`'s answer to a fresh send whose context reset was refused: its `message` says why, and nothing was saved.
 * Apart from `chat/http.ts`, so the public API can read it without loading the start flow.
 */
export const CONTEXT_RESET_REFUSED_CODE = "CONTEXT_RESET_REFUSED";
