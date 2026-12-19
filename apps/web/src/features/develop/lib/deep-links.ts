import type { DiffSide } from "@neore/backend/source-control/types";

import { safeExternalUrl } from "./format";

/** `https://host/owner/name/pull/7`: the origin and repository path of a pull request page, and nothing after its number. */
const PULL_PAGE = /^(https:\/\/[^/]+\/.+?)\/pull\/\d+\/?$/;
const COMMIT_ID = /^[\da-f]{7,64}$/i;
const TRAILING_SLASH = /\/$/;

export const pullPage = (pullUrl: string | null | undefined): { base: string; page: string } | undefined => {
    const safe = safeExternalUrl(pullUrl);

    if (safe === undefined) {
        return undefined;
    }

    // The pull page is the path: a `/pull/7` inside a query or a fragment is no page, and a link built on it would not open one.
    const parsed = new URL(safe);

    if (parsed.search !== "" || parsed.hash !== "") {
        return undefined;
    }

    const base = PULL_PAGE.exec(`${parsed.origin}${parsed.pathname}`)?.[1];

    return base === undefined ? undefined : { base, page: `${parsed.origin}${parsed.pathname}`.replace(TRAILING_SLASH, "") };
};

/** The host's page for one commit, built from the pull request's own address; `undefined` when that address has no known shape. */
export const commitUrl = (pullUrl: string | null | undefined, sha: string): string | undefined => {
    const page = pullPage(pullUrl);

    return page === undefined || !COMMIT_ID.test(sha) ? undefined : `${page.base}/commit/${sha}`;
};

/** The host names a file's block on the files page by the SHA-256 of its path: `diff-<hex>`. */
export const pathAnchor = async (path: string): Promise<string> => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path));

    return `diff-${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
};

/**
 * What every line link of one file shares: the pull request's files page and the file's anchor (see {@link pathAnchor}). The
 * displayed patch comes from the host's list of the pull request's files, which spans every commit, so this is the page with the
 * same files and the same line numbers (a commit's own page lists only that commit's changes, against its parent). It follows the
 * pull request's latest head, not the commit the patch was read at. `undefined` when the pull request's address has no known shape.
 */
export const diffFileLink = (pullUrl: string | null | undefined, anchor: string): string | undefined => {
    const page = pullPage(pullUrl);

    return page === undefined ? undefined : `${page.page}/files#${anchor}`;
};

/** One line's link: the file's link (see {@link diffFileLink}), then `R` and the line on the new side or `L` on the old one. */
export const diffLineUrl = (fileLink: string, side: DiffSide, line: number): string => `${fileLink}${side === "old" ? "L" : "R"}${String(line)}`;
