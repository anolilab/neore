/**
 * Reading issues from a Git host: the part of a driver (`HostDriver.issues`) the Issues page needs, whole or not there at all.
 * Reads only. A reader gets a `HostRequest` bound to the host's origin, as a driver does, so it cannot send the token
 * anywhere else.
 */
import type { IssueComment, IssueDetail, IssueFilter, IssueFilterOptions, IssuePage, IssueRef } from "./issue-types";
import type { HostRequest } from "./origin-fetch";
import type { CursorPage } from "./types";

export interface IssueReader {
    /** The issue with the first page of its comments, oldest first, in one request. */
    getIssue: (request: HostRequest, ref: IssueRef) => Promise<{ comments: CursorPage<IssueComment>; detail: IssueDetail }>;
    listComments: (request: HostRequest, ref: IssueRef, after: string | null) => Promise<CursorPage<IssueComment>>;
    listFilterOptions: (request: HostRequest, repo: string) => Promise<IssueFilterOptions>;
    /** One page of the matching issues, the most recently updated first. */
    listIssues: (request: HostRequest, filter: IssueFilter, after: string | null) => Promise<IssuePage>;
    /**
     * The newest comments, oldest first, in one request: where a long conversation stands now. Optional: without it a caller that wants
     * them pages from the start, and says so when it does not reach the end.
     */
    listNewestComments?: (request: HostRequest, ref: IssueRef) => Promise<IssueComment[]>;
    /** The repositories the person can reach that have issues, the most recently pushed first; one page. */
    listRepositories: (request: HostRequest) => Promise<string[]>;
}
