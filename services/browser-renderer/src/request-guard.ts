/**
 * What the browser may ask for. Every request passes here before it is sent, at the browser's own CDP session: each hop of a redirect, a
 * popup, a frame in its own process and a worker included. Playwright's `route()` sees the first address of a redirect only.
 */
import type { Browser } from "@cloudflare/playwright";

/** The sites the person allows and blocks, in the spelling a URL's host has; `*.example.com` is the site and its subdomains. */
export interface SiteRules {
    allow?: string[];
    block?: string[];
}

/** Why `url` may not be asked for, or `null`. `isDocument`: it is opened as a page or a frame, not loaded by one. */
export type Judge = (url: string, isDocument: boolean) => string | null;

/** The host an address names, without the dots it may end in (`shop.example.` is `shop.example`). */
const hostOf = (url: string): string => {
    let { hostname } = new URL(url);

    while (hostname.endsWith(".")) {
        hostname = hostname.slice(0, -1);
    }

    return hostname;
};

const isOn = (host: string, site: string): boolean => (site.startsWith("*.") ? host === site.slice(2) || host.endsWith(site.slice(1)) : host === site);

/** Why the person's lists keep a page of this address closed, or `null`: the backend's own rule (`validateDomain`), for the addresses it never sees. */
export const siteRefusal = (url: string, { allow = [], block = [] }: SiteRules): string | null => {
    const host = hostOf(url);

    if (allow.length > 0 && allow.every((site) => !isOn(host, site))) {
        return `Domain "${host}" is not in your allowed domains list`;
    }

    return block.some((site) => isOn(host, site)) ? `Domain "${host}" is blocked by your settings` : null;
};

/** What a page makes itself: nothing leaves the browser for it. */
const IN_PAGE_RE = /^(?:blob|data):/iu;

export interface RequestGuard {
    /** Why the last page or frame that was refused was, if one was. */
    refusal: () => string | undefined;
}

/** Puts `judge` before every request of the browser, until this connection to it ends. */
export const guardRequests = async (browser: Browser, judge: Judge): Promise<RequestGuard> => {
    const session = await browser.newBrowserCDPSession();
    let last: string | undefined;

    session.on("Fetch.requestPaused", ({ request, requestId, resourceType }) => {
        const isDocument = resourceType === "Document";
        const reason = IN_PAGE_RE.test(request.url) ? null : judge(request.url, isDocument);

        if (reason !== null && isDocument) {
            last = reason;
        }

        // One that cannot be answered stays paused, so it is never sent.
        (reason === null
            ? session.send("Fetch.continueRequest", { requestId })
            : session.send("Fetch.failRequest", { errorReason: "BlockedByClient", requestId })
        ).catch(() => undefined);
    });
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });

    return { refusal: () => last };
};
