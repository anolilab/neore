import { parsePullRequestUrl } from "@neore/backend/source-control/pull-request-url";
import { serverHostOf } from "@neore/backend/source-control/repo-address";

/**
 * The pull request links the composer turns into a chip: a whole, plain link to a pull request's page or one of its tabs, on any host
 * the app can read one from. A query, a fragment (a link to a comment) or anything around the link stays plain text. Pure, so the
 * shapes are tested directly.
 *
 * The accepted text is the link exactly as written, and the label is derived from that text, never stored: nothing a
 * clipboard carries besides the link itself can change what a chip shows or opens. Anyone can run a server, so the label of a
 * repository outside the connector's host always starts with the server's name.
 */

/** A link made of these alone reads the same as text, in an address bar and in Markdown. */
const PLAIN_LINK = /^https:\/\/[\w.%:/~-]{1,2000}$/u;
/** The tabs a pull request's page has, on any of the hosts: a longer path is another page. */
const TAB = /\/(?:pull|pullrequest|merge_requests)\/\d+(?:\/(?:commits(?:\/[\da-f]{7,64})?|checks|diffs|files|pipelines))?\/?$/u;

export interface PullRequestLink {
    /** `owner/repo#123`, or `git.example.com/group/project!123`, from the link. */
    label: string;
    /** The link as it was written. */
    url: string;
}

/** The pull request `text` is wholly a link to, or `null`. No trimming: the link is the whole string. */
export const parsePullRequestLink = (text: string): PullRequestLink | null => {
    if (!PLAIN_LINK.test(text) || !TAB.test(text) || text.includes("/../") || text.includes("/./")) {
        return null;
    }

    const ref = parsePullRequestUrl(text);

    if (ref === null) {
        return null;
    }

    const sign = serverHostOf(ref.repository) !== null && text.includes("/-/merge_requests/") ? "!" : "#";

    return { label: `${ref.repository}${sign}${String(ref.number)}`, url: text };
};
