/**
 * The pull request a link points at, on any host Develop reads: GitHub's `/pull/<n>`, GitLab's `/-/merge_requests/<n>` and Azure
 * DevOps' `/_git/<repository>/pullrequest/<n>`. The repository comes back as an address (`repo-address.ts`), so a server under a
 * folder needs no lookup: the folder is part of the path on both sides. Every pattern is linear. Pure.
 */
import { GITHUB_WEB_ORIGIN, splitGithubRepo } from "./drivers/github-address";
import { REPOSITORY_ADDRESS_MAX_CHARS } from "./repo-address";
import type { PullRequestRef } from "./types";

const GITHUB_ORIGINS: ReadonlySet<string> = new Set([GITHUB_WEB_ORIGIN, GITHUB_WEB_ORIGIN.replace("https://", "https://www.")]);
/** The pull request's page, or one of its tabs (`/files`, `/commits`, a commit under `/commits/<sha>`). */
const GITHUB_PATH = /^\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,16})(?:\/[\w-]*|\/commits\/[\da-f]{7,64})?\/?$/iu;
/** What follows the project's path: the merge request's page, or one of its tabs. */
const GITLAB_PAGE = /^merge_requests\/(\d{1,16})(?:\/[\w-]*)?\/?$/iu;
const AZURE_ORIGIN = "https://dev.azure.com";
/** The project is left out where the repository bears its name. */
const AZURE_PATH = /^\/([\w-]+)\/(?:([^/]+)\/)?_git\/([^/]+)\/pullrequest\/(\d{1,16})\/?$/iu;
const SEGMENT = /^(?!\.{1,2}$)[\w.][\w.-]*$/u;

const refOf = (repo: string, digits: string): PullRequestRef | null => {
    const number = Number(digits);

    return Number.isSafeInteger(number) && number >= 1 && repo.length <= REPOSITORY_ADDRESS_MAX_CHARS ? { number, repository: repo } : null;
};

const fromAzure = (url: URL): PullRequestRef | null => {
    const [, organization = "", project, repo = "", digits = ""] = AZURE_PATH.exec(url.pathname) ?? [];

    return repo === "" ? null : refOf([url.host, organization, project ?? repo, repo].join("/"), digits);
};

/** Any server may run GitLab: only its `/-/merge_requests/` pages count, in a project under at least one group. */
const fromGitlab = (url: URL): PullRequestRef | null => {
    const [project = "", page = "", ...more] = url.pathname.split("/-/");
    const segments = project.slice(1).split("/");
    const digits = GITLAB_PAGE.exec(page)?.[1];

    return digits !== undefined && more.length === 0 && url.hostname.includes(".") && segments.length >= 2 && segments.every((part) => SEGMENT.test(part))
        ? refOf(`${url.host}/${segments.join("/")}`, digits)
        : null;
};

/** `https` only, and no credentials in the address. */
export const parsePullRequestUrl = (link: string): PullRequestRef | null => {
    let url: URL;

    try {
        url = new URL(link);
    } catch {
        return null;
    }

    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
        return null;
    }

    if (GITHUB_ORIGINS.has(url.origin)) {
        const [, repo = "", digits = ""] = GITHUB_PATH.exec(url.pathname) ?? [];

        return splitGithubRepo(repo) ? refOf(repo, digits) : null;
    }

    return url.origin === AZURE_ORIGIN ? fromAzure(url) : fromGitlab(url);
};
