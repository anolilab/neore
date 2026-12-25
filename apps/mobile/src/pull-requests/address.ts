import type { PullRequestRef } from "@neore/backend/source-control/types";

/** The route of one pull request. The repository's own slashes stay path segments (`/pull-requests/owner/name/12`); each one is encoded. */
export const pullRequestHref = ({ number, repository }: PullRequestRef): `/pull-requests/${string}` =>
    `/pull-requests/${repository
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/")}/${String(number)}`;

const PULL_REQUEST_NUMBER = /^[1-9]\d{0,9}$/u;

/** The pull request a route names, or `undefined` for a link that names none: the last segment is the number, the rest the repository. */
export const addressFromRoute = (segments: ReadonlyArray<string> | string | undefined): PullRequestRef | undefined => {
    const parts = typeof segments === "string" ? segments.split("/") : segments ?? [];
    const number = parts.at(-1) ?? "";
    const path = parts.slice(0, -1);

    if (path.length < 2 || path.includes("") || !PULL_REQUEST_NUMBER.test(number)) {
        return undefined;
    }

    return { number: Number(number), repository: path.join("/") };
};

const HTTPS_ADDRESS = /^https:\/\/\S+$/iu;

/** A host's address, kept only when it is a plain https one: it is the host's own text. */
export const httpsUrl = (url: string): string | undefined => {
    if (HTTPS_ADDRESS.test(url)) {
        return url;
    }

    return undefined;
};
