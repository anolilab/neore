import { parsePullRequestUrl } from "@neore/backend/source-control/pull-request-url";
import { isServerRepo, serverHostOf } from "@neore/backend/source-control/repo-address";

/** The most pull requests one attach call takes. The backend refuses more; the dialog says so before a call is made. */
export const MAX_PULL_REQUESTS_PER_ATTACH = 10;

export interface PullRequestAddressInput {
    number: number;
    repository: string;
}

const SEPARATOR = /[\s,]+/u;
// On the connector's host the owner starts with a letter or digit, as the host's own names do; a repository name may not be `.` or `..`.
const OWNED = /^[A-Za-z0-9][\w-]{0,38}\/(?!\.{1,2}$)[\w.-]{1,100}$/u;
const SHORTHAND = /^([^\s#!]{3,500})[#!](\d{1,12})$/u;

const parseToken = (token: string): PullRequestAddressInput | null => {
    if (token.startsWith("https://")) {
        return parsePullRequestUrl(token);
    }

    const [, repo = "", raw = ""] = SHORTHAND.exec(token) ?? [];
    const number = Number(raw);
    const isRepo = serverHostOf(repo) === null ? OWNED.test(repo) : isServerRepo(repo);

    // A number from 1: `#0` is not a pull request, and the backend refuses it, so the dialog says so here instead.
    return isRepo && Number.isSafeInteger(number) && number >= 1 ? { number, repository: repo } : null;
};

/**
 * Reads what the person typed: `owner/name#123`, the same with a server in front (`git.example.com/group/name#123`, or `!123`), or a
 * pull request's link, separated by spaces, commas or line breaks. A link names its host, so none is taken for another's.
 * Returns `null` when any token is not one of those, so nothing is sent for a half-understood list.
 */
export const parsePullRequestAddresses = (input: string): PullRequestAddressInput[] | null => {
    const addresses: PullRequestAddressInput[] = [];

    for (const token of input.split(SEPARATOR)) {
        if (token === "") {
            continue;
        }

        const address = parseToken(token);

        if (address === null) {
            return null;
        }

        addresses.push({ number: address.number, repository: address.repository });
    }

    return addresses;
};
