import { describe, expect, it, vi } from "vitest";

import { watchActiveTab } from "../features/chat/use-page-offer";
import type { PageContext } from "./build";
import { buildPageContext, PageContextError } from "./build";
import type { PageOffer } from "./page-offer";
import { captureOffered, PAGE_CHANGED_MESSAGE, readOffer } from "./page-offer";

const tab = (fields: Partial<chrome.tabs.Tab>): chrome.tabs.Tab => ({ active: true, id: 7, ...fields }) as chrome.tabs.Tab;

const OFFER: PageOffer = { host: "example.com", tabId: 7, title: "Retry policies", url: "https://example.com/retry" };

const contextOf = (url: string): PageContext => ({ text: "Page text", title: "Retry policies", url }) as PageContext;

describe(readOffer, () => {
    it("offers the active tab when its address is visible and an ordinary web page", async () => {
        const query = vi.fn(async () => [tab({ title: "Retry policies", url: "https://example.com/retry" })]);

        await expect(readOffer({ query })).resolves.toStrictEqual(OFFER);
        expect(query).toHaveBeenCalledWith({ active: true, currentWindow: true });
    });

    it("falls back to the host when the title is empty", async () => {
        const offer = await readOffer({ query: async () => [tab({ title: " ", url: "https://example.com/retry" })] });

        expect(offer?.title).toBe("example.com");
    });

    it.each([
        ["no address is visible (no activeTab grant)", tab({ url: undefined })],
        ["a browser page", tab({ url: "chrome://extensions" })],
        ["a local file", tab({ url: "file:///tmp/a.html" })],
        ["a store page", tab({ url: "https://chromewebstore.google.com/detail/x" })],
        ["no tab id", tab({ id: undefined, url: "https://example.com/" })],
    ])("offers nothing for %s", async (_name, active) => {
        await expect(readOffer({ query: async () => [active] })).resolves.toBeUndefined();
    });

    it("offers nothing when there is no active tab", async () => {
        await expect(readOffer({ query: async () => [] })).resolves.toBeUndefined();
    });

    it("never reads the page: only the tab list is asked", async () => {
        const query = vi.fn(async () => [tab({ url: "https://example.com/retry" })]);
        const executeScript = vi.fn();

        vi.stubGlobal("chrome", { scripting: { executeScript } });

        try {
            await readOffer({ query });
        } finally {
            vi.unstubAllGlobals();
        }

        expect(executeScript).not.toHaveBeenCalled();
    });
});

describe(captureOffered, () => {
    it("reads the tab shown on the card, not the active one", async () => {
        const shown = tab({ id: 7, url: OFFER.url });
        const get = vi.fn(async () => shown);
        const capture = vi.fn(async () => contextOf(OFFER.url));

        await expect(captureOffered(OFFER, { capture, tabs: { get } })).resolves.toStrictEqual(contextOf(OFFER.url));
        expect(get).toHaveBeenCalledWith(7);
        expect(capture).toHaveBeenCalledExactlyOnceWith(shown);
    });

    it("refuses, reading nothing, when the tab has gone to another address", async () => {
        const capture = vi.fn(async () => contextOf(OFFER.url));

        await expect(captureOffered(OFFER, { capture, tabs: { get: async () => tab({ url: "https://example.com/other" }) } })).rejects.toThrow(
            PAGE_CHANGED_MESSAGE,
        );
        expect(capture).not.toHaveBeenCalled();
    });

    it("refuses when the tab is gone", async () => {
        const capture = vi.fn();

        await expect(captureOffered(OFFER, { capture, tabs: { get: async () => undefined } })).rejects.toThrow(PAGE_CHANGED_MESSAGE);
        expect(capture).not.toHaveBeenCalled();
    });

    it("takes a page whose address has a fragment: the real read reports it without one", async () => {
        const offer = { ...OFFER, url: "https://example.com/retry#section-2" };
        // The same sanitising `capturePage` does, so the context's address is the one the backend gets.
        const capture = vi.fn(async (shown: chrome.tabs.Tab) => buildPageContext({ text: "Page text", title: "Retry", url: shown.url ?? "" }));
        const context = await captureOffered(offer, { capture, tabs: { get: async () => tab({ url: offer.url }) } });

        expect(context.url).toBe("https://example.com/retry");
    });

    it("does not refuse when only the fragment changed between the offer and the send", async () => {
        const offer = { ...OFFER, url: "https://example.com/retry#a" };
        const capture = vi.fn(async (shown: chrome.tabs.Tab) => buildPageContext({ text: "Page text", title: "Retry", url: shown.url ?? "" }));

        await expect(captureOffered(offer, { capture, tabs: { get: async () => tab({ url: "https://example.com/retry#b" }) } })).resolves.toMatchObject({
            url: "https://example.com/retry",
        });
    });

    it("still refuses another path or query", async () => {
        const capture = vi.fn();

        await expect(captureOffered(OFFER, { capture, tabs: { get: async () => tab({ url: "https://example.com/retry?page=2" }) } })).rejects.toThrow(
            PAGE_CHANGED_MESSAGE,
        );
        expect(capture).not.toHaveBeenCalled();
    });

    it("refuses what it read when the tab moved on during the read", async () => {
        const addresses = [OFFER.url, "https://example.com/next"];
        const get = vi.fn(async () => tab({ url: addresses.shift() }));
        const capture = vi.fn(async () => contextOf("https://example.com/next"));

        await expect(captureOffered(OFFER, { capture, tabs: { get } })).rejects.toThrow(PAGE_CHANGED_MESSAGE);
        expect(capture).toHaveBeenCalledTimes(1);
    });

    it("throws a page-context error, which the panel shows as a sentence", async () => {
        await expect(captureOffered(OFFER, { capture: vi.fn(), tabs: { get: async () => undefined } })).rejects.toBeInstanceOf(PageContextError);
    });

    it("passes on a failed read, so nothing is sent", async () => {
        const capture = vi.fn(async () => {
            throw new PageContextError("The page did not return any content.");
        });

        await expect(captureOffered(OFFER, { capture, tabs: { get: async () => tab({ url: OFFER.url }) } })).rejects.toThrow(
            "The page did not return any content.",
        );
    });
});

describe(watchActiveTab, () => {
    const eventOf = () => {
        const listeners = new Set<() => void>();

        return {
            addListener: (listener: () => void) => listeners.add(listener),
            listeners,
            removeListener: (listener: () => void) => listeners.delete(listener),
        };
    };

    it("looks again on a tab switch and on a tab update, and lets go of both", () => {
        const onActivated = eventOf();
        const onUpdated = eventOf();
        const refresh = vi.fn();
        const unwatch = watchActiveTab({ onActivated, onUpdated } as never, refresh);

        for (const listener of onActivated.listeners) {
            listener();
        }

        for (const listener of onUpdated.listeners) {
            listener();
        }

        expect(refresh).toHaveBeenCalledTimes(2);

        unwatch();

        expect(onActivated.listeners.size).toBe(0);
        expect(onUpdated.listeners.size).toBe(0);
    });
});
