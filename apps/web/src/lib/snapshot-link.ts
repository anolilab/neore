/**
 * The first path segment of each route whose last segment is a bearer token (`/snapshot/<token>`). Everything that treats such an address
 * as a credential builds from this list: the path matcher below, the analytics redaction (`lib/analytics/redact-prompt.ts`) and the
 * referrer policy (`middleware/security-middleware.ts`). A new token route adds its segment here.
 */
export const BEARER_PATH_SEGMENTS = ["snapshot"] as const;

/** The segments as one regular-expression alternative; they are plain words, so none needs escaping. */
export const BEARER_PATH_ALTERNATIVE = BEARER_PATH_SEGMENTS.join("|");

/**
 * The router puts a locale prefix in front of the route for a visitor whose language is not the default (`/de/snapshot/<token>`), so the
 * prefix is part of the match.
 */
const LOCALE_PREFIX = /^\/[a-z]{2}(?=\/)/u;

export const isSnapshotPath = (pathname: string): boolean => {
    const [, first = ""] = pathname.replace(LOCALE_PREFIX, "").split("/", 2);

    return (BEARER_PATH_SEGMENTS as ReadonlyArray<string>).includes(first);
};
