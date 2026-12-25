/**
 * The host-neutral shapes of issue reading, shared by the reader, its procedures and the page. Every text in them (titles,
 * bodies, labels, names) is written by whoever can open an issue on the host: untrusted, shown as text.
 */
import type { CursorPage } from "./types";

export const ISSUE_STATES = ["open", "closed", "all"] as const;

export type IssueStateFilter = (typeof ISSUE_STATES)[number];

/** The signed-in person, in a person filter. No host lets a login start with `@`, so this never names an account. */
export const ISSUE_ME = "@me";
/** Issues nobody is assigned to, in the assignee filter. */
export const ISSUE_NOBODY = "@none";

export const ISSUE_TEXT_MAX_CHARS = 200;
export const ISSUE_LABELS_MAX = 10;
export const ISSUE_LABEL_MAX_CHARS = 100;

/** The host's query language takes a 32-bit number. */
export const ISSUE_NUMBER_MAX = 2_147_483_647;

const LOGIN = /^[A-Za-z0-9][\w.-]{0,99}(?:\[bot\])?$/u;
/** The account name of a host that uses the email address for it. */
const EMAIL = /^[\w.+-]{1,64}@[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/u;

/** Whether `value` can be filtered on as a person: a login, or the signed-in person. */
export const isIssuePerson = (value: string): boolean => value === ISSUE_ME || LOGIN.test(value) || EMAIL.test(value);

export interface IssueFilter {
    /** A login, {@link ISSUE_ME} or {@link ISSUE_NOBODY}. */
    assignee?: string;
    /** A login or {@link ISSUE_ME}. */
    author?: string;
    /** An issue must carry every one of them. */
    labels: string[];
    repository: string;
    state: IssueStateFilter;
    /** Plain words, never the host's search syntax. */
    text?: string;
}

export interface IssueRef {
    number: number;
    repository: string;
}

export interface IssueLabel {
    /** Six hex digits, or `null` when the host names no usable colour. */
    color: string | null;
    name: string;
}

export interface IssueSummary {
    assignees: string[];
    authorLogin: string;
    /** Why a closed issue was closed, when the host says. */
    closedAs: "completed" | "duplicate" | "not_planned" | null;
    commentCount: number;
    createdAt: number;
    labels: IssueLabel[];
    number: number;
    /** Open pull requests that would close it: somebody is on it already. */
    openPullRequests: number;
    state: "closed" | "open";
    title: string;
    updatedAt: number;
    url: string;
}

export interface IssuePage extends CursorPage<IssueSummary> {
    /** `false` when the repository has issues turned off: an empty list then means something else. */
    issuesEnabled: boolean;
    /** The host's own spelling of the repository, which a renamed one answers with. */
    repository: string;
    total: number;
    /** More match than the host will ever list for one search. */
    truncated: boolean;
}

export interface IssueComment {
    authorLogin: string;
    body: string;
    bodyTruncated: boolean;
    createdAt: number;
    /** Hidden on the host by a maintainer; its text is not sent. */
    hidden: boolean;
    id: string;
}

/** A pull request that closes the issue when it merges. */
export interface IssuePullRequest {
    number: number;
    repository: string;
    state: "closed" | "draft" | "merged" | "open";
    title: string;
}

export interface IssueDetail extends IssueSummary {
    body: string;
    bodyTruncated: boolean;
    milestone: string | null;
    pullRequests: IssuePullRequest[];
    repository: string;
}

/** What the filters can offer before anything is typed. A list is cut at the host's page, so a value not on it can still be typed. */
export interface IssueFilterOptions {
    labels: IssueLabel[];
    people: string[];
}
