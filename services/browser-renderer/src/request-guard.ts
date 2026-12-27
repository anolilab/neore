/**
 * What the browser may ask for, while a call is connected to it. Three layers, since each misses something:
 *
 * - Playwright's `route()` holds every page, worker and service worker, also those from an earlier call, but sees only the first address of
 *   a redirect.
 * - `Fetch.enable` on the browser's own CDP session sees every hop, a popup's and another process's frame's included, but only of documents
 *   and workers that start after it.
 * - `Fetch.enable` on the sessions of the pages and frames that are open already sees every hop of theirs. A service worker that runs already has no
 *   session to be had, so it is stopped: the browser starts it again when it is needed, under the second layer.
 *
 * Between two calls nothing is judged: the browser runs on with no connection. Nor are WebSockets, or a public name that resolves to a private address.
 */
import type { Browser, CDPSession, Frame, Page, Request } from "@cloudflare/playwright";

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

/** How long the browser may take to accept the interception. One that never answers must not hold the call up. */
export const INTERCEPTION_MS = 5000;

/** How long a window a click opened may take to load, or to be refused, before the click is answered. */
const WINDOW_MS = 2000;
const WINDOW_POLL_MS = 50;

const EVERY_REQUEST = { patterns: [{ urlPattern: "*" }] };

/** The browser cannot be held to the person's lists: nothing was run on it. */
export class UnheldError extends Error {
    public override name = "UnheldError";
}

export interface RequestGuard {
    /** Why the page is not where it was last sent, if that was refused. */
    refusal: () => string | undefined;
    /** Why a window opened since the guard was put up was refused, if one was. */
    refusedWindow: () => Promise<string | undefined>;
    /** Why the browser took no interception of its own, if it did not: redirects are not judged then. */
    unguarded?: unknown;
}

/** The frame a navigation is for; there is none yet for the first one of a new window. */
const frameOf = (request: Request): Frame | undefined => {
    try {
        return request.frame();
    } catch {
        return undefined;
    }
};

const within = async <T>(work: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        return await Promise.race([
            work,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(`The browser did not answer within ${String(ms)} ms`)), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
};

/** Puts `judge` before every request of the browser `page` is in, for as long as this connection to it lasts. */
export const guardRequests = async (browser: Browser, page: Page, judge: Judge): Promise<RequestGuard> => {
    const context = page.context();
    /** The tabs open when the guard went up: a refusal of one of those is not of a window this call opened. */
    let before = new Set<Page>();
    /** Why the last document of a tab was refused: by the id of its main frame, which is its target's, and by its page. */
    const byFrame = new Map<string, string>();
    const byPage = new Map<Page, string>();
    /** Why the first document of a new window was refused: it has no page to file it under. */
    let refusedOpening: string | undefined;
    let mainFrame: string | undefined;

    const judged = (url: string, isDocument: boolean): string | null => (IN_PAGE_RE.test(url) ? null : judge(url, isDocument));

    const note = <K>(refusals: Map<K, string>, tab: K, reason: string | null): void => {
        if (reason === null) {
            refusals.delete(tab);
        } else {
            refusals.set(tab, reason);
        }
    };

    const hold = async (session: CDPSession): Promise<void> => {
        session.on("Fetch.requestPaused", ({ frameId, request, requestId, resourceType }) => {
            const isDocument = resourceType === "Document";
            const reason = judged(request.url, isDocument);

            if (isDocument) {
                note(byFrame, frameId, reason);
            }

            // A pause that is not answered is lifted, and the request sent, once this connection closes.
            (reason === null
                ? session.send("Fetch.continueRequest", { requestId })
                : session.send("Fetch.failRequest", { errorReason: "BlockedByClient", requestId })
            ).catch(() => undefined);
        });
        await session.send("Fetch.enable", EVERY_REQUEST);
    };

    const windows = async (session: CDPSession): Promise<{ targetId: string; url: string }[]> => {
        const { targetInfos } = await session.send("Target.getTargets");

        return targetInfos.filter(({ type }) => type === "page");
    };

    await context.route("**/*", async (route) => {
        const request = route.request();
        const isDocument = request.isNavigationRequest();
        const reason = judged(request.url(), isDocument);

        if (isDocument) {
            const frame = frameOf(request);

            if (frame === undefined) {
                refusedOpening = reason ?? refusedOpening;
            } else if (frame.parentFrame() === null) {
                note(byPage, frame.page(), reason);
            }
        }

        await (reason === null ? route.continue() : route.abort("blockedbyclient"));
    });

    const intercept = async (): Promise<{ known: Set<string>; session: CDPSession }> => {
        before = new Set(context.pages());

        const session = await browser.newBrowserCDPSession();

        await hold(session);
        await Promise.all(
            context.pages().map(async (open) => {
                const tab = await context.newCDPSession(open);

                if (open === page) {
                    ({
                        targetInfo: { targetId: mainFrame },
                    } = await tab.send("Target.getTargetInfo"));
                }

                await hold(tab);
                await Promise.all(
                    open.frames().map(async (frame) => {
                        // A frame in its page's own process has no session of its own: the page's holds it.
                        const apart = frame === open.mainFrame() ? undefined : await context.newCDPSession(frame).catch(() => undefined);

                        if (apart !== undefined) {
                            await hold(apart);
                        }
                    }),
                );
                await tab.send("ServiceWorker.enable");
                await tab.send("ServiceWorker.stopAllWorkers");
            }),
        );

        const tabs = await windows(session);

        return { known: new Set(tabs.map(({ targetId }) => targetId)), session };
    };

    let own: Awaited<ReturnType<typeof intercept>> | undefined;
    let unguarded: unknown;

    try {
        own = await within(intercept(), INTERCEPTION_MS);
    } catch (error) {
        unguarded = error;
    }

    const routedWindow = (): string | undefined => refusedOpening ?? [...byPage].find(([tab]) => tab !== page && !before.has(tab))?.[1];

    return {
        refusal: () => byPage.get(page) ?? (mainFrame === undefined ? undefined : byFrame.get(mainFrame)),
        refusedWindow: async () => {
            const until = Date.now() + WINDOW_MS;

            for (;;) {
                const tabs = own === undefined ? [] : await windows(own.session);
                const opened = tabs.filter(({ targetId }) => own?.known.has(targetId) === false);
                const refused = routedWindow() ?? opened.map(({ targetId }) => byFrame.get(targetId)).find((reason) => reason !== undefined);
                const isLoading = opened.some(({ url }) => url === "" || url === "about:blank");

                if (refused !== undefined || !isLoading || Date.now() >= until) {
                    return refused;
                }

                await new Promise((resolve) => {
                    setTimeout(resolve, WINDOW_POLL_MS);
                });
            }
        },
        ...(own === undefined && { unguarded }),
    };
};
