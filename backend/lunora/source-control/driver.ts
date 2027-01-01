/**
 * One driver per Git host, behind one interface. A driver turns the host's API
 * into the host-neutral shapes of `types.ts`, and declares what it can do in a
 * capability report. Every write is one the user asked for; a driver never
 * writes on its own.
 *
 * The caller hands a driver a `HostRequest` bound to the host's origin, so a
 * driver cannot send the token anywhere else.
 */
import type { ChangedFileReader } from "./file-at-head";
import type { HostKind } from "./identity";
import type { IssueReader } from "./issue-reader";
import type { HostRequest } from "./origin-fetch";
import type { RepoFileReader } from "./repo-files";
import type {
    BranchComparison,
    CheckLog,
    CheckSummary,
    CommitPage,
    RevertPullRequestResult,
    CursorPage,
    Discussion,
    FilePage,
    PullComparison,
    HostCheckout,
    HostRemotes,
    HostTextRules,
    HostView,
    InboxPage,
    InboxSection,
    BackgroundMerge,
    LabelsAndReviewers,
    LabelsAndReviewersChange,
    MergedPullRequest,
    MergeMethod,
    MergeRequest,
    MergeStatus,
    PullRequestDetail,
    PullRequestEdit,
    PullRequestRef,
    PullRequestReview,
    PullRequestStack,
    QueueFact,
    RepoPoll,
    RunAwaitingApproval,
    ReviewSubmission,
    ReviewThread,
    SubmittedReview,
    ViewedFile,
} from "./types";

/** The one write a coding agent asks a host for: a pull request for a branch that is already pushed. */
export interface CreatePullRequestInput {
    base: string;
    body: string;
    head: string;
    /** `owner/name`: the host's own way of naming a repository. */
    repository: string;
    title: string;
}

/** How `git` itself reaches a host over https with a person's token, sent as the password of a Basic sign-in. */
export interface GitAccess {
    /** Where a repository is cloned from and pushed to. It lies under the driver's `webOrigin`, and the token goes nowhere above that. */
    cloneUrl: (repo: string) => string;
    /** Whether git may follow a redirect while it carries the token. Only where the host moves a renamed repository that way. */
    followRedirects: boolean;
    /** The user name the host wants beside a token; empty for a host that wants none. */
    user: string;
}

export interface CreatedPullRequest {
    /** The host's web page for the pull request it opened. */
    url: string;
}

/** What a reviews read may be asked for beyond the newest ones. */
export interface ListReviewsOptions {
    /** Name the commit of each verdict (`commitSha`) even where that takes the host another request. */
    commits?: boolean;
    /**
     * Read every page of reviews, up to the driver's bound, instead of the newest ones only. A PR with more pages than the bound
     * falls back to the newest-and-seen reading, so `total` then exceeds what was listed.
     */
    readAll?: boolean;
    /** A review id the caller has seen: the read goes back until it is listed, within the driver's bound. */
    seenId?: string;
}

/**
 * Every `repository` a driver takes or returns is the address of `repo-address.ts`: `owner/name` on the connector's host,
 * the server's own address and the project's path (`gitlab.com/group/project`) on a server the person connected.
 */
export interface HostDriver {
    /** The host's API origin: the only place a token for this driver is sent. */
    readonly apiOrigin: string;
    /** Lets one run the host holds back start. Only a run {@link HostDriver.listRunsAwaitingApproval} names for the head the person saw. */
    approveRun?: (request: HostRequest, ref: PullRequestRef, runId: string) => Promise<void>;
    /** The `Authorization` header the host's API takes for a token; `Bearer <token>` when left out. */
    readonly authorization?: (token: string) => string;
    /** Reads one changed file whole. Optional, with `pullRequest.fileText`. */
    readonly changedFiles?: ChangedFileReader;
    /**
     * Changes labels and reviewers in as few calls as the host takes, then reads them again: what comes back is what the host has. A
     * label the repository does not have is refused where the host would make it up. Optional, with `labels.edit`.
     */
    changeLabelsAndReviewers?: (request: HostRequest, ref: PullRequestRef, change: LabelsAndReviewersChange) => Promise<LabelsAndReviewers>;
    /** How git reaches this pull request. Asks nothing. */
    checkoutOf: (ref: PullRequestRef) => HostCheckout;
    /**
     * Compares the head commit `headSha` with the base branch `baseBranch` of the pull request's repository. By the commit,
     * not the head's branch name: a fork's branch is not in this repository, its commit is in the host's network.
     */
    compareWithBase: (request: HostRequest, ref: PullRequestRef, baseBranch: string, headSha: string) => Promise<BranchComparison>;
    /**
     * Opens a pull request for an already-pushed branch, and answers its web page.
     * Optional: a driver whose host cannot open one leaves it undeclared, and
     * `pullRequest.create` reads as unsupported.
     */
    createPullRequest?: (request: HostRequest, input: CreatePullRequestInput) => Promise<CreatedPullRequest>;
    /** The longest description a pull request takes, on a host that takes less than we write. */
    readonly descriptionMaxChars?: number;
    /**
     * Rewrites one of the signed-in user's own comments (`ThreadComment.canEdit`), by the id its list gave. `bodyAtRead` is the text the
     * person started from: the driver reads the comment again and refuses (409, `COMMENT_CHANGED_REASON`) when it is no longer that.
     */
    editComment?: (request: HostRequest, ref: PullRequestRef, commentId: string, edit: { body: string; bodyAtRead: string }) => Promise<void>;
    /** Changes the title and/or description; a field left out stays as it is. */
    /** `beforeWrite` runs after the node lookup, right before the mutation: the caller's last check, and the point from which the write may have happened. */
    editPullRequest: (request: HostRequest, ref: PullRequestRef, edit: PullRequestEdit, beforeWrite?: () => Promise<void>) => Promise<void>;
    /** Reads the repository's files at a commit. Optional, with `repository.readFiles`. */
    readonly files?: RepoFileReader;
    /**
     * The open pull request already made from `head` (a branch of `repository`), if any. Asked before a create, so a
     * create whose answer was lost and is retried records the pull request the host holds instead of opening another.
     */
    findOpenPullRequest?: (request: HostRequest, input: { head: string; repository: string }) => Promise<CreatedPullRequest | undefined>;
    /** The commit `branch` of `repo` points at now; `undefined` for a name the host cannot be asked about. */
    getBranchSha: (request: HostRequest, repo: string, branch: string) => Promise<string | undefined>;
    /** The branch a pull request is opened against by default. A repository without a commit has none, which is refused (422). */
    getDefaultBranch: (request: HostRequest, repo: string) => Promise<string>;
    getMergeStatus: (request: HostRequest, ref: PullRequestRef) => Promise<MergeStatus>;
    getPullRequest: (request: HostRequest, ref: PullRequestRef) => Promise<PullRequestDetail>;
    /** Optional: without it a repository of this host is cloned with no credential, and nothing is pushed to it. */
    readonly git?: GitAccess;
    /** The request headers the host's API wants, besides the token. */
    readonly headers: Record<string, string>;
    /** Whether `login` has the shape of a reviewer login on this host (not whether the account exists). */
    isReviewerLogin: (login: string) => boolean;
    /** Reads the host's issues. Optional, with `issues.read`. */
    readonly issues?: IssueReader;
    readonly kind: HostKind;
    /** One bounded page of the head's checks, or up to `maxPages` of them (`CheckSummary.total` says how many there are). */
    listChecks: (request: HostRequest, ref: PullRequestRef, headSha: string, maxPages?: number) => Promise<CheckSummary>;
    listCommits: (request: HostRequest, ref: PullRequestRef, page: number) => Promise<CommitPage>;
    /** The comments on the pull request as a whole, oldest first: those on no file. Optional, with `pullRequest.conversation`. */
    listDiscussions?: (request: HostRequest, ref: PullRequestRef, after: string | null) => Promise<CursorPage<Discussion>>;
    listFiles: (request: HostRequest, ref: PullRequestRef, page: number) => Promise<FilePage>;
    listInbox: (request: HostRequest, section: InboxSection, page: number) => Promise<InboxPage>;
    /** The facts the review queue orders the first 50 pull requests of a section by, in ONE call. Optional, with `inbox.reasons`. */
    listQueueFacts?: (request: HostRequest, section: InboxSection) => Promise<QueueFact[]>;
    /**
     * The newest submitted reviews (verdict and top-level text), newest first, and how many there are in all. With `seenId`,
     * the read goes back until that review is listed, within a bound.
     */
    listReviews: (request: HostRequest, ref: PullRequestRef, options?: ListReviewsOptions) => Promise<{ items: PullRequestReview[]; total: number }>;
    /** The runs of the head commit the host holds until someone lets them start (a first change from a fork). Optional, with `checks.approveRuns`. */
    listRunsAwaitingApproval?: (request: HostRequest, ref: PullRequestRef, headSha: string) => Promise<RunAwaitingApproval[]>;
    /** The review conversation: threads of line comments, with their replies. */
    listThreads: (request: HostRequest, ref: PullRequestRef, after: string | null) => Promise<CursorPage<ReviewThread>>;
    /** Which files the reviewer has marked viewed on the host. A host that keeps no marks has {@link HostDriver.readFileVersions} instead. */
    listViewed?: (request: HostRequest, ref: PullRequestRef, after: string | null) => Promise<CursorPage<ViewedFile>>;
    /**
     * Merges now, in ONE host call that names the head the person saw; the host's rules may refuse it. The call checks only the head, so
     * `beforeWrite` runs immediately before it (after the head is validated): the caller's base check, which narrows the window to the write.
     * Asked to delete the source branch, it refuses before the merge unless `getMergeStatus` would offer that.
     */
    mergePullRequest: (request: HostRequest, ref: PullRequestRef, merge: MergeRequest, beforeWrite?: () => Promise<void>) => Promise<MergedPullRequest>;
    /**
     * Asks the host to merge a pull request of a stack and every open one below it, in the background, pinned to the head of `ref`.
     * The host's own rules always apply: there is no way to ask it to bypass them. `beforeWrite` runs immediately before the call:
     * the caller re-reads the stack there. Optional, with `merge.stack`.
     */
    mergeStack?: (request: HostRequest, ref: PullRequestRef, merge: MergeRequest, beforeWrite?: () => Promise<void>) => Promise<BackgroundMerge>;
    /**
     * When the newest comment by someone else was written or edited, if that is after `since` (epoch ms): one page of what changed. A
     * bot's comments, the host's own notes and the signed-in user's never count.
     */
    newestNoteAt: (request: HostRequest, ref: PullRequestRef, since: number) => Promise<number | null>;
    /**
     * The repository's address as rows and links hold it, or `null` when it is not one of this host. Nothing
     * is checked against the host: whether the user can see the repository is the first poll's answer.
     */
    normalizeRepository: (input: string) => string | null;
    /**
     * One conditional read of a repository's open pull requests for the review requests addressed to the signed-in
     * user. With the `etag` of the last read an unchanged list is ONE request the host does not count, and `login`
     * spares the call that finds out who is signed in.
     */
    pollReviewRequests: (request: HostRequest, repo: string, known: { etag: string | null; login: string | null }) => Promise<RepoPoll>;
    /** Adds a comment to the pull request as a whole. Optional, with `pullRequest.conversation`. */
    postComment?: (request: HostRequest, ref: PullRequestRef, body: string) => Promise<{ id: string }>;
    /** The pull request's page on the host, built from its address. */
    pullRequestUrl: (ref: PullRequestRef) => string;
    /** Where a background merge `mergeStack` started stands now, by the id the host gave it. Optional, with `merge.stack`. */
    readBackgroundMerge?: (request: HostRequest, ref: PullRequestRef, id: string) => Promise<BackgroundMerge>;
    /** The part of one check's log that says why it failed, cut to `maxChars`. The caller picks the check from `listChecks` of the head it read. */
    readCheckLog: (request: HostRequest, ref: PullRequestRef, checkId: string, maxChars: number, timeoutMs?: number) => Promise<CheckLog>;
    /** The comparison the pull request is at right now (its head commit and its base branch and commit): what a files read is checked against. */
    readComparison: (request: HostRequest, ref: PullRequestRef) => Promise<PullComparison>;
    /**
     * What names the content each of `paths` has at the head: the same id is the same content, and a deleted file has one of its own.
     * A path the host names nothing for is left out. For a host without viewed marks, which Neore then keeps itself (`viewed-marks.ts`).
     */
    readFileVersions?: (
        request: HostRequest,
        ref: PullRequestRef,
        at: { baseSha: string; headSha: string },
        paths: ReadonlyArray<string>,
    ) => Promise<ReadonlyMap<string, string>>;
    /** The login the token belongs to; one host call at most for each `request`. */
    readLogin: (request: HostRequest) => Promise<string>;
    /**
     * The stack the pull request is in, every member from the bottom up, or `null` when it is in none. A stack that cannot be read in
     * full (a member missing, an order that is not the chain of branches) throws: nothing is ever merged from part of one.
     */
    readStack?: (request: HostRequest, ref: PullRequestRef) => Promise<PullRequestStack | null>;
    /**
     * Reads one image or video that was uploaded with the text of this pull request: `commentId` names the comment, or `null` for the
     * description. An address that is not an upload of this pull request's repository is refused before the host is asked. An answer with
     * a `location` names where the file is: it is fetched without the token. Optional, with `pullRequest.media`.
     */
    readUpload?: (
        request: HostRequest,
        ref: PullRequestRef,
        upload: { commentId: string | null; url: string },
        options: { range?: string; timeoutMs: number },
    ) => Promise<Response>;
    /** What a clone of the repository may have as its origin. Asks nothing. */
    remotesOf: (repo: string) => HostRemotes;
    /** Posts a reply to the thread `commentId` belongs to, at once. */
    replyToThread: (request: HostRequest, ref: PullRequestRef, commentId: string, body: string) => Promise<{ id: string }>;
    /** Adds reviewers by login to the ones already requested. */
    requestReviewers: (request: HostRequest, ref: PullRequestRef, logins: string[]) => Promise<void>;
    /** Re-runs the narrowest scope the host offers for one check: a single job, not its whole workflow. */
    rerunCheck: (request: HostRequest, ref: PullRequestRef, checkId: string) => Promise<void>;
    /** Re-runs every failed job of one group in ONE host call: a group's jobs cannot be re-run one by one once one runs. */
    rerunFailedOfGroup?: (request: HostRequest, ref: PullRequestRef, groupId: string) => Promise<void>;
    /**
     * The group a check re-runs with (a workflow run whose jobs the host re-runs together), or `null` for a check that
     * re-runs alone. Optional: a host without such groups leaves it out, and each check re-runs on its own.
     */
    rerunGroupOf?: (request: HostRequest, ref: PullRequestRef, checkId: string) => Promise<string | null>;
    /**
     * The ids of the jobs {@link HostDriver.rerunFailedOfGroup} would re-run (failed and cancelled), or `null` when they
     * cannot all be listed: the grouped call is used only when these are exactly the checks chosen.
     */
    rerunnableOfGroup?: (request: HostRequest, ref: PullRequestRef, groupId: string) => Promise<string[] | null>;
    /** Opens a pull request that reverts a merged one; the host's rules may refuse it. */
    revertPullRequest: (request: HostRequest, ref: PullRequestRef, revert: PullRequestEdit) => Promise<RevertPullRequestResult>;
    /**
     * One submitted review by id, in ONE request: when the host submitted it (epoch ms; 0 when it names no time). A review that is gone
     * rejects with the host's not-found error, like any other read. Used to tell a seen review beyond the window of `listReviews`
     * from a deleted one, and to order the listed reviews against it.
     */
    reviewSubmittedAt: (request: HostRequest, ref: PullRequestRef, reviewId: string) => Promise<number>;
    /**
     * Turns auto-merge on (merging `headSha` with `method` once the host's rules are met) or off. The host's enabling mutation checks only
     * the head, so `beforeWrite` runs after the lookup the mutation needs and immediately before it (turning it on or off).
     */
    setAutoMerge: (
        request: HostRequest,
        ref: PullRequestRef,
        enabled: boolean,
        method: MergeMethod,
        headSha: string,
        beforeWrite?: () => Promise<void>,
    ) => Promise<void>;
    /** Lets the repository's maintainers push to the branch of a pull request from another repository, or stops it. With `pullRequest.maintainerEdits`. */
    setMaintainerEdits?: (request: HostRequest, ref: PullRequestRef, allowed: boolean) => Promise<void>;
    setThreadResolved: (request: HostRequest, ref: PullRequestRef, threadId: string, resolved: boolean) => Promise<void>;
    /**
     * Marks a file viewed or not. The host's mutation names no revision, so it cannot be held to one host-side: `beforeWrite` runs after
     * every lookup the mutation needs and immediately before it, so a check made there leaves one request's time for the pull request to move.
     * Declared together with {@link HostDriver.listViewed}.
     */
    setViewed?: (request: HostRequest, ref: PullRequestRef, path: string, viewed: boolean, beforeWrite?: () => Promise<void>) => Promise<void>;
    /**
     * Posts the whole review in ONE host call, and returns it only when the host confirmed it. A host without a batched review
     * (`review.batchedSubmit` is `synthetic`) takes it in parts, the comments first: one that stops after some of them are posted
     * answers with `stopped`, and one that stops before throws as ever.
     */
    submitReview: (request: HostRequest, ref: PullRequestRef, submission: ReviewSubmission) => Promise<SubmittedReview>;
    /** How texts about this repository read on the host. Asks nothing. */
    textRules: (repo: string) => HostTextRules;
    /** What a UI needs to word and gate this host, without naming it. */
    readonly view: HostView;
    /** How this host signs a webhook delivery (the names the trigger webhooks use), or `null` when it has none we can verify. */
    readonly webhookScheme: "basic" | "gitlab-token" | "native" | null;
    /**
     * Where the host's pages start, without a slash at the end: a link a host returns is kept only when it lies under it. The origin,
     * and the folder of a server that is mounted under one.
     */
    readonly webOrigin: string;
}
