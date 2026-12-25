/**
 * Links to issues, and search queries that name one, for GitHub, GitLab, Azure DevOps, Linear and Jira. A link's `url` is BUILT from the
 * parsed parts, never the text it was read from, so a link the user clicks goes to the host and path that were parsed and
 * nowhere else. Every pattern is linear. Pure, so the shapes are tested directly (`issue-reference.test.ts`).
 */
import { GITHUB_WEB_ORIGIN, splitGithubRepo } from "./drivers/github-repo";
import { pathOnServer, serverHostOf } from "./repo-address";

export type IssueTracker = "azure" | "github" | "gitlab" | "jira" | "linear";

export interface IssueLink {
    hostOrigin: string;
    /** Lower-cased, what search looks up: `octo/hello#12`, `group/sub/project#12`, `eng-12`. */
    key: string;
    /** Where the tracker numbers its issues (not Jira and Linear), so `#12` finds it. */
    number?: number;
    tracker: IssueTracker;
    url: string;
}

/**
 * What a search query asks for: any issue with the number, or one key, narrowed to one address when the query was a link and to one host
 * when it named the server.
 */
export type IssueQuery = { hostOrigin?: string; key: string; url?: string } | { number: number };

/** A longer address is not stored. */
const MAX_URL_LENGTH = 500;

const WHITESPACE = /\s/u;
const HTTPS = /^https:\/\//iu;
const GITHUB_ORIGINS = new Set([GITHUB_WEB_ORIGIN, GITHUB_WEB_ORIGIN.replace("https://", "https://www.")]);
const GITHUB_PATH = /^\/([\w.-]+\/[\w.-]+)\/issues\/(\d{1,16})\/?$/u;
/** The part of a GitLab address after `/-/`: an issue, or the same one as a work item. */
const GITLAB_ISSUE = /^(?:issues|work_items)\/(\d{1,16})\/?$/u;
const AZURE_ORIGIN = "https://dev.azure.com";
/** A work item's own page. A name with a space is percent-encoded. */
const AZURE_PATH = /^\/([\w-]+)\/((?:[\w.~-]|%[\da-f]{2})+)\/_workitems\/edit\/(\d{1,16})\/?$/iu;
const PATH_SEGMENT = /^[\w.-]+$/u;
const LINEAR_PATH = /^\/([\w-]+)\/issue\/([a-z][a-z\d]{0,9}-\d{1,16})(?:\/[^/]*)?\/?$/iu;
const JIRA_HOST = /^[a-z\d-]+\.atlassian\.net$/u;
/** The issue's own page, or its page inside a project (`/jira/software/c/projects/ENG/issues/ENG-12`). */
const JIRA_PATH = /^\/(?:browse|jira\/[a-z]{1,20}\/(?:c\/)?projects\/\w{1,20}\/issues)\/([a-z]\w{0,19}-\d{1,16})\/?$/iu;
const JIRA_KEY = /^[a-z]\w{0,19}-\d{1,16}$/iu;

const NUMBER_QUERY = /^(?:issue\s*)?#?(\d{1,16})$/iu;
const PATH_NUMBER_QUERY = /^((?:[\w.-]+\/)+[\w.-]+)#(\d{1,16})$/u;

const isIssueNumber = (number: number): boolean => Number.isSafeInteger(number) && number >= 1;

const ISSUE_PAGE = { azure: "_workitems/edit", github: "issues", gitlab: "-/issues" } as const;

const numberedIssue = (tracker: keyof typeof ISSUE_PAGE, hostOrigin: string, path: string, digits: string): IssueLink | null => {
    const number = Number(digits);

    if (!isIssueNumber(number)) {
        return null;
    }

    // No host tells `Octo/Hello` from `octo/hello`, so one issue is one row however it was typed.
    const project = path.toLowerCase();

    return { hostOrigin, key: `${project}#${String(number)}`, number, tracker, url: `${hostOrigin}/${project}/${ISSUE_PAGE[tracker]}/${String(number)}` };
};

const keyedIssue = (tracker: "jira" | "linear", hostOrigin: string, page: string, issueKey: string): IssueLink => {
    return { hostOrigin, key: issueKey.toLowerCase(), tracker, url: `${hostOrigin}/${page}/${issueKey.toUpperCase()}` };
};

/** Any host may run GitLab: only its `/-/` issue pages count, in a project under at least one group. */
const fromGitlabUrl = (url: URL): IssueLink | null => {
    const [project = "", page = "", ...more] = url.pathname.split("/-/");
    const segments = project.slice(1).split("/");
    const match = GITLAB_ISSUE.exec(page);

    // `/groups/<group>/-/work_items/7` belongs to a group, not to a project: it has no issue page.
    return match && more.length === 0 && segments.length >= 2 && segments[0] !== "groups" && segments.every((segment) => PATH_SEGMENT.test(segment))
        ? numberedIssue("gitlab", url.origin, segments.join("/"), match[1] as string)
        : null;
};

const fromUrl = (url: URL): IssueLink | null => {
    if (GITHUB_ORIGINS.has(url.origin)) {
        const match = GITHUB_PATH.exec(url.pathname);

        return match && splitGithubRepo(match[1] as string) ? numberedIssue("github", GITHUB_WEB_ORIGIN, match[1] as string, match[2] as string) : null;
    }

    if (url.origin === "https://linear.app") {
        const match = LINEAR_PATH.exec(url.pathname);

        return match ? keyedIssue("linear", url.origin, `${(match[1] as string).toLowerCase()}/issue`, match[2] as string) : null;
    }

    if (url.origin === AZURE_ORIGIN) {
        const [, organization, project, digits] = AZURE_PATH.exec(url.pathname) ?? [];

        return digits === undefined ? null : numberedIssue("azure", url.origin, `${organization as string}/${project as string}`, digits);
    }

    if (JIRA_HOST.test(url.hostname) && url.port === "") {
        // A board or backlog page names the open issue in `selectedIssue`.
        const selected = url.searchParams.get("selectedIssue");
        const issueKey = JIRA_PATH.exec(url.pathname)?.[1] ?? (selected !== null && JIRA_KEY.test(selected) ? selected : undefined);

        return issueKey === undefined ? null : keyedIssue("jira", url.origin, "browse", issueKey);
    }

    return fromGitlabUrl(url);
};

/** The issue a link points at, or `null`. `https` only, and no credentials in the address. */
export const parseIssueLink = (link: string): IssueLink | null => {
    let url: URL;

    try {
        url = new URL(link);
    } catch {
        return null;
    }

    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
        return null;
    }

    const issue = fromUrl(url);

    return issue && issue.url.length <= MAX_URL_LENGTH ? issue : null;
};

/** Whether `issue` is the issue `number` of `repository`, as Develop addresses one. Azure DevOps numbers the issues of a project, not of a repository. */
export const isIssueOf = (issue: IssueLink, { number, repository }: { number: number; repository: string }): boolean => {
    const host = serverHostOf(repository);
    const path = host === null ? repository : pathOnServer(repository, host);
    const project = issue.tracker === "azure" ? path?.split("/").slice(0, 2).join("/") : path;

    return issue.hostOrigin === (host === null ? GITHUB_WEB_ORIGIN : `https://${host}`) && issue.key === `${project?.toLowerCase() ?? ""}#${String(number)}`;
};

/** Cheap test ahead of the parse: every address `parseIssueLink` accepts holds one of these. */
const mayHoldIssueLink = (text: string): boolean =>
    text.includes("/issue") || text.includes("/work_items/") || text.includes("/_workitems/") || text.includes("/browse/") || text.includes("selectedIssue=");

/**
 * An address in running text: ASCII without whitespace and without what Markdown or prose puts around a link. It so ends
 * where other text follows it directly, as in `„…/issues/12“` or `…/issues/12を見て`.
 */
const LINK_IN_TEXT = /https:\/\/[\w!#$%&*+,./:;=?@^~-]+/giu;
/** Opens the placeholder a masked sensitive term is stored as. */
const MASK_START = "\u{27E6}";
const TRAILING_PUNCTUATION = new Set(["!", "*", ",", ".", ":", ";", "?", "_", "~"]);

/** Walked from the end: a regular expression anchored there would retry at every start. */
const withoutTrailingPunctuation = (link: string): string => {
    let end = link.length;

    while (end > 0 && TRAILING_PUNCTUATION.has(link[end - 1] as string)) {
        end -= 1;
    }

    return link.slice(0, end);
};

/** The issues a text links to, in order, each once, at most `limit`. */
export const issueLinksInText = (text: string, limit: number): IssueLink[] => {
    if (!mayHoldIssueLink(text)) {
        return [];
    }

    const found = new Map<string, IssueLink>();

    for (const match of text.matchAll(LINK_IN_TEXT)) {
        const [candidate] = match;

        // A shared chat's row is stored masked: what is left of an address with a hidden part can name another issue.
        if (text.startsWith(MASK_START, match.index + candidate.length)) {
            continue;
        }

        const issue = parseIssueLink(withoutTrailingPunctuation(candidate));

        if (issue) {
            found.set(issue.url, issue);
        }

        if (found.size >= limit) {
            break;
        }
    }

    return [...found.values()];
};

/** The hosted trackers, beside every `*.atlassian.net` site. */
const AGENT_ISSUE_ORIGINS: ReadonlySet<string> = new Set([AZURE_ORIGIN, GITHUB_WEB_ORIGIN, "https://gitlab.com", "https://linear.app"]);

/**
 * The issue a link an AGENT gives points at, or why it may not be linked. Narrower than what the owner may paste: an agent
 * reads text that strangers wrote, and a link becomes something the owner clicks, so only the hosted trackers count. Any
 * host may run GitLab: a self-hosted one is the owner's to paste.
 */
export const readAgentIssueLink = (link: string): { issue: IssueLink } | { refusal: "not_an_issue" | "unsupported_host" } => {
    // A tool's input keeps a masked term's placeholder, and what is left of such an address names something else.
    const issue = link.includes(MASK_START) ? null : parseIssueLink(link);

    if (!issue) {
        return { refusal: "not_an_issue" };
    }

    // A port leaves the origin outside both rules.
    return AGENT_ISSUE_ORIGINS.has(issue.hostOrigin) || JIRA_HOST.test(issue.hostOrigin.replace("https://", "")) ? { issue } : { refusal: "unsupported_host" };
};

/** The issue a search query names, or `null` when it is not wholly one reference. */
export const parseIssueQuery = (query: string): IssueQuery | null => {
    const trimmed = query.trim();
    const bare = NUMBER_QUERY.exec(trimmed);

    if (bare) {
        const number = Number(bare[1]);

        return isIssueNumber(number) ? { number } : null;
    }

    const qualified = PATH_NUMBER_QUERY.exec(trimmed);

    if (qualified) {
        const number = Number(qualified[2]);

        if (!isIssueNumber(number)) {
            return null;
        }

        const path = (qualified[1] as string).toLowerCase();
        const host = serverHostOf(path);

        // A key holds the project's path alone; a query may name the server in front of it, as Develop does.
        return host === null
            ? { key: `${path}#${String(number)}` }
            : { hostOrigin: `https://${host}`, key: `${path.slice(host.length + 1)}#${String(number)}` };
    }

    if (JIRA_KEY.test(trimmed)) {
        return { key: trimmed.toLowerCase() };
    }

    // `URL` would fold text after a space into the query or fragment: a link with any whitespace in it is not one reference.
    const link = HTTPS.test(trimmed) && !WHITESPACE.test(trimmed) ? parseIssueLink(trimmed) : null;

    return link ? { key: link.key, url: link.url } : null;
};

/** The two parts of a reference, named as a pull request names its own: `octo/hello` and 12, or `ENG` and 12. */
export const issuePartsOf = (reference: string): { number: number; repository: string } => {
    const at = Math.max(reference.lastIndexOf("#"), reference.lastIndexOf("-"));

    return { number: Number(reference.slice(at + 1)), repository: reference.slice(0, at) };
};

/** How an issue is named: `octo/hello#12`, or the tracker's own `ENG-12`. */
export const issueReferenceOf = (issue: { key: string; number?: number }): string => (issue.number === undefined ? issue.key.toUpperCase() : issue.key);
