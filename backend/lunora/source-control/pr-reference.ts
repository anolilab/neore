/**
 * A search query that names a pull request: `4127`, `#4127`, `pr 4127`, `owner/repo#12`, or its link (a `/files` or other
 * tab suffix included). Search lists the threads linked to it first. Only a query that is wholly one reference counts, so
 * "fix 4127 tests" still searches titles. Pure, so the shapes are tested directly (`pr-reference.test.ts`).
 */
import { GITHUB_WEB_ORIGIN, splitGithubRepo } from "./drivers/github";

export interface PullRequestReference {
    number: number;
    /** `owner/repo`, when the query names one. */
    repository?: string;
}

/** Above any real pull request number, and inside a safe integer. */
const MAX_NUMBER = 1_000_000_000;
const NUMBER = /^(?:pr\s*)?#?(\d{1,10})$/iu;
const REPOSITORY_NUMBER = /^([\w.-]+\/[\w.-]+)#(\d{1,10})$/u;
const WHITESPACE = /\s/u;
const LINK_PATH = /^\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,10})(?:\/[\w-]*)?\/?$/u;

const toReference = (digits: string, repo?: string): PullRequestReference | null => {
    const number = Number(digits);

    // The repository rules the links were saved under (`requireAddress`), so a query can only name what could be linked.
    if (number < 1 || number > MAX_NUMBER || (repo !== undefined && !splitGithubRepo(repo))) {
        return null;
    }

    // Links store the address lower-cased (`requireAddress`): the host does not tell `Octo/Hello` from `octo/hello`.
    return repo === undefined ? { number } : { number, repository: repo.toLowerCase() };
};

const fromLink = (query: string): PullRequestReference | null => {
    let url: URL;

    try {
        url = new URL(query);
    } catch {
        return null;
    }

    if (url.origin !== GITHUB_WEB_ORIGIN) {
        return null;
    }

    const match = LINK_PATH.exec(url.pathname);

    return match ? toReference(match[2] as string, match[1]) : null;
};

/** The pull request `query` names, or `null` when it is not wholly one reference. */
export const parsePullRequestReference = (query: string): PullRequestReference | null => {
    const trimmed = query.trim();
    const bare = NUMBER.exec(trimmed);

    if (bare) {
        return toReference(bare[1] as string);
    }

    const qualified = REPOSITORY_NUMBER.exec(trimmed);

    if (qualified) {
        return toReference(qualified[2] as string, qualified[1]);
    }

    // `URL` would fold text after a space into the query or fragment: a link with any whitespace in it is not one reference.
    return trimmed.startsWith("https://") && !WHITESPACE.test(trimmed) ? fromLink(trimmed) : null;
};
