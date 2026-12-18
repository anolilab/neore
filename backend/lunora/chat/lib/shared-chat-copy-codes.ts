/**
 * `data.code` values on the errors "Make my own copy" refuses with (`chat/copy-shared-chat.ts`), so the web app can word each one in the
 * person's language instead of showing the server's English.
 *
 * No imports: the web app bundles this file (`@neore/backend/shared-chat-copy-codes`).
 */
export const COPY_REFUSAL_CODES = {
    empty: "SHARED_CHAT_COPY_EMPTY",
    "not-found": "SHARED_CHAT_COPY_NOT_FOUND",
    own: "SHARED_CHAT_COPY_OWN",
    "too-long": "SHARED_CHAT_COPY_TOO_LONG",
    unsupported: "SHARED_CHAT_COPY_UNSUPPORTED",
} as const;

export type CopyRefusalReason = keyof typeof COPY_REFUSAL_CODES;
