/**
 * The pull request links the composer turns into a chip. Only the source control host the app supports (GitHub) is
 * recognised, and only a whole, plain link to a pull request page or one of its tabs: a query, a fragment (a link to a
 * comment), a port or any other host stays plain text. Pure, so the shapes are tested directly.
 *
 * The accepted text is the link exactly as written, and the label is derived from that text, never stored: nothing a
 * clipboard carries besides the link itself can change what a chip shows or opens.
 */

/** The page and what may follow its number; the host's own name rules for owner and repository. */
const PULL_REQUEST_LINK = /^https:\/\/(?:www\.)?github\.com\/([A-Za-z\d][\w-]{0,38})\/([\w.-]{1,100})\/pull\/(\d{1,12})([\w/-]*)$/u;
/** The pull request's page, or one of its tabs (`/files`, `/checks`, `/commits`, a commit under `/commits/<sha>`). */
const TAB = /^(?:\/(?:commits(?:\/[\da-f]{7,64})?|files|checks))?\/?$/u;

export interface PullRequestLink {
    /** `owner/repo#123`, from the link. */
    label: string;
    /** The link as it was written. */
    url: string;
}

/** The pull request `text` is wholly a link to, or `null`. No trimming: the link is the whole string. */
export const parsePullRequestLink = (text: string): PullRequestLink | null => {
    const match = PULL_REQUEST_LINK.exec(text);

    if (match === null) {
        return null;
    }

    const [, owner, repo, digits, tab] = match;
    const number = Number(digits);

    // A pull request number starts at 1, and a repository is never named `.` or `..`.
    if (owner === undefined || repo === undefined || repo === "." || repo === ".." || !Number.isSafeInteger(number) || number < 1 || !TAB.test(tab ?? "")) {
        return null;
    }

    return { label: `${owner}/${repo}#${String(number)}`, url: text };
};
