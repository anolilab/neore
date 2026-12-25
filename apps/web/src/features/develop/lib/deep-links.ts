import type { DiffSide } from "@neore/backend/source-control/types";
import type { DiffTarget } from "@neore/client-runtime";

import { safeExternalUrl } from "./format";

/**
 * The forms a change's page has, told apart by the address alone: the host gave it, and it is the only thing a link is built from.
 * `pull`: `…/pull/7`. `merge_request`: `…/-/merge_requests/7`. `pullrequest`: `…/_git/name/pullrequest/7`.
 */
type PageForm = "merge_request" | "pull" | "pullrequest";

const PAGES: ReadonlyArray<{ form: PageForm; pattern: RegExp }> = [
    { form: "merge_request", pattern: /^(https:\/\/[^/]+\/.+?\/-)\/merge_requests\/\d+\/?$/ },
    { form: "pullrequest", pattern: /^(https:\/\/[^/]+\/.+?\/_git\/[^/]+)\/pullrequest\/\d+\/?$/ },
    { form: "pull", pattern: /^(https:\/\/[^/]+\/.+?)\/pull\/\d+\/?$/ },
];
const COMMIT_ID = /^[\da-f]{7,64}$/i;
const TRAILING_SLASH = /\/$/;

/** `base`: what a commit's page hangs below. `page`: the change's page, with nothing after its number. */
export const pullPage = (pullUrl: string | null | undefined): { base: string; form: PageForm; page: string } | undefined => {
    const safe = safeExternalUrl(pullUrl);

    if (safe === undefined) {
        return undefined;
    }

    // The pull page is the path: a `/pull/7` inside a query or a fragment is no page, and a link built on it would not open one.
    const parsed = new URL(safe);

    if (parsed.search !== "" || parsed.hash !== "") {
        return undefined;
    }

    const page = `${parsed.origin}${parsed.pathname}`;

    for (const { form, pattern } of PAGES) {
        const base = pattern.exec(page)?.[1];

        if (base !== undefined) {
            return { base, form, page: page.replace(TRAILING_SLASH, "") };
        }
    }

    return undefined;
};

/** The host's page for one commit, built from the pull request's own address; `undefined` when that address has no known shape. */
export const commitUrl = (pullUrl: string | null | undefined, sha: string): string | undefined => {
    const page = pullPage(pullUrl);

    return page === undefined || !COMMIT_ID.test(sha) ? undefined : `${page.base}/commit/${sha}`;
};

const hexDigest = async (algorithm: "SHA-1" | "SHA-256", text: string): Promise<string> => {
    const digest = await crypto.subtle.digest(algorithm, new TextEncoder().encode(text));

    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/**
 * How the host names a file's block on its files page: `diff-<SHA-256 of the path>`, or the SHA-1 of the path alone. `undefined` where the
 * files page has no address for a line, so no line link is offered there.
 */
export const pathAnchor = async (path: string, form: PageForm | undefined): Promise<string | undefined> => {
    if (form === "pull") {
        return `diff-${await hexDigest("SHA-256", path)}`;
    }

    return form === "merge_request" ? await hexDigest("SHA-1", path) : undefined;
};

/**
 * What every line link of one file shares: the pull request's files page and the file's anchor (see {@link pathAnchor}). The
 * displayed patch comes from the host's list of the pull request's files, which spans every commit, so this is the page with the
 * same files and the same line numbers (a commit's own page lists only that commit's changes, against its parent). It follows the
 * pull request's latest head, not the commit the patch was read at. `undefined` when the pull request's address has no known shape.
 */
export const diffFileLink = (pullUrl: string | null | undefined, anchor: string): string | undefined => {
    const page = pullPage(pullUrl);

    switch (page?.form) {
        case "merge_request": {
            return `${page.page}/diffs#${anchor}`;
        }
        case "pull": {
            return `${page.page}/files#${anchor}`;
        }
        default: {
            return undefined;
        }
    }
};

const SIDE_LETTER: Record<DiffSide, string> = { new: "R", old: "L" };

/**
 * One line's link: the file's link (see {@link diffFileLink}), then `R` and the line on the new side or `L` on the old one; on a page
 * whose anchors count both files, the place the line has in each.
 */
export const diffLineUrl = (fileLink: string, { line, place, side }: DiffTarget): string =>
    fileLink.includes("/diffs#") ? `${fileLink}_${String(place.old)}_${String(place.new)}` : `${fileLink}${SIDE_LETTER[side]}${String(line)}`;
