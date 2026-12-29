/**
 * "Page changed": a URL, and optionally a selector (watch one element) and a text-contains check.
 *
 * Without `contains` it fires when the extracted text changes. With it, it fires when the text starts
 * containing the phrase (a change from absent to present), so a page that always had it stays quiet.
 * The first check only records a baseline.
 */
import { sha256Hex } from "../../lib/crypto";
import { EventCheckError } from "./check-failure";
import { pageComparableText, parsePageSelector } from "./page-extract";
import type { EventCheckContext, EventSource } from "./types";
import { cutText } from "../../lib/cut-text";

/** The excerpt handed to the run as data. */
export const PAGE_EXCERPT_CHARS = 2000;

/**
 * The visible text of the page at `url` (or of the part `selector` names) and its hash. A selector the watcher cannot read,
 * or one that matches nothing on the page, is the owner's to fix: an `EventCheckError`. `truncated`: the page was cut at the fetch cap.
 */
export const readPage = async (
    ctx: EventCheckContext,
    url: string,
    selector: string | undefined,
): Promise<{ hash: string; text: string; truncated: boolean }> => {
    const { text: html, truncated } = await ctx.fetchPage(url);
    const parsed = selector ? parsePageSelector(selector) : undefined;

    if (selector && !parsed) {
        throw new EventCheckError("The selector is not one this watcher understands. Use a tag, #id, .class, tag.class or tag#id.");
    }

    const text = pageComparableText(html, parsed);

    if (text === undefined) {
        throw new EventCheckError(`Nothing on the page matches "${selector}".`);
    }

    return { hash: await sha256Hex(text), text, truncated };
};

export const pageSource: EventSource<{ contains?: string; kind: "page"; selector?: string; url: string }> = {
    check: async (ctx, config, state) => {
        const { hash, text } = await readPage(ctx, config.url, config.selector);
        const matched = config.contains === undefined ? undefined : text.toLowerCase().includes(config.contains.toLowerCase());
        // `matched` is left out, not `undefined`, without a phrase: a patch refuses a nested `undefined`.
        const next = { ...state, hash, ...(matched !== undefined && { matched }) };

        // No baseline yet: remember how the page looks now and say nothing.
        if (state.hash === undefined) {
            return { fired: false, state: next };
        }

        const fired = config.contains === undefined ? hash !== state.hash : matched === true && state.matched !== true;

        if (!fired) {
            return { fired: false, state: next };
        }

        return {
            excerpt: cutText(text, PAGE_EXCERPT_CHARS),
            fired: true,
            fireKey: `page:${hash}`,
            state: next,
            summary: config.contains === undefined ? `The page changed: ${config.url}` : `The page now contains "${config.contains}": ${config.url}`,
        };
    },
};
