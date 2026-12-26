import type { PageContext } from "./build";
import { PageContextError } from "./build";
import { isCapturableUrl } from "./capture";

/**
 * The page the panel offers to read with a new chat's first message. Only an offer: nothing of the page is read until the
 * person sends (`captureOffered`).
 */
export interface PageOffer {
    host: string;
    tabId: number;
    title: string;
    url: string;
}

/** The slice of `chrome.tabs` the offer needs, so tests can stand in for it. */
export interface OfferTabs {
    get: (tabId: number) => Promise<chrome.tabs.Tab | undefined>;
    query: (query: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>;
}

export const PAGE_CHANGED_MESSAGE = "The page changed since it was offered. Look at it again, then send.";

/** The address without its #fragment, which names a place in the page and not another page (the read drops it too). */
const withoutFragment = (url: string | undefined): string | undefined => {
    if (url === undefined) {
        return undefined;
    }

    try {
        const parsed = new URL(url);

        parsed.hash = "";

        return parsed.href;
    } catch {
        return url;
    }
};

const hostOf = (url: string): string => {
    try {
        return new URL(url).hostname;
    } catch {
        return url;
    }
};

/**
 * The active tab, when we can read it: without an `activeTab` grant its `url` is not visible to us at all (see `capturePage`),
 * so a missing or unreadable address means no offer.
 */
export const readOffer = async (tabs: Pick<OfferTabs, "query">): Promise<PageOffer | undefined> => {
    const [tab] = await tabs.query({ active: true, currentWindow: true });

    if (tab?.id === undefined || !isCapturableUrl(tab.url)) {
        return undefined;
    }

    const host = hostOf(tab.url);

    return { host, tabId: tab.id, title: tab.title?.trim() || host, url: tab.url };
};

/**
 * Read the page on offer. It goes with the message only if it is still the page the card showed: the tab shown on the card is
 * the one read (never "whatever is active now"), and its address (fragment aside) is checked before and after the read, since the script reads
 * whichever document is there by then.
 */
export const captureOffered = async (
    offer: PageOffer,
    dependencies: { capture: (tab: chrome.tabs.Tab) => Promise<PageContext>; tabs: Pick<OfferTabs, "get"> },
): Promise<PageContext> => {
    const before = await dependencies.tabs.get(offer.tabId);

    const shown = withoutFragment(offer.url);

    if (!before || withoutFragment(before.url) !== shown) {
        throw new PageContextError(PAGE_CHANGED_MESSAGE);
    }

    const context = await dependencies.capture(before);
    const after = await dependencies.tabs.get(offer.tabId);

    // Not `context.url`: the read leaves the fragment out of the address it reports, so it never equals the card's.
    if (withoutFragment(after?.url) !== shown) {
        throw new PageContextError(PAGE_CHANGED_MESSAGE);
    }

    return context;
};
