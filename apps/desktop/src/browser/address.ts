/**
 * Which addresses the browser panel may open and what a page in it may reach. Pure functions over parsed URLs, so the
 * address field, the navigation guards and the session's request hook all answer from the same rules.
 */

/** A web page's own transports. Anything else (`file:`, `neore:`, a mail or call link) never leaves the panel. */
const NETWORK_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "ws:", "wss:"]);

/** Bytes a page already holds. They can be a subresource or a frame, never the page in a tab. */
const INLINE_PROTOCOLS: ReadonlySet<string> = new Set(["about:", "blob:", "data:"]);

const MAX_URL_LENGTH = 8192;

const HAS_SCHEME = /^[a-z][a-z\d+.-]*:\/\//iu;

/** `localhost:3000`, `example.com/a`, `[::1]:8080`: a host, an optional port, and whatever follows. */
const BARE_ADDRESS = /^(?:\[[\da-f:.]+\]|[^\s/:?#@[\]]+)(?::\d{1,5})?(?:[/?#]\S*)?$/iu;

const OCTET = /^\d{1,3}$/u;
const MAPPED_V4 = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/u;
/** Unique local (`fc00::/7`) and link-local (`fe80::/10`) addresses. */
const LOCAL_V6 = /^f(?:[cd]|e[89ab])/u;
const TRAILING_DOT = /\.$/u;

const ipv4Octets = (host: string): number[] | undefined => {
    const parts = host.split(".");

    return parts.length === 4 && parts.every((part) => OCTET.test(part) && Number(part) <= 255) ? parts.map(Number) : undefined;
};

const isLocalV4 = ([a = 0, b = 0]: number[]): boolean =>
    a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);

/** The IPv4 address inside `::ffff:a.b.c.d`, which the URL parser writes as two hexadecimal groups. */
const mappedV4 = (address: string): number[] | undefined => {
    const match = MAPPED_V4.exec(address);

    if (match === null) {
        return undefined;
    }

    const high = Number.parseInt(match[1] ?? "", 16);
    const low = Number.parseInt(match[2] ?? "", 16);

    return [Math.floor(high / 256), high % 256, Math.floor(low / 256), low % 256];
};

/**
 * Whether a URL's host is this computer or its own network: loopback, private, link-local and shared (tailnet) ranges, and the
 * names that always mean one of them. A public name that resolves to such an address is not seen here (no name is resolved).
 */
export const isLocalHost = (hostname: string): boolean => {
    const host = hostname.toLowerCase().replace(TRAILING_DOT, "");

    if (host.startsWith("[")) {
        const address = host.slice(1, -1);
        const mapped = mappedV4(address);

        return mapped === undefined ? address === "::" || address === "::1" || LOCAL_V6.test(address) : isLocalV4(mapped);
    }

    const octets = ipv4Octets(host);

    return octets === undefined ? host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") : isLocalV4(octets);
};

/** A page a tab may show: `http` or `https`, with no user name or password in the address. */
export const parsePageUrl = (raw: string): URL | undefined => {
    if (raw.length > MAX_URL_LENGTH) {
        return undefined;
    }

    const url = URL.parse(raw);

    return url !== null && (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === "" ? url : undefined;
};

/**
 * What the person typed in the address field, as a page to open. A bare address gets `https`, or `http` for one on this computer or
 * its network. There is no search engine: text that is not an address is refused, and never sent anywhere.
 */
export const addressToUrl = (text: string): URL | undefined => {
    const typed = text.trim();

    if (HAS_SCHEME.test(typed)) {
        return parsePageUrl(typed);
    }

    if (!BARE_ADDRESS.test(typed)) {
        return undefined;
    }

    const url = parsePageUrl(`http://${typed}`);

    if (url === undefined || isLocalHost(url.hostname)) {
        return url;
    }

    return url.hostname.includes(".") ? parsePageUrl(`https://${typed}`) : undefined;
};

/** Whether a page reaches from the internet into this computer or its network. A page with no address of its own counts as the internet. */
const reachesIn = (page: string, target: URL): boolean => {
    if (!isLocalHost(target.hostname)) {
        return false;
    }

    const from = URL.parse(page);

    return from === null || !isLocalHost(from.hostname);
};

/**
 * Where a page may send its own tab: another web page. In a person's profile that includes a page on this computer, as in any browser (a
 * sign-in ends at `http://localhost/…`). In an agent's it does not: the person approved the address they were shown, not where it leads.
 */
export const allowsNavigation = (page: string, raw: string, mayEnterLocal: boolean): boolean => {
    const url = parsePageUrl(raw);

    return url !== undefined && (mayEnterLocal || !reachesIn(page, url));
};

/** Where a frame inside a page may go: inline content of the page itself, or another web page, never into this computer from the internet. */
export const allowsFrameNavigation = (page: string, raw: string): boolean =>
    INLINE_PROTOCOLS.has(URL.parse(raw)?.protocol ?? "") || allowsNavigation(page, raw, false);

/** What a page may load. One from the internet reaches nothing on this computer or its network. */
export const allowsRequest = (page: string, raw: string): boolean => {
    const url = URL.parse(raw);

    if (url === null) {
        return false;
    }

    return INLINE_PROTOCOLS.has(url.protocol) || (NETWORK_PROTOCOLS.has(url.protocol) && !reachesIn(page, url));
};
