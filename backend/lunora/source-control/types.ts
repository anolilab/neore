/**
 * Host-neutral shapes a driver returns. Host ids and addressing stay inside the
 * driver; everything here reads the same for every host. Times are epoch
 * milliseconds. Every string that came from the host (titles, bodies, branch
 * and check names, patches) is untrusted text: render it as text.
 */
import type { HostCapabilityReport } from "./capabilities";
import type { HostApiError } from "./origin-fetch";

export const INBOX_SECTIONS = ["needsMyReview", "mine", "readyToMerge", "drafts"] as const;

export type InboxSection = (typeof INBOX_SECTIONS)[number];

/** A pull request (or merge request) by repository path and number. */
export interface PullRequestRef {
    number: number;
    /** `owner/name`, or the path the host's identity parser produced. */
    repository: string;
}

export interface PullRequestSummary extends PullRequestRef {
    authorLogin: string;
    commentCount: number;
    createdAt: number;
    draft: boolean;
    labels: string[];
    title: string;
    updatedAt: number;
    url: string;
}

export interface InboxPage {
    hasMore: boolean;
    items: PullRequestSummary[];
    page: number;
    /** What the host reports as matching; the list may stop earlier at the host's own search ceiling. */
    total: number;
}

export type QueueCheckState = "failing" | "none" | "passing" | "pending" | "unknown";

/**
 * What the review queue orders a pull request by, read for a whole list in one call. Anything the host did not say is `unknown` or
 * `null`, never a default that reads as good news.
 */
export interface QueueFact extends PullRequestRef {
    /** When the newest request for a review that names the person was made; `null` when it was a team's, or the host does not say. */
    askedAt: number | null;
    changedFiles: number | null;
    checks: QueueCheckState;
    decision: "approved" | "changes_requested" | "review_required" | null;
    mergeState: MergeState;
    /** The person's own latest verdict, and whether it was given on the head as it is now. */
    ownVerdict: { isForHead: boolean; state: "approved" | "changes_requested" | "commented" } | null;
}

/** What a conditional poll of one repository found. `not_modified` carries nothing: the caller keeps what it holds. */
export type RepoPoll =
    | { status: "not_modified" }
    | {
          /** The validator to send next time; `null` when the host sent none, so every poll then reads the list in full. */
          etag: string | null;
          /** The signed-in login the list was matched against: stored by the caller, so a poll that finds nothing new never asks for it. */
          login: string;
          /** Open pull requests, not drafts, that name the signed-in user as a requested reviewer (page one of the host's list). */
          requested: PullRequestSummary[];
          status: "changed";
      };

export interface PullRequestDetail extends PullRequestRef {
    additions: number;
    authorLogin: string;
    baseBranch: string;
    /** The commit the base branch stood at when the pull request was read; with the head it names the comparison. */
    baseSha?: string;
    body: string;
    bodyTruncated: boolean;
    changedFiles: number;
    commitCount: number;
    createdAt: number;
    deletions: number;
    draft: boolean;
    headBranch: string;
    /**
     * Whether the head branch lives in this same repository, by the host's repository identity: `false` for a fork, and for a head
     * whose repository the host no longer reports (a deleted fork). Never inferred from branch names or commits.
     */
    headInBaseRepository: boolean;
    headSha: string;
    labels?: string[];
    /** Set when the host counts no changed lines: `additions` and `deletions` are then 0 and say nothing. */
    lineCountsUnknown?: true;
    /** Whether the repository's maintainers may push to the branch. Only on an open pull request from another repository, where the host has it. */
    maintainerEdits?: boolean;
    /** When the host merged it, if it did. Absent until then. */
    mergedAt?: number;
    /** Whether it merges cleanly, when the host says so on this same read (`unknown` while the host still works it out). */
    mergeState?: MergeState;
    /** Who is asked for a review, by login; on a host that drops a reviewer once they answered, the ones still to come. */
    reviewers?: string[];
    state: "closed" | "merged" | "open";
    title: string;
    updatedAt: number;
    url: string;
}

export interface PullRequestCommit {
    authorName: string;
    committedAt: number;
    /** The whole message; the first line is the subject. */
    message: string;
    sha: string;
}

export interface CommitPage {
    commits: PullRequestCommit[];
    hasMore: boolean;
    page: number;
}

/**
 * - `full`: the host's patch, unchanged.
 * - `truncated`: cut at the per-file ceiling, or where this page's budget ran out.
 * - `host_omitted`: the host sent none (binary, or too large for it).
 * - `over_budget`: left out entirely: this page's budget was already spent.
 */
export type PatchState = "full" | "host_omitted" | "over_budget" | "truncated";

export type FileStatus = "added" | "changed" | "copied" | "modified" | "removed" | "renamed" | "unchanged";

export interface PullRequestFile {
    additions: number;
    deletions: number;
    patch: string | null;
    patchState: PatchState;
    path: string;
    previousPath: string | null;
    status: FileStatus;
}

/** What a pull request is compared at: the head commit, and the base branch with the commit it stood at. */
export interface PullComparison {
    baseBranch: string;
    baseSha: string;
    headSha: string;
}

export interface FilePage {
    files: PullRequestFile[];
    hasMore: boolean;
    page: number;
}

export type CheckState = "cancelled" | "failure" | "neutral" | "pending" | "skipped" | "success";

export interface CheckRun {
    /** The host's id for a check that can be re-run on its own; `null` for one that cannot (a commit status). */
    id: string | null;
    name: string;
    /** Whether the base branch's rules require it: `null` when they could not be read, which counts as required. */
    required: boolean | null;
    state: CheckState;
    url: string | null;
}

/** The patterns a branch's rules require, and whether every source of those rules could be read. */
export interface RequiredChecks {
    /** `false` when a source was unreadable: a check no pattern names is then unknown, not optional. */
    complete: boolean;
    patterns: string[];
}

export interface CheckSummary {
    checks: CheckRun[];
    /** When the newest of the finished checks finished, on a host that says so. */
    finishedAt?: number;
    /** The rules' required-check patterns: a required check that has not reported is not in `checks`. */
    required: RequiredChecks;
    /** How many the host reports; `checks` holds at most one bounded page of them. */
    total: number;
}

/** Where a check's log excerpt came from: the job's own log, the check's reported output, or nothing the host offers. */
export type CheckLogSource = "check_output" | "job_log" | "none";

export interface CheckLog {
    /** `false` when the read stopped before the log's end (past the read cap, or cut off): its failure may be later than this. */
    endRead?: false;
    /** Lines around the failure, cut to a cap; untrusted text. Empty when the host has none. */
    excerpt: string;
    /** Set when the log was refused to the account and the check had no output either: unavailable, not absent. */
    refused?: true;
    source: CheckLogSource;
    /** Whether the excerpt leaves part of the log out. */
    truncated: boolean;
}

// ─── Merge ──────────────────────────────────────────────────────────────────

export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;

export type MergeMethod = (typeof MERGE_METHODS)[number];

/**
 * How a pull request's head commit compares with its base branch, from the host comparing the two (not the host's
 * mergeability, which says `behind` only where branch protection asks for an up-to-date branch).
 */
export interface BranchComparison {
    /** Commits on the head that the base does not have. */
    aheadBy: number;
    /** Commits on the base that the head does not have: above 0, the branch is behind. */
    behindBy: number;
}

/** What the host says of the change's mergeability; the host's rules, not ours, decide at merge time. */
export type MergeState = "behind" | "blocked" | "clean" | "conflicting" | "draft" | "unknown" | "unstable";

/**
 * What a merge does to the branch it came from. `none`: it stays, and deleting it is not offered (another repository's, protected or
 * the default one). `offered`: the person may have it deleted. `chosen`: the same, and the pull request is set to it already.
 * `always`: the repository deletes it by itself.
 */
export type BranchDeletion = "always" | "chosen" | "none" | "offered";

export interface MergeStatus {
    autoMergeAllowed: boolean;
    autoMergeEnabled: boolean;
    branchDeletion: BranchDeletion;
    /** The methods the repository's settings allow. */
    methods: MergeMethod[];
    /** The stack the pull request is in, read with it; `null` when it is in none, `unreadable` when its listing cannot be trusted. */
    stack: PullRequestStack | "unreadable" | null;
    state: MergeState;
}

export interface MergeRequest {
    /** The title and text of the commit a squash makes; left out, the host words it. Passed over by any other method. */
    commit?: { body: string; title: string };
    /** Whether the source branch goes with the merge; left out, whatever is set on the host stands. */
    deleteSourceBranch?: boolean;
    /** The commit the person looked at: the host refuses the merge when the head has moved since. */
    headSha: string;
    method: MergeMethod;
}

export interface MergedPullRequest {
    sha: string | null;
    /** What became of a branch that was to be deleted, where the host says so. */
    sourceBranch?: "deleted" | "kept";
}

/** Names to add to a pull request's labels and reviewers and to take from them; every other one stays as it is. */
export interface LabelsAndReviewersChange {
    addLabels: string[];
    addReviewers: string[];
    removeLabels: string[];
    removeReviewers: string[];
}

/** The labels and reviewers as the host has them once a change was sent. */
export interface LabelsAndReviewers {
    labels: string[];
    /** Why the host did not take a part of the change, when it took another; its own words, untrusted. */
    refusal?: string;
    reviewers: string[];
}

/** One pull request of a stack, as the host lists it. Its title is untrusted text. */
export interface StackMember {
    draft: boolean;
    headSha: string;
    number: number;
    state: "closed" | "merged" | "open";
    title: string;
}

/**
 * A stack of pull requests, each based on the one below it. Merging one lands every open one below it too. `members` runs from the
 * bottom up and holds every member, merged ones included; the driver has checked that the order is the host's chain of branches and
 * that it listed as many as the host says the stack has.
 */
export interface PullRequestStack {
    /** The branch the bottom of the stack merges into, and the commit it stood at on this read. */
    baseBranch: string;
    baseSha: string;
    members: StackMember[];
    number: number;
}

/** A pull request and the head commit a person confirmed for it. */
export interface ConfirmedHead {
    headSha: string;
    number: number;
}

/** What a person confirmed for a stack merge: the stack, its base, and every pull request that lands, from the bottom up. */
export interface ConfirmedStack {
    baseBranch: string;
    baseSha: string;
    pullRequests: ConfirmedHead[];
    stackNumber: number;
}

/**
 * Where a merge that runs on the host in the background stands. `pending`: accepted, not merged yet. `enqueued`: in a merge queue,
 * which is final for this request and does not mean merged. `failed` carries the host's reason, untrusted text.
 */
export type BackgroundMerge =
    | { reason: string | null; state: "failed" }
    | { sha: string | null; state: "merged" }
    | { state: "enqueued" }
    | { state: "pending"; uuid: string };

/** A run the host holds back until someone with rights on the repository lets it start. */
export interface RunAwaitingApproval {
    id: string;
    name: string;
    url: string | null;
}

/** Longest title the host accepts once trimmed. */
export const PULL_REQUEST_TITLE_MAX_CHARS = 256;
/** Longest description the host accepts (GitHub's limit). */
export const PULL_REQUEST_BODY_MAX_CHARS = 65_536;

/** The reason of a refused edit (409) whose description changed since the caller read it: ours, not the host's, so callers can tell it apart. */
export const DESCRIPTION_CHANGED_REASON = "The description changed on the host since you opened it.";

/** The reason of a refused comment edit (409) whose text changed since the caller read it: ours, not the host's. */
export const COMMENT_CHANGED_REASON = "The comment changed on the host since you opened it.";

/** The fields a person may change on a pull request; an omitted field is left as it is. */
export interface PullRequestEdit {
    body?: string;
    /** The description the caller last read: a driver that reads it again refuses (409) when it is no longer that text. */
    bodyAtRead?: string;
    title?: string;
}

/** A pull request the host just opened (a revert), in the repository it was opened in. */
export interface RevertPullRequestResult extends PullRequestRef {
    url: string;
}

// ─── Review ─────────────────────────────────────────────────────────────────

/** Which side of the diff a line number counts: the file before the change, or after it. */
export type DiffSide = "new" | "old";

export const REVIEW_VERDICTS = ["approve", "comment", "request_changes"] as const;

export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/** `changed`: viewed once, and the file has new changes since. */
export type ViewedState = "changed" | "unviewed" | "viewed";

/** A comment on one line (or a range ending on it) of a file in the diff. */
export interface LineComment {
    body: string;
    line: number;
    path: string;
    side: DiffSide;
    /** The first line of a range; `null` for a comment on a single line. */
    startLine: number | null;
}

/** One review as the host takes it: every comment, the verdict and the commit the lines refer to. */
export interface ReviewSubmission {
    body: string;
    comments: LineComment[];
    commitId: string;
    /** A host that takes a review in parts starts none after this time (epoch ms): the draft may be another submit's by then. */
    startBy?: number;
    verdict: ReviewVerdict;
}

/**
 * Why a review that goes out in parts stopped, and which of its comments the host holds. The rest is to be sent again, the verdict and
 * the summary with it: a driver sends those so that a second time does no harm.
 */
export interface StoppedReview {
    error: HostApiError;
    /** Positions in {@link ReviewSubmission.comments}. */
    postedComments: number[];
}

export interface SubmittedReview {
    id: string;
    /** Set when only some of the comments were taken. A driver answers this way, instead of throwing, once one of them is on the host. */
    stopped?: StoppedReview;
    url: string | null;
}

export type ReviewState = "approved" | "changes_requested" | "commented" | "dismissed" | "pending";

/** One submitted review: its verdict and its top-level text. Line comments are in the review threads. */
export interface PullRequestReview {
    /** The reviewer's standing on the repository as the host names it (`OWNER`, `MEMBER`, `COLLABORATOR`, ...), when it says. */
    authorAssociation?: string;
    /** The host's stable id for the reviewer, when it names one: a login can change hands, an id does not. */
    authorId?: string;
    /** Empty when the host names no reviewer (a deleted account). */
    authorLogin: string;
    body: string;
    /** The head commit the verdict was given on. Left out when the host does not say, or no longer has that commit. */
    commitSha?: string;
    id: string;
    state: ReviewState;
    submittedAt: number;
}

export interface ThreadComment {
    authorLogin: string;
    body: string;
    /** Set when the text was cut to our cap: an edit that started from it would lose the rest. */
    bodyTruncated?: true;
    /** Whether the signed-in user wrote it and may change it. */
    canEdit?: boolean;
    createdAt: number;
    /** The host's id for the comment: the one a reply addresses. */
    id: string;
    /** Set when the host says that no person has the account; a host that does not say leaves it out. */
    isBot?: true;
    /** The comment's page on the host, when the host gives one on its own web origin. */
    url?: string;
}

/** A comment on the pull request as a whole with its replies, where the host has them. */
export interface Discussion {
    /** Whether a reply can be added to it: a host without replies here takes a new comment instead. */
    canReply: boolean;
    canResolve: boolean;
    canUnresolve: boolean;
    comments: ThreadComment[];
    id: string;
    /** Whether the host tracks it as something to settle, whoever may settle it. One it does not is a remark, never a finding. */
    isResolvable: boolean;
    isResolved: boolean;
}

export interface ReviewThread {
    canResolve: boolean;
    canUnresolve: boolean;
    /** How many comments the thread holds, when the host says: more than `comments` when it is longer than was read. */
    commentCount?: number;
    comments: ThreadComment[];
    /** `false` when the thread's comment pages were not read to the end (the page bound): its latest are missing. */
    commentsComplete?: false;
    id: string;
    isOutdated: boolean;
    isResolved: boolean;
    line: number | null;
    path: string;
    side: DiffSide;
    /** The first line of a range, on the same side as `line`; `null` for a single line, and for a range that starts on the other side. */
    startLine: number | null;
}

/** A page of a list that pages by cursor; `endCursor` is the host's opaque token for the next one. */
export interface CursorPage<T> {
    endCursor: string | null;
    hasMore: boolean;
    items: T[];
    /** Notes the host wrote itself on this page ("added 2 commits"), which are not among the items; left out where that is not told. */
    systemNotes?: number;
    /** How many there are in all, when the host says. */
    total?: number;
}

export interface ViewedFile {
    path: string;
    state: ViewedState;
}

/**
 * How the text of a pull request or issue reads on its host, as data: a page turns it into links and pictures without knowing the
 * host. `{id}` in an address stands for what was matched.
 */
export interface HostTextRules {
    /** Whether a line break in a text is one on the host's page, or only a space. */
    lineBreaks: boolean;
    references: {
        /** The page of a commit; `null` where there is none. */
        commit: string | null;
        /** `#12` or `!12`, and the page it means. */
        numbers: { prefix: "!" | "#"; url: string }[];
        /** The page of an account named `@name`. */
        person: string | null;
    };
    /** Where the text's own uploads are. `prefixes`: what their addresses start with; `root`: what one that starts with a slash is under. */
    uploads: { prefixes: string[]; root: string | null };
}

/** Every address a repository is cloned from: over https a host and path, over ssh the two apart. */
export interface HostRemotes {
    https: string[];
    ssh: { host: string; path: string }[];
}

/**
 * How git reaches a pull request in a clone of its repository, as data: a page writes commands from it without knowing the host.
 * The names are as the host has them; whoever puts one in a command first makes sure that it is plain.
 */
export interface HostCheckout {
    /** The host's own command line program, the server as it names it, and the repository there. */
    cli: { name: "az" | "gh" | "glab"; repository: string; server: string };
    /** The ref the repository keeps the head under, for a fork's too; `null` where only the source branch itself can be fetched. */
    headRef: string | null;
}

/** What a UI needs to word and gate a host without naming it. */
export interface HostView {
    capabilities: HostCapabilityReport;
    /** The connector the user signs in with; empty for a server they connect with an access token. */
    connectorSlug: string;
    label: string;
    /** The ceilings the host puts on a list; past them a count of what was left out is shown instead. */
    limits: { commits: number; files: number; reviewers: number };
    /** The host's word for the change: "pull request", "merge request". */
    requestNoun: "merge request" | "pull request";
}
