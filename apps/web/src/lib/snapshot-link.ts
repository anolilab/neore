/**
 * The first path segment of each route whose last segment is a bearer token (`/snapshot/<token>`). Everything that treats such an address
 * as a credential builds from this list: the path matcher below, the analytics redaction (`lib/analytics/redact-prompt.ts`) and the
 * referrer policy ({@link referrerPolicyFor} below). A new token route adds its segment here.
 */
export const BEARER_PATH_SEGMENTS = ["snapshot"] as const;

/**
 * The router puts a locale prefix in front of the route for a visitor whose language is not the default (`/de/snapshot/<token>`), so the
 * prefix is part of the match. Case is ignored: the prefix comes off before the path is lowercased, and reading `/DE/` as one only ever
 * over-matches.
 */
const LOCALE_PREFIX = /^\/[a-z]{2}(?=\/)/iu;

/** A pathname as the router matches it: percent-encoding read off once, and compared without regard to case (the router's default). */
const decodedPathname = (pathname: string): string => {
    try {
        return decodeURIComponent(pathname).toLowerCase();
    } catch {
        return pathname.toLowerCase();
    }
};

/** How the router starts reading an address as a protocol-relative one: slashes and backslashes, two or more, with line breaks allowed between. */
// eslint-disable-next-line no-control-regex -- the control characters are what it matches, as the router's own pattern does.
const PROTOCOL_RELATIVE_PREFIX = /^[\u{0}-\u{20}]*(?:[/\\][\t\n\r]*){2,}/u;

/**
 * A path as the router opens it. It never leaves the origin for a host, so a leading run of slashes and backslashes (`//snapshot/<token>`,
 * `/\snapshot/<token>`, what a locale prefix leaves of `/de//snapshot/<token>`) is one slash (`normalizeProtocolRelative` in
 * `@tanstack/history`, applied to every location it parses and builds). A URL parser reads the same text as a host.
 */
const asRouterPath = (path: string): string => {
    const prefix = PROTOCOL_RELATIVE_PREFIX.exec(path);

    return prefix ? `/${path.slice(prefix[0].length)}` : path;
};

const startsWithBearerSegment = (path: string): boolean => {
    const [, first = ""] = path.split("/", 2);

    return (BEARER_PATH_SEGMENTS as ReadonlyArray<string>).includes(first);
};

/**
 * The router collapses a leading run of slashes, takes the locale prefix off the address as written, collapses the slashes that leaves,
 * and only then decodes it (it never decodes a `%2F` into a slash). A path counts when that reading, or one that decodes first
 * (`/%64e/snapshot/<token>`), finds the segment: the matcher may only over-match, so the union cannot miss a page the router opens as a snapshot.
 */
const matchesSnapshotSegment = (pathname: string): boolean => {
    const collapsed = asRouterPath(pathname);
    const routerOrder = decodedPathname(asRouterPath(collapsed.replace(LOCALE_PREFIX, "")));
    const decodedFirst = decodedPathname(collapsed).replace(LOCALE_PREFIX, "");

    return startsWithBearerSegment(routerOrder) || startsWithBearerSegment(decodedFirst);
};

/** A backslash, tab, carriage return or line feed written percent-encoded at any depth (`%5C`, `%255C`, `%0A`, `%250A`). */
const ENCODED_BROWSER_CHARACTER = /%(?:25)*(?:5C|09|0A|0D)/giu;

/**
 * What the browser does to an address before it opens it: it drops a tab, a carriage return and a line feed, and reads a backslash as a
 * slash. Those four characters written percent-encoded at any depth are read the same way here: that only over-matches, and it leaves
 * every other escape as it is, so a `%2F` is never turned into a slash.
 */
const asBrowserPath = (path: string): string =>
    path
        .replaceAll(ENCODED_BROWSER_CHARACTER, (escape: string) => String.fromCodePoint(Number.parseInt(escape.slice(-2), 16)))
        .replaceAll(/[\t\n\r]/gu, "")
        .replaceAll("\\", "/");

/**
 * A path counts when the router's reading of it does, or the reading of it after the browser rewrote it (`/snapshot\<token>`,
 * `/snap<TAB>shot/<token>`, `/snapshot%250A/<token>`). The matcher may only over-match.
 */
export const isSnapshotPath = (pathname: string): boolean => matchesSnapshotSegment(pathname) || matchesSnapshotSegment(asBrowserPath(pathname));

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
 * Every address a destination can open: as a URL parser reads it (`//host/snapshot/<token>` is a host and a path, which a mailed link or a
 * browser navigation follows, `returnToHeader` in `features/auth/lib/sign-in-redirect.ts`) and as the router opens it (the host is dropped, so
 * the same text is the path `/host/snapshot/<token>`, and `//snapshot/<token>` is the snapshot link). A reading that holds a token counts.
 */
const targetsOf = (candidate: string): URL[] => {
    const routerPath = asRouterPath(candidate);

    return [parseTarget(candidate), routerPath === candidate ? undefined : parseTarget(routerPath)].filter((target): target is URL => target !== undefined);
};

const collectTokens = (search: SearchInput, nesting: number): string[] => {
    const raw = redirectValue(search);
    const tokens: string[] = [];
    let candidate = raw === undefined ? undefined : readAsRouter(raw);

    for (let level = 0; candidate !== undefined && level < MAX_DECODES; level += 1) {
        for (const target of targetsOf(candidate)) {
            if (isSnapshotPath(target.pathname)) {
                tokens.push(target.pathname.slice(target.pathname.lastIndexOf("/") + 1));
            }

            // A snapshot link may carry a destination of its own, and a token in it is as much a credential as the outer one.
            if (nesting < MAX_NESTING) {
                tokens.push(...collectTokens(target.search, nesting + 1));
            }
        }

        const decoded = decodeOnce(candidate);

        candidate = decoded === candidate ? undefined : decoded;
    }

    return tokens;
};

/**
 * The token of every snapshot link the query names as its destination, read the way {@link redirectsToSnapshot} reads it: the last
 * segment of the path the router would open, at each decoding of the value and in each destination nested in another. The analytics
 * redaction asks it of an address it has redacted, to see whether any token is left in what the router would still read.
 */
export const snapshotTokensOf = (search: SearchInput = ""): string[] => collectTokens(search, 0);

/**
 * Whether the query names a snapshot link as the page to return to (`/auth/sign-in?redirectTo=%2Fsnapshot%2F<token>`), however many
 * times the destination is percent-encoded and also when it sits inside another destination. A page that holds the address of a bearer link
 * in its query is as much a credential as the link itself: PostHog would record it, and a link followed from it would send it as the referrer.
 */
export const redirectsToSnapshot = (search: SearchInput = ""): boolean => snapshotTokensOf(search).length > 0;

/**
 * The head entry that keeps requests a page makes from naming its address, for a page whose query names a snapshot link (the response
 * header says the same for a page load, `middleware/security-middleware.ts`; this covers arriving by navigating inside the app). The
 * snapshot route sets its own.
 */
export const bearerReferrerMeta = (search: SearchInput): { content: string; name: string }[] =>
    redirectsToSnapshot(search) ? [{ content: "no-referrer", name: "referrer" }] : [];

/** A page that holds a bearer address: a snapshot link, or a page whose query names one as its destination. */
export const isBearerPage = (pathname: string, search: SearchInput = ""): boolean => isSnapshotPath(pathname) || redirectsToSnapshot(search);

const DEFAULT_REFERRER_POLICY = "strict-origin-when-cross-origin";

/**
 * A snapshot link's address is a bearer credential: a page that is there sends no referrer at all, so neither a link followed from it
 * nor a request it makes (an image or a font) names the address, to this origin or to any other. The same goes for a page whose
 * `redirectTo` names a snapshot link (the sign-in page it is sent to): its own address holds the token. Every other page keeps the default.
 * It lives here, not in the security middleware, so that the Worker's entry (`middleware/bearer-redirect.ts`) reads it without loading the
 * middleware's own imports (the environment, the preview shell) at start-up.
 */
export const referrerPolicyFor = (pathname: string, search: string): string => (isBearerPage(pathname, search) ? "no-referrer" : DEFAULT_REFERRER_POLICY);
