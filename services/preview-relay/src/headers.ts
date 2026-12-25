/**
 * What of a request may go to the computer, and what of its answer may reach the browser. The page is code nobody reviewed on an origin of its
 * own: these headers keep it there.
 */
import type { HeaderList } from "@neore/preview-wire/frames";

export const VIEWER_COOKIE = "__Host-neore_pv";

/** About the one connection a message came on (RFC 9110, 7.6.1). */
const HOP_BY_HOP = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
]);

/** Where the viewer is and what the network said about them: nothing the dev server has to know. */
const isAboutViewer = (name: string): boolean =>
    name.startsWith("cf-") || name.startsWith("x-forwarded-") || ["cdn-loop", "forwarded", "true-client-ip", "x-real-ip"].includes(name);

/** The handshake of a WebSocket is each connection's own; only the protocols the page asks for go on. */
const isHandshake = (name: string): boolean => name.startsWith("sec-websocket-") && name !== "sec-websocket-protocol";

/** The page's own cookies; the relay's stays here. */
const pageCookies = (value: string): string =>
    value
        .split(";")
        .map((cookie) => cookie.trim())
        .filter((cookie) => cookie !== "" && !cookie.toLowerCase().startsWith("__host-neore"))
        .join("; ");

/** Every cookie by the viewer's name, at most a few: another one planted in front must not lock the owner out. */
export const viewerCookies = (request: Request): string[] =>
    (request.headers.get("cookie") ?? "")
        .split(";")
        .map((cookie) => cookie.trim())
        .filter((cookie) => cookie.startsWith(`${VIEWER_COOKIE}=`))
        .slice(0, 4)
        .map((cookie) => cookie.slice(VIEWER_COOKIE.length + 1));

export const requestHeaders = (request: Request): HeaderList => {
    const kept: HeaderList = [];

    for (const [name, value] of request.headers) {
        if (name === "host" || name === "content-length" || HOP_BY_HOP.has(name) || isAboutViewer(name) || isHandshake(name)) {
            continue;
        }

        const own = name === "cookie" ? pageCookies(value) : value;

        if (own !== "") {
            kept.push([name, own]);
        }
    }

    return kept;
};

const REPORTS = /^report-(?:to|uri)(?:\s|$)/iu;
const KEPT_ATTRIBUTE = /^(?:expires|httponly|max-age|path)(?:=|$)/iu;

/**
 * A cookie of the page, held to this share's host. `Partitioned` and `SameSite=None`, or a login in the framed page would never be kept; another
 * site gains nothing by that, because the relay refuses its requests by their origin.
 */
const pageCookie = (value: string): string | undefined => {
    const [pair = "", ...attributes] = value.split(";").map((part) => part.trim());

    // Browsers send a cookie without a name as its value alone, which can then look like the relay's.
    if (pair.indexOf("=") < 1 || pair.toLowerCase().startsWith("__host-neore")) {
        return undefined;
    }

    const kept = attributes.filter((attribute) => KEPT_ATTRIBUTE.test(attribute));

    return [pair, ...kept, "Secure", "SameSite=None", "Partitioned"].join("; ");
};

/**
 * Said again by the relay, a promise about the whole host that a page may not make, or a way out of the fence: what makes the browser ask another
 * site by itself (`link`, `sourcemap`), switches on what is not finished, or lasts longer than the share.
 */
const REPLACED = new Set([
    "accept-ch",
    "activate-storage-access",
    "alt-svc",
    "cache-control",
    "cdn-cache-control",
    "clear-site-data",
    "cloudflare-cdn-cache-control",
    "content-length",
    "content-security-policy-report-only",
    "critical-ch",
    "cross-origin-embedder-policy-report-only",
    "cross-origin-opener-policy-report-only",
    "cross-origin-resource-policy",
    "document-policy-report-only",
    "expect-ct",
    "integrity-policy-report-only",
    "link",
    "nel",
    "observe-browsing-topics",
    "origin-agent-cluster",
    "origin-trial",
    "permissions-policy",
    "permissions-policy-report-only",
    "public-key-pins",
    "referrer-policy",
    "refresh",
    "report-to",
    "reporting-endpoints",
    "server",
    "service-worker-allowed",
    "set-login",
    "sourcemap",
    "speculation-rules",
    "strict-transport-security",
    "supports-loading-mode",
    "surrogate-control",
    "x-frame-options",
    "x-sourcemap",
]);

/**
 * The page's own policies (one header can hold several, with commas between them) without the addresses they would report to: what is reported is the
 * page's to choose, and so would be the site.
 */
const withoutReports = (policies: string): string =>
    policies
        .split(",")
        .map((policy) =>
            policy
                .split(";")
                .filter((directive) => !REPORTS.test(directive.trim()))
                .join(";"),
        )
        .join(",");

/** The page may load, call and submit to its own origin alone. Beside a policy of its own, browsers hold it to both. */
const contentPolicy = (host: string, site: string): string =>
    [
        "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
        `connect-src 'self' https://${host} wss://${host} data: blob:`,
        "form-action 'self'",
        "base-uri 'self'",
        "object-src 'none'",
        "worker-src 'self' blob:",
        "webrtc 'block'",
        `frame-ancestors 'self' ${site}`,
    ].join("; ");

const PERMISSIONS = [
    "accelerometer",
    "bluetooth",
    "camera",
    "clipboard-read",
    "display-capture",
    "geolocation",
    "gyroscope",
    "hid",
    "identity-credentials-get",
    "idle-detection",
    "local-fonts",
    "local-network-access",
    "magnetometer",
    "microphone",
    "midi",
    "payment",
    "publickey-credentials-create",
    "publickey-credentials-get",
    "screen-wake-lock",
    "serial",
    "storage-access",
    "usb",
    "window-management",
    "xr-spatial-tracking",
]
    .map((name) => `${name}=()`)
    .join(", ");

/** On everything the relay serves. `same-origin` and not `no-referrer`: with that, browsers send a page's own form with `Origin: null`. */
export const guardHeaders = (headers: Headers): Headers => {
    headers.set("cache-control", "no-store");
    headers.set("cross-origin-opener-policy", "same-origin");
    // Another share of the same owner is the same site: without this the two could agree to be one page.
    headers.set("origin-agent-cluster", "?1");
    headers.set("permissions-policy", PERMISSIONS);
    headers.set("referrer-policy", "same-origin");
    headers.set("x-robots-tag", "noindex, nofollow");

    return headers;
};

export const answerHeaders = (sent: HeaderList, host: string, site: string): Headers => {
    const headers = new Headers();

    for (const [rawName, value] of sent) {
        const name = rawName.toLowerCase();

        if (name === "set-cookie") {
            const cookie = pageCookie(value);

            if (cookie !== undefined) {
                headers.append(name, cookie);
            }
        } else if (name === "content-security-policy") {
            headers.append(name, withoutReports(value));
        } else if (
            !REPLACED.has(name) &&
            !name.startsWith("attribution-reporting-") &&
            !HOP_BY_HOP.has(name) &&
            !name.startsWith("cf-") &&
            !name.startsWith("sec-websocket-")
        ) {
            headers.append(name, value);
        }
    }

    headers.append("content-security-policy", contentPolicy(host, site));
    // Another site cannot take the share's files into its own page. The app's frame around it asks for none of this.
    headers.set("cross-origin-resource-policy", "same-origin");

    return guardHeaders(headers);
};

/**
 * The script of a service worker, asked for by the page. Never given: a worker answers the page's requests itself, so without any of these headers,
 * and stays in the browser after the share has ended.
 */
export const isServiceWorker = (request: Request): boolean => request.headers.has("service-worker");

/**
 * Whether the request comes from the share's own page, or from the person going to it. Another site can make the browser send the viewer's
 * cookie, but it cannot make it say `same-origin`, nor leave out an `Origin` that gives it away.
 */
export const isOwnRequest = (request: Request, origin: string): boolean => {
    const from = request.headers.get("origin");
    const site = request.headers.get("sec-fetch-site");

    if (from !== null && from !== origin && !(from === "null" && site === "same-origin")) {
        return false;
    }

    if (request.headers.get("upgrade") !== null) {
        return from === origin;
    }

    const isRead = request.method === "GET" || request.method === "HEAD";

    switch (site) {
        case "none": {
            return isRead;
        }
        case null: {
            // A browser from before 2023.
            return isRead || from === origin;
        }
        case "same-origin": {
            return true;
        }
        default: {
            return request.method === "GET" && request.headers.get("sec-fetch-mode") === "navigate";
        }
    }
};
