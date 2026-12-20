import { LUNORA_ID_SOURCE } from "@neore/client-runtime";

/** `/chat/{thread id}` as a whole pathname: the one grammar of "the page of a thread". */
export const CHAT_THREAD_PATH_RE = new RegExp(`^/chat/(${LUNORA_ID_SOURCE})$`);

const QUERY_OR_HASH_RE = /[?#]/u;
const TRAILING_SLASH_RE = /\/$/u;

/**
 * The thread a link (`pathname` with an optional query, hash and trailing slash) opens, or `undefined` when it is not a
 * thread page.
 */
export const threadIdFromLink = (link: string): string | undefined => {
    const [pathname = ""] = link.split(QUERY_OR_HASH_RE, 1);

    return CHAT_THREAD_PATH_RE.exec(pathname.replace(TRAILING_SLASH_RE, ""))?.[1];
};
