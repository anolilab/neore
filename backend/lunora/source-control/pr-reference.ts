/**
 * A search query that names a pull request: `4127`, `#4127`, `!4127`, `pr 4127`, `owner/repo#12`, `gitlab.com/group/project!12`, or its link (a `/files` or other
 * tab suffix included). Search lists the threads linked to it first. Only a query that is wholly one reference counts, so
 * "fix 4127 tests" still searches titles. Pure, so the shapes are tested directly (`pr-reference.test.ts`).
 */
import { splitGithubRepo } from "./drivers/github-address";
import { parsePullRequestUrl } from "./pull-request-url";
import { isServerRepo, serverHostOf } from "./repo-address";

export interface PullRequestReference {
    number: number;
    /** `owner/repo`, when the query names one. */
    repository?: string;
}

const NUMBER = /^(?:[mp]r\s*)?[!#]?(\d{1,16})$/iu;
const REPOSITORY_NUMBER = /^([\w.:%~-]+(?:\/[\w.%~-]+)+)[!#](\d{1,16})$/u;
const WHITESPACE = /\s/u;
const HTTPS = /^https:\/\//iu;
const toReference = (digits: string, repo?: string): PullRequestReference | null => {
    const number = Number(digits);

    // The repository rules the links were saved under (`requireAddress`), so a query can only name what could be linked.
    // Any number a link can be saved with (`requireAddress`: a positive safe integer).
    if (!Number.isSafeInteger(number) || number < 1 || (repo !== undefined && (serverHostOf(repo) === null ? !splitGithubRepo(repo) : !isServerRepo(repo)))) {
        return null;
    }

    // Links store the address lower-cased (`requireAddress`): no host tells `Octo/Hello` from `octo/hello`.
    return repo === undefined ? { number } : { number, repository: repo.toLowerCase() };
};

const fromLink = (query: string): PullRequestReference | null => {
    const ref = parsePullRequestUrl(query);

    return ref && toReference(String(ref.number), ref.repository);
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
    return HTTPS.test(trimmed) && !WHITESPACE.test(trimmed) ? fromLink(trimmed) : null;
};
