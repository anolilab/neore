/**
 * What a preview window may load or navigate to: its own origin (scheme, literal address, port), WebSocket included,
 * and nothing else. One pure function over parsed URLs, used by the session's request hook and by every navigation
 * guard, so the page cannot be held to one rule in one place and another in the next.
 *
 * URLs are compared after parsing, never by their text: a URL whose userinfo spells our origin starts with it
 * and goes to the host after the `@`.
 */

/** The `webRequest` resource types that load a document: these are navigations, not subresources. */
const DOCUMENT_TYPES: ReadonlySet<string> = new Set(["mainFrame", "subFrame"]);

/** `origin` is the exact `http://<literal>:<port>` the main process built. */
const sameOrigin = (origin: string, url: URL, schemes: ReadonlyArray<string>): boolean => {
    const own = URL.parse(origin);

    return own !== null && schemes.includes(url.protocol) && url.username === "" && url.password === "" && url.host === own.host;
};

/** A request the session may let through. `resourceType` is the `webRequest` one; without it the request counts as a subresource. */
export const allowsRequest = (origin: string, rawUrl: string, resourceType?: string): boolean => {
    const url = URL.parse(rawUrl);

    if (url === null) {
        return false;
    }

    if (resourceType !== undefined && DOCUMENT_TYPES.has(resourceType)) {
        return allowsNavigation(origin, rawUrl);
    }

    // A `data:` URL carries its own bytes and a `blob:` URL of our origin names bytes the page already holds: neither reaches out.
    if (url.protocol === "data:") {
        return true;
    }

    if (url.protocol === "blob:") {
        return url.origin === origin;
    }

    return sameOrigin(origin, url, ["http:", "ws:"]);
};

/** A document load, a redirect of one, or a frame navigation: only a page of our own origin over HTTP. */
export const allowsNavigation = (origin: string, rawUrl: string): boolean => {
    const url = URL.parse(rawUrl);

    return url !== null && sameOrigin(origin, url, ["http:"]);
};
