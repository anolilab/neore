/**
 * The first path segment of each route whose last segment is a bearer token (`/snapshot/<token>`). Everything that treats such an address
 * as a credential builds from this list: the path matcher below, the analytics redaction (`lib/analytics/redact-prompt.ts`) and the
 * referrer policy (`middleware/security-middleware.ts`). A new token route adds its segment here.
 */
export const BEARER_PATH_SEGMENTS = ["snapshot"] as const;

/**
 * The router puts a locale prefix in front of the route for a visitor whose language is not the default (`/de/snapshot/<token>`), so the
 * prefix is part of the match.
 */
const LOCALE_PREFIX = /^\/[a-z]{2}(?=\/)/u;

/** A pathname as the router matches it: percent-encoding read off once, and compared without regard to case (the router's default). */
const decodedPathname = (pathname: string): string => {
    try {
        return decodeURIComponent(pathname).toLowerCase();
    } catch {
        return pathname.toLowerCase();
    }
};

export const isSnapshotPath = (pathname: string): boolean => {
    const [, first = ""] = decodedPathname(pathname).replace(LOCALE_PREFIX, "").split("/", 2);

    return (BEARER_PATH_SEGMENTS as ReadonlyArray<string>).includes(first);
};

/** The query parameter a sign-in or other auth page reads its destination from (`features/auth/lib/sign-in-redirect.ts`). */
const REDIRECT_PARAMETER = "redirectTo";

/** How many times a destination is percent-decoded before it is given up on: as the router reads it, then two layers more. */
const MAX_DECODES = 3;

/** How many destinations deep a sign-in address may nest another one (`/auth/sign-in?redirectTo=/auth/sign-in?redirectTo=/snapshot/…`). */
const MAX_NESTING = 3;

/** A page's query as a string (`location.search`) or as the router parsed it (`match.search`). */
type SearchInput = Record<string, unknown> | string;

const redirectValue = (search: SearchInput): string | undefined => {
    if (typeof search === "string") {
        return new URLSearchParams(search).get(REDIRECT_PARAMETER) ?? undefined;
    }

    const value = search[REDIRECT_PARAMETER];

    return typeof value === "string" ? value : undefined;
};

const JSON_QUOTES = /^"|"$/gu;

/**
 * A value as the router's search parser reads it: a JSON string (`"\u002fsnapshot\u002f…"`) becomes the text it spells, escapes included.
 * Anything that is not a valid JSON string keeps its text, minus the quotes at its ends.
 */
const readAsRouter = (value: string): string => {
    try {
        const parsed: unknown = JSON.parse(value);

        if (typeof parsed === "string") {
            return parsed;
        }
    } catch {
        // not JSON: an ordinary or malformed value
    }

    return value.replaceAll(JSON_QUOTES, "");
};

/** One layer of percent-encoding off, then the router's reading of the result (`redirectTo=%22%2Fsnapshot%2F…%22`). */
const decodeOnce = (value: string): string => {
    try {
        return readAsRouter(decodeURIComponent(value));
    } catch {
        return value;
    }
};

const parseTarget = (target: string): URL | undefined => {
    try {
        return new URL(target, "https://local.invalid");
    } catch {
        return undefined;
    }
};

/**
 * Whether the query names a snapshot link as the page to return to (`/auth/sign-in?redirectTo=%2Fsnapshot%2F<token>`), however many
 * times the destination is percent-encoded and also when it sits inside another destination. A page that holds the address of a bearer link
 * in its query is as much a credential as the link itself: PostHog would record it, and a link followed from it would send it as the referrer.
 */
export const redirectsToSnapshot = (search: SearchInput = "", nesting = 0): boolean => snapshotTokensOf(search, nesting).length > 0;

/**
 * The token of every snapshot link the query names as its destination, read the way {@link redirectsToSnapshot} reads it: the last
 * segment of the path the router would open, at each decoding of the value and in each destination nested in another. The analytics
 * redaction asks it of an address it has redacted, to see whether any token is left in what the router would still read.
 */
export const snapshotTokensOf = (search: SearchInput = "", nesting = 0): string[] => {
    const raw = redirectValue(search);
    const tokens: string[] = [];
    let candidate = raw === undefined ? undefined : readAsRouter(raw);

    for (let level = 0; candidate !== undefined && level < MAX_DECODES; level += 1) {
        const target = parseTarget(candidate);

        if (target) {
            if (isSnapshotPath(target.pathname)) {
                tokens.push(target.pathname.slice(target.pathname.lastIndexOf("/") + 1));
            } else if (nesting < MAX_NESTING) {
                tokens.push(...snapshotTokensOf(target.search, nesting + 1));
            }
        }

        const decoded = decodeOnce(candidate);

        candidate = decoded === candidate ? undefined : decoded;
    }

    return tokens;
};

/**
 * The head entry that keeps requests a page makes from naming its address, for a page whose query names a snapshot link (the response
 * header says the same for a page load, `middleware/security-middleware.ts`; this covers arriving by navigating inside the app). The
 * snapshot route sets its own.
 */
export const bearerReferrerMeta = (search: SearchInput): { content: string; name: string }[] =>
    redirectsToSnapshot(search) ? [{ content: "no-referrer", name: "referrer" }] : [];

/** A page that holds a bearer address: a snapshot link, or a page whose query names one as its destination. */
export const isBearerPage = (pathname: string, search: SearchInput = ""): boolean => isSnapshotPath(pathname) || redirectsToSnapshot(search);
