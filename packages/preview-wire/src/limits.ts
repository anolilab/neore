/**
 * What one share may use. The numbers are held on both ends: the relay protects the computer from a viewer, and the computer does not trust
 * the relay to have done so. All but the rate of requests, which is about the relay's own work and is the relay's to hold.
 */

/** A share ends after this long, whatever happens in it. */
export const SHARE_MS = 60 * 60_000;

/** A share nobody looks at ends sooner: no request and no open viewer socket for this long. */
export const IDLE_MS = 10 * 60_000;

/**
 * Requests at the computer at once. More wait their turn at the relay: a development server that does not bundle answers a page with
 * hundreds of modules, which a browser asks for all at once.
 */
export const MAX_REQUESTS = 32;
export const MAX_WAITING_REQUESTS = 1024;
export const MAX_REQUESTS_PER_MINUTE = 3000;

export const MAX_VIEWER_SOCKETS = 8;
export const MAX_VIEWERS = 3;

export const MAX_REQUEST_BYTES = 10 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 25 * 1024 * 1024;
export const MAX_MESSAGE_BYTES = 1024 * 1024;
export const MAX_SHARE_BYTES = 1024 * 1024 * 1024;

/** A path with its query. */
export const MAX_TARGET_CHARS = 8192;
export const MAX_HEADERS = 200;
/** A request's or an answer's head as it travels. */
export const MAX_HEAD_BYTES = 128 * 1024;

/** How long the computer may take to begin an answer. */
export const ANSWER_MS = 60_000;
