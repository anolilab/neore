/**
 * Where the OAuth callback sends the browser once a connector is signed in again: the chat the person started from.
 * Judged where the flow begins (the address is stored with it, never read from the callback request) and again by the
 * callback page before it navigates. No imports, so the browser can use it too.
 */

/** `/chat/<thread id>` and nothing else: same site by construction, no scheme, no `//`, no `..`, no query or fragment. */
const CHAT_PATH = /^\/chat\/[\w-]+$/u;

const MAX_RETURN_TO_LENGTH = 200;

export const isSafeReturnTo = (value: unknown): value is string => typeof value === "string" && value.length <= MAX_RETURN_TO_LENGTH && CHAT_PATH.test(value);
