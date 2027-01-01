/**
 * The GitHub driver: reads only. Every call goes through the `HostRequest` the
 * caller bound to `https://api.github.com`, so the token reaches nowhere else.
 *
 * Limits, from GitHub's REST documentation: a pull request lists at most 3000
 * files and 250 commits, 100 to a page; search answers at most 1000 results.
 */
import z from "zod/v4";

import type { HostCapabilityReport } from "../capabilities";
import { excerptLog, excerptRead, isLogAddress, readTail } from "../check-log";
import { requirementOf } from "../checks-logic";
import type { CreatePullRequestInput, CreatedPullRequest, HostDriver, ListReviewsOptions } from "../driver";
import type { ChangedFileReader } from "../file-at-head";
import { graphqlRequest } from "../graphql";
import { readQueueFacts } from "./github-queue";
import { FETCH_TIMEOUT_LONG_MS, FETCH_TIMEOUT_MS, fetchWithDeadline } from "../../lib/fetch-timeout";
import { HostApiError } from "../origin-fetch";
import type { HostRequest } from "../origin-fetch";
import { discard, parse, readJson } from "../response";
import { sendInParts } from "../labels-reviewers";
import type {
    BranchComparison,
    BranchDeletion,
    CheckLog,
    CheckRun,
    CheckState,
    CheckSummary,
    CommitPage,
    RevertPullRequestResult,
    CursorPage,
    DiffSide,
    FilePage,
    PullComparison,
    FileStatus,
    InboxPage,
    InboxSection,
    LabelsAndReviewers,
    LabelsAndReviewersChange,
    MergedPullRequest,
    MergeMethod,
    MergeRequest,
    MergeState,
    MergeStatus,
    PullRequestDetail,
    PullRequestEdit,
    PullRequestFile,
    PullRequestRef,
    PullRequestReview,
    PullRequestSummary,
    QueueFact,
    RepoPoll,
    RequiredChecks,
    ReviewState,
    ReviewSubmission,
    ReviewThread,
    SubmittedReview,
    ViewedFile,
    ViewedState,
} from "../types";
import { DESCRIPTION_CHANGED_REASON } from "../types";
import { cutText } from "../../lib/cut-text";
import { GITHUB_WEB_ORIGIN, signedInLogin, splitGithubRepo } from "./github-address";
import { COMMENT_FIELDS, commentsOf, editComment, listDiscussions, newestNoteAt, postComment, readUpload } from "./github-comments";
import { githubFileReader, readGithubBlob } from "./github-files";
import { githubIssueReader } from "./github-issues";
import { approveRun, listRunsAwaitingApproval } from "./github-runs";
import { mergeStack, pullStackSchema, readBackgroundMerge, readStack, stackOf, stackOrUnreadable } from "./github-stack";
import { BODY_MAX_CHARS, BODY_TOO_LONG_REASON, BRANCH_STAYS_REASON, clampPage, fitPatches, ID, requireDefaultBranch, toMs } from "./shared";

export { GITHUB_WEB_ORIGIN, splitGithubRepo } from "./github-address";
export { BODY_TOO_LONG_REASON } from "./shared";

export const GITHUB_API_ORIGIN = "https://api.github.com";

/** Files GitHub lists for one pull request, whatever its size. */
export const GITHUB_FILE_LIMIT = 3000;
/** Commits GitHub lists for one pull request. */
export const GITHUB_COMMIT_LIMIT = 250;
export const GITHUB_PAGE_SIZE = 100;
/** A poll reads page one of a repository's open pull requests, newest activity first. */
export const GITHUB_POLL_PAGE_SIZE = 100;
const INBOX_PAGE_SIZE = 30;

const SEARCH_RESULT_LIMIT = 1000;

/** GitHub search stops at 1000 results: the last page of 30 holds the final 10. */
export const GITHUB_INBOX_MAX_PAGE = Math.ceil(SEARCH_RESULT_LIMIT / INBOX_PAGE_SIZE);

const MAX_FILE_PAGE = Math.ceil(GITHUB_FILE_LIMIT / GITHUB_PAGE_SIZE);
const MAX_COMMIT_PAGE = Math.ceil(GITHUB_COMMIT_LIMIT / GITHUB_PAGE_SIZE);

const NATIVE = { degradation: "none", supported: true } as const;

export const GITHUB_CAPABILITIES: HostCapabilityReport = {
    groups: {
        checks: {
            approveRuns: NATIVE,
            // Rulesets are readable by anyone; legacy branch protection only with admin rights, else every failing check counts.
            requiredState: {
                degradation: "divergent",
                note: "Required checks come from rulesets and, for admins, branch protection. Otherwise every failing check counts.",
                supported: true,
            },
            // A check run is re-run through its Actions job where it has one, else by a re-request of the check run.
            rerun: NATIVE,
        },
        // ETag on the list endpoints (a 304 is not counted against the rate limit); a repository webhook signs with the
        // repository secret (`X-Hub-Signature-256`).
        freshness: { conditionalPolling: NATIVE, webhooks: NATIVE },
        inbox: {
            // Search `author:` with `draft:true`.
            drafts: NATIVE,
            mine: NATIVE,
            needsMyReview: NATIVE,
            // Branch protection and required checks are not evaluated: this is "approved and not a draft".
            readyToMerge: { degradation: "synthetic", note: "Approved and not a draft. Branch protection is not checked.", supported: true },
            reasons: NATIVE,
        },
        issues: { read: NATIVE },
        labels: { edit: NATIVE },
        merge: {
            auto: NATIVE,
            // The merge call says nothing of the branch.
            deleteSourceBranch: { degradation: "synthetic", note: "Deleted in a second step, once the merge is done.", supported: true },
            now: NATIVE,
            squashMessage: NATIVE,
            stack: NATIVE,
        },
        pullRequest: {
            checks: NATIVE,
            commits: NATIVE,
            conversation: NATIVE,
            create: NATIVE,
            description: NATIVE,
            diff: NATIVE,
            edit: NATIVE,
            files: NATIVE,
            fileText: { degradation: "divergent", note: "A file over 600 KB, or not in UTF-8, is not shown.", supported: true },
            guide: NATIVE,
            maintainerEdits: NATIVE,
            media: NATIVE,
            revert: NATIVE,
        },
        repository: { readFiles: NATIVE },
        review: {
            batchedSubmit: NATIVE,
            editComments: NATIVE,
            lineComments: NATIVE,
            rangeComments: NATIVE,
            read: NATIVE,
            // The review call takes no reply, so a reply is posted the moment it is sent, not with the review.
            replies: { degradation: "divergent", note: "A reply is posted at once, not with the rest of the review.", supported: true },
            // A comment on the pull request as a whole stands on its own there.
            resolveDiscussions: { reason: "not_offered", supported: false },
            resolveThreads: NATIVE,
            verdictApprove: NATIVE,
            verdictComment: NATIVE,
            verdictRequestChanges: NATIVE,
            viewedMarks: NATIVE,
        },
        reviewers: { remove: NATIVE, request: NATIVE },
    },
    reportedAt: 0,
    version: 1,
};

const SHA = /^[0-9a-f]{40,64}$/u;

const repoPath = (ref: PullRequestRef): string => {
    const parts = splitGithubRepo(ref.repository);

    if (!parts || !Number.isSafeInteger(ref.number) || ref.number < 1) {
        throw new HostApiError("Not a GitHub pull request address", 404);
    }

    return `/repos/${parts.owner}/${parts.name}`;
};

const GITHUB_HOST = new URL(GITHUB_WEB_ORIGIN).host;

const webUrl = (url: string | null | undefined): string | null => (url?.startsWith(`${GITHUB_WEB_ORIGIN}/`) ? url : null);

const pullRequestUrl = ({ number, repository }: PullRequestRef): string => `${GITHUB_WEB_ORIGIN}/${repository}/pull/${String(number)}`;

const pageQuery = (page: number, maxPage: number): { page: number; per_page: number } => {
    return { page: clampPage(page, maxPage), per_page: GITHUB_PAGE_SIZE };
};

// ─── Inbox ──────────────────────────────────────────────────────────────────

const searchSchema = z.object({ items: z.array(z.unknown()), total_count: z.number() });

const searchItemSchema = z.object({
    comments: z.number().optional(),
    created_at: z.string(),
    draft: z.boolean().optional(),
    html_url: z.string(),
    labels: z.array(z.object({ name: z.string() })).optional(),
    number: z.int(),
    repository_url: z.string(),
    title: z.string(),
    updated_at: z.string(),
    user: z.object({ login: z.string() }).nullable(),
});

const REPOSITORY_URL = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)$/u;

const toSummary = (value: unknown): PullRequestSummary | undefined => {
    const item = searchItemSchema.safeParse(value);
    const repo = item.success ? REPOSITORY_URL.exec(item.data.repository_url)?.[1] : undefined;
    const url = item.success ? webUrl(item.data.html_url) : null;

    if (!item.success || repo === undefined || url === null) {
        return undefined;
    }

    return {
        authorLogin: item.data.user?.login ?? "ghost",
        commentCount: item.data.comments ?? 0,
        createdAt: toMs(item.data.created_at),
        draft: item.data.draft === true,
        labels: (item.data.labels ?? []).map((label) => label.name),
        number: item.data.number,
        repository: repo,
        title: item.data.title,
        updatedAt: toMs(item.data.updated_at),
        url,
    };
};

const SECTION_FILTERS: Record<InboxSection, (login: string) => string> = {
    drafts: (login) => `author:${login} draft:true`,
    mine: (login) => `author:${login}`,
    needsMyReview: (login) => `review-requested:${login} draft:false`,
    readyToMerge: (login) => `author:${login} review:approved draft:false`,
};

/** The search qualifiers of one section, for the signed-in `login`. */
export const inboxQuery = (section: InboxSection, login: string): string => `is:pr is:open archived:false ${SECTION_FILTERS[section](login)}`;

const listInbox = async (request: HostRequest, section: InboxSection, page: number): Promise<InboxPage> => {
    const current = clampPage(page, GITHUB_INBOX_MAX_PAGE);
    const login = await signedInLogin(request);
    const search = parse(
        searchSchema,
        await readJson(
            await request("/search/issues", {
                query: { order: "desc", page: current, per_page: INBOX_PAGE_SIZE, q: inboxQuery(section, login), sort: "updated" },
            }),
        ),
    );
    const reachable = Math.min(search.total_count, SEARCH_RESULT_LIMIT);

    return {
        hasMore: current < GITHUB_INBOX_MAX_PAGE && current * INBOX_PAGE_SIZE < reachable,
        items: search.items.map((item) => toSummary(item)).filter((item): item is PullRequestSummary => item !== undefined),
        page: current,
        total: search.total_count,
    };
};

const listQueueFacts = async (request: HostRequest, section: InboxSection): Promise<QueueFact[]> => {
    const login = await signedInLogin(request);

    // The list sorts by last update and a search with no sort ranks by best match: the same order, so both cover the same first pull requests.
    return await readQueueFacts(request, `${inboxQuery(section, login)} sort:updated-desc`, login);
};

// ─── Polling one repository ─────────────────────────────────────────────────

const polledPullSchema = z.object({
    created_at: z.string(),
    draft: z.boolean().optional(),
    html_url: z.string(),
    labels: z.array(z.object({ name: z.string() })).optional(),
    number: z.int(),
    requested_reviewers: z.array(z.object({ login: z.string() })).optional(),
    title: z.string(),
    updated_at: z.string(),
    user: z.object({ login: z.string() }).nullable(),
});

const normalizeRepo = (input: string): string | null => {
    const parts = splitGithubRepo(input.trim());

    return parts ? `${parts.owner}/${parts.name}` : null;
};

const pollReviewRequests = async (request: HostRequest, repo: string, known: { etag: string | null; login: string | null }): Promise<RepoPoll> => {
    const parts = splitGithubRepo(repo);

    if (!parts) {
        throw new HostApiError("Not a GitHub repository address", 404);
    }

    // The login first, only when it is not stored: a poll that finds nothing new is then one request.
    const login = known.login ?? (await signedInLogin(request));
    const response = await request(`/repos/${parts.owner}/${parts.name}/pulls`, {
        // Without a stored validator the list is read in full; with one, an unchanged list answers 304.
        ...(known.etag !== null && known.login !== null && { ifNoneMatch: known.etag }),
        query: { direction: "desc", per_page: GITHUB_POLL_PAGE_SIZE, sort: "updated", state: "open" },
    });

    if (response.status === 304) {
        return { status: "not_modified" };
    }

    const list = parse(z.array(z.unknown()), await readJson(response));
    const wanted = login.toLowerCase();
    const requested: PullRequestSummary[] = [];

    for (const entry of list) {
        const item = polledPullSchema.safeParse(entry);
        const url = item.success ? webUrl(item.data.html_url) : null;

        if (
            !item.success ||
            url === null ||
            item.data.draft === true ||
            (item.data.requested_reviewers ?? []).every((reviewer) => reviewer.login.toLowerCase() !== wanted)
        ) {
            continue;
        }

        requested.push({
            authorLogin: item.data.user?.login ?? "ghost",
            commentCount: 0,
            createdAt: toMs(item.data.created_at),
            draft: false,
            labels: (item.data.labels ?? []).map((label) => label.name),
            number: item.data.number,
            repository: repo,
            title: item.data.title,
            updatedAt: toMs(item.data.updated_at),
            url,
        });
    }

    return { etag: response.headers.get("etag"), login, requested, status: "changed" };
};

// ─── One pull request ───────────────────────────────────────────────────────

const pullSchema = z.object({
    additions: z.number(),
    base: z.object({ ref: z.string(), repo: z.object({ id: z.number() }).optional(), sha: z.string().optional() }),
    body: z.string().nullable(),
    changed_files: z.number(),
    commits: z.number(),
    created_at: z.string(),
    deletions: z.number(),
    draft: z.boolean().optional(),
    // `repo` is null once a fork is deleted.
    head: z.object({ ref: z.string(), repo: z.object({ id: z.number() }).nullable().optional(), sha: z.string() }),
    html_url: z.string(),
    labels: z.array(z.object({ name: z.string() })).optional(),
    maintainer_can_modify: z.boolean().optional(),
    mergeable_state: z.string().optional(),
    merged: z.boolean().optional(),
    merged_at: z.string().nullable().optional(),
    number: z.int(),
    requested_reviewers: z
        .array(z.object({ login: z.string() }))
        .nullable()
        .optional(),
    state: z.string(),
    title: z.string(),
    updated_at: z.string(),
    user: z.object({ login: z.string() }).nullable(),
});

/** The host's `mergeable_state`, as ours; a state it has not worked out yet reads `unknown`. */
const MERGE_STATES: Record<string, MergeState> = {
    behind: "behind",
    blocked: "blocked",
    clean: "clean",
    dirty: "conflicting",
    draft: "draft",
    has_hooks: "clean",
    unstable: "unstable",
};

const pullState = (pull: { merged?: boolean; state: string }): PullRequestDetail["state"] => {
    if (pull.merged === true) {
        return "merged";
    }

    return pull.state === "closed" ? "closed" : "open";
};

const getPullRequest = async (request: HostRequest, ref: PullRequestRef): Promise<PullRequestDetail> => {
    const pull = parse(pullSchema, await readJson(await request(`${repoPath(ref)}/pulls/${ref.number}`)));
    const body = pull.body ?? "";

    return {
        additions: pull.additions,
        authorLogin: pull.user?.login ?? "ghost",
        baseBranch: pull.base.ref,
        ...(pull.base.sha !== undefined && { baseSha: pull.base.sha }),
        body: cutText(body, BODY_MAX_CHARS),
        bodyTruncated: body.length > BODY_MAX_CHARS,
        changedFiles: pull.changed_files,
        commitCount: pull.commits,
        createdAt: toMs(pull.created_at),
        deletions: pull.deletions,
        draft: pull.draft === true,
        headBranch: pull.head.ref,
        // By the repositories' ids, which survive a rename: a fork may have a branch of the same name and the same commit. Either
        // id missing reads as a fork, which is never pushed to.
        headInBaseRepository: pull.head.repo?.id !== undefined && pull.head.repo.id === pull.base.repo?.id,
        headSha: pull.head.sha,
        labels: (pull.labels ?? []).map((label) => label.name),
        ...(pull.state === "open" &&
            pull.head.repo?.id !== undefined &&
            pull.head.repo.id !== pull.base.repo?.id && { maintainerEdits: pull.maintainer_can_modify === true }),
        mergeState: MERGE_STATES[pull.mergeable_state ?? ""] ?? "unknown",
        number: pull.number,
        repository: ref.repository,
        reviewers: (pull.requested_reviewers ?? []).map((reviewer) => reviewer.login),
        state: pullState(pull),
        title: pull.title,
        updatedAt: toMs(pull.updated_at),
        url: webUrl(pull.html_url) ?? pullRequestUrl(ref),
        // A timestamp GitHub sent that does not parse is no merge time at all, never the epoch.
        ...(pull.merged_at && Number.isFinite(Date.parse(pull.merged_at)) && { mergedAt: toMs(pull.merged_at) }),
    };
};

const commitSchema = z.object({
    commit: z.object({ author: z.object({ date: z.string().optional(), name: z.string().optional() }).nullable(), message: z.string() }),
    sha: z.string(),
});

const listCommits = async (request: HostRequest, ref: PullRequestRef, page: number): Promise<CommitPage> => {
    const { page: current, per_page: perPage } = pageQuery(page, MAX_COMMIT_PAGE);
    const items = parse(
        z.array(z.unknown()),
        await readJson(await request(`${repoPath(ref)}/pulls/${ref.number}/commits`, { query: { page: current, per_page: perPage } })),
    );
    const commits = items.flatMap((item) => {
        const parsed = commitSchema.safeParse(item);

        return parsed.success
            ? [
                  {
                      authorName: parsed.data.commit.author?.name ?? "",
                      committedAt: toMs(parsed.data.commit.author?.date),
                      message: parsed.data.commit.message,
                      sha: parsed.data.sha,
                  },
              ]
            : [];
    });

    return { commits, hasMore: items.length === perPage && current < MAX_COMMIT_PAGE, page: current };
};

const FILE_STATUSES = new Set<string>(["added", "changed", "copied", "modified", "removed", "renamed", "unchanged"]);

const fileSchema = z.object({
    additions: z.number(),
    deletions: z.number(),
    filename: z.string(),
    patch: z.string().optional(),
    previous_filename: z.string().optional(),
    status: z.string(),
});

const toFile = (value: unknown): PullRequestFile | undefined => {
    const parsed = fileSchema.safeParse(value);

    if (!parsed.success) {
        return undefined;
    }

    const { data } = parsed;

    return {
        additions: data.additions,
        deletions: data.deletions,
        patch: data.patch ?? null,
        patchState: data.patch === undefined ? "host_omitted" : "full",
        path: data.filename,
        previousPath: data.previous_filename ?? null,
        status: (FILE_STATUSES.has(data.status) ? data.status : "changed") as FileStatus,
    };
};

const changedFiles: ChangedFileReader = {
    find: async (request, ref, _at, { page, path }) => {
        const listed = parse(
            z.array(z.object({ filename: z.string(), sha: z.string().nullish(), status: z.string() })),
            await readJson(await request(`${repoPath(ref)}/pulls/${ref.number}/files`, { query: pageQuery(page, MAX_FILE_PAGE) })),
        );
        const file = listed.find(({ filename }) => filename === path);

        // A deleted file is listed with the id of the content it had.
        return file && (file.status === "removed" ? null : (file.sha ?? null));
    },
    readBlob: readGithubBlob,
};

const pullIdentitySchema = z.object({ base: z.object({ ref: z.string(), sha: z.string().optional() }), head: z.object({ sha: z.string() }) });

const readComparison = async (request: HostRequest, ref: PullRequestRef): Promise<PullComparison> => {
    const pull = parse(pullIdentitySchema, await readJson(await request(`${repoPath(ref)}/pulls/${ref.number}`)));

    // A host that names no base commit leaves it empty: the lists still read, but no base commit is verified for them.
    return { baseBranch: pull.base.ref, baseSha: pull.base.sha ?? "", headSha: pull.head.sha };
};

const listFiles = async (request: HostRequest, ref: PullRequestRef, page: number): Promise<FilePage> => {
    const { page: current, per_page: perPage } = pageQuery(page, MAX_FILE_PAGE);
    const items = parse(
        z.array(z.unknown()),
        await readJson(await request(`${repoPath(ref)}/pulls/${ref.number}/files`, { query: { page: current, per_page: perPage } })),
    );
    const files = items.map((item) => toFile(item)).filter((file): file is PullRequestFile => file !== undefined);

    return { files: fitPatches(files), hasMore: items.length === perPage && current < MAX_FILE_PAGE, page: current };
};

// ─── Review ─────────────────────────────────────────────────────────────────

/** Cursor pages the review reads ask for: 100 files, 50 threads with their first 30 comments (the rest of a long thread is read on, up to {@link MAX_THREAD_COMMENT_PAGES} more pages). */
const VIEWED_PAGE_SIZE = 100;
const THREAD_PAGE_SIZE = 50;
const THREAD_COMMENTS = 30;
const MAX_THREAD_COMMENT_PAGES = 4;
const COMMENT_PAGE_SIZE = 100;
const COMMENT_ID = /^\d{1,20}$/u;
const NODE_ID = /^[\w=-]{1,200}$/u;

const EVENTS = { approve: "APPROVE", comment: "COMMENT", request_changes: "REQUEST_CHANGES" } as const;

const HOST_SIDES = { new: "RIGHT", old: "LEFT" } as const satisfies Record<DiffSide, string>;

const pageInfoSchema = z.object({ endCursor: z.string().nullable(), hasNextPage: z.boolean() });

const sideOf = (side: string): DiffSide => (side === "LEFT" ? "old" : "new");

const repoParts = (ref: PullRequestRef): { name: string; number: number; owner: string } => {
    const parts = splitGithubRepo(ref.repository);

    if (!parts || !Number.isSafeInteger(ref.number) || ref.number < 1) {
        throw new HostApiError("Not a GitHub pull request address", 404);
    }

    return { ...parts, number: ref.number };
};

const pullRequestOf = <T>(repo: { pullRequest: T | null } | null): T => {
    if (repo?.pullRequest == null) {
        throw new HostApiError("The pull request was not found", 404);
    }

    return repo.pullRequest;
};

const THREADS_QUERY = `query ($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: ${THREAD_PAGE_SIZE}, after: $after) {
        totalCount
        pageInfo { endCursor hasNextPage }
        nodes {
          id isResolved isOutdated path line startLine diffSide startDiffSide viewerCanResolve viewerCanUnresolve
          comments(first: ${THREAD_COMMENTS}) { totalCount pageInfo { endCursor hasNextPage } nodes { ${COMMENT_FIELDS} } }
        }
      }
    }
  }
}`;

/** The comments of one thread after a cursor: the rest of a thread the first page did not hold. */
const COMMENTS_QUERY = `query ($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      comments(first: ${COMMENT_PAGE_SIZE}, after: $after) { pageInfo { endCursor hasNextPage } nodes { ${COMMENT_FIELDS} } }
    }
  }
}`;

const commentsSchema = z.object({ nodes: z.array(z.unknown()), pageInfo: pageInfoSchema.optional(), totalCount: z.number().optional() });

const commentsDataSchema = z.object({ node: z.object({ comments: commentsSchema }).nullable() });

const threadSchema = z.object({
    comments: commentsSchema,
    diffSide: z.string(),
    id: z.string(),
    isOutdated: z.boolean(),
    isResolved: z.boolean(),
    line: z.number().nullable(),
    path: z.string(),
    startDiffSide: z.string().nullish(),
    startLine: z.number().nullable(),
    viewerCanResolve: z.boolean(),
    viewerCanUnresolve: z.boolean(),
});

const threadsDataSchema = z.object({
    repository: z
        .object({
            pullRequest: z
                .object({ reviewThreads: z.object({ nodes: z.array(z.unknown()), pageInfo: pageInfoSchema, totalCount: z.number().optional() }) })
                .nullable(),
        })
        .nullable(),
});

/** A thread's comments past the first page, a page at a time up to {@link MAX_THREAD_COMMENT_PAGES}; a longer thread ends there. */
/** The thread's comments past the first page, up to the page bound, and whether they were read to the end. */
const laterComments = async (
    request: HostRequest,
    threadId: string,
    first: z.infer<typeof commentsSchema>,
): Promise<{ complete: boolean; nodes: unknown[] }> => {
    const nodes: unknown[] = [];
    let { pageInfo } = first;

    for (let page = 0; pageInfo?.hasNextPage && pageInfo.endCursor !== null && page < MAX_THREAD_COMMENT_PAGES; page += 1) {
        const data = await graphqlRequest(request, COMMENTS_QUERY, { after: pageInfo.endCursor, id: threadId }, commentsDataSchema);

        if (data.node === null) {
            break;
        }

        nodes.push(...data.node.comments.nodes);
        pageInfo = data.node.comments.pageInfo;
    }

    return { complete: pageInfo?.hasNextPage !== true, nodes };
};

const toThread = async (request: HostRequest, value: unknown): Promise<ReviewThread | undefined> => {
    const thread = threadSchema.safeParse(value);

    if (!thread.success) {
        return undefined;
    }

    const later = await laterComments(request, thread.data.id, thread.data.comments);
    const comments = commentsOf([...thread.data.comments.nodes, ...later.nodes]);

    return {
        canResolve: thread.data.viewerCanResolve,
        canUnresolve: thread.data.viewerCanUnresolve,
        // How many the thread holds, read or not: a thread longer than the pages read says so.
        ...(thread.data.comments.totalCount !== undefined && { commentCount: thread.data.comments.totalCount }),
        // Pages left unread, whatever the total says: the latest comments are among them.
        ...(!later.complete && { commentsComplete: false as const }),
        comments,
        id: thread.data.id,
        isOutdated: thread.data.isOutdated,
        isResolved: thread.data.isResolved,
        line: thread.data.line,
        path: thread.data.path,
        side: sideOf(thread.data.diffSide),
        // A range can start on the other side there, whose line numbers are another file's.
        startLine: thread.data.startDiffSide != null && thread.data.startDiffSide !== thread.data.diffSide ? null : thread.data.startLine,
    };
};

const listThreads = async (request: HostRequest, ref: PullRequestRef, after: string | null): Promise<CursorPage<ReviewThread>> => {
    const data = await graphqlRequest(request, THREADS_QUERY, { ...repoParts(ref), after }, threadsDataSchema);
    const { reviewThreads } = pullRequestOf(data.repository);
    const threads = await Promise.all(reviewThreads.nodes.map(async (node) => await toThread(request, node)));

    return {
        endCursor: reviewThreads.pageInfo.endCursor,
        hasMore: reviewThreads.pageInfo.hasNextPage,
        items: threads.filter((thread): thread is ReviewThread => thread !== undefined),
        ...(reviewThreads.totalCount !== undefined && { total: reviewThreads.totalCount }),
    };
};

const replySchema = z.object({ id: z.number() });

/** What a write is told that names a comment or a thread of another pull request. */
const ANOTHER_PULL_REQUEST = "That comment is not on this pull request";

const replyToThread = async (request: HostRequest, ref: PullRequestRef, commentId: string, body: string): Promise<{ id: string }> => {
    if (!COMMENT_ID.test(commentId)) {
        throw new HostApiError("Not a comment id", 404);
    }

    // Read first: an id is the repository's, and nothing GitHub documents says that the reply's address refuses one of another pull request.
    const comment = parse(z.object({ pull_request_url: z.string() }), await readJson(await request(`${repoPath(ref)}/pulls/comments/${commentId}`)));

    if (!comment.pull_request_url.endsWith(`/${String(ref.number)}`)) {
        throw new HostApiError(ANOTHER_PULL_REQUEST, 404);
    }

    const response = await request(`${repoPath(ref)}/pulls/${ref.number}/comments/${commentId}/replies`, { json: { body }, method: "POST" });
    let reply: z.infer<typeof replySchema>;

    try {
        reply = parse(replySchema, await readJson(response));
    } catch {
        // The host answered 2xx, so it took the reply; a retry would post it a second time.
        throw new HostApiError("The host's answer to the reply could not be read", 0, false, { unconfirmed: true });
    }

    return { id: String(reply.id) };
};

const REVIEW_PAGE_SIZE = 100;
/** Pages a read for a seen review goes back through before giving up (`listReviews`), the pages already read included. */
const REVIEW_SEEN_MAX_PAGES = 5;
/**
 * Pages a full read of reviews (`readAll`, the watch poll's) goes through: 1000 reviews. Reviews are paged in creation order but the
 * ones a watch needs are those submitted after the seen one, which can sit on any page (a review is created before it is
 * submitted), so the poll reads them all; this bound caps the cost of that. A PR with more pages falls back to the newest pages and
 * the seen-review lookup, in the same page budget as before (`REVIEW_SEEN_MAX_PAGES`).
 */
const REVIEW_ALL_MAX_PAGES = 10;
/**
 * Pages of the NEWEST reviews a full read goes back through on a PR past `REVIEW_ALL_MAX_PAGES` (1000 reviews). The host lists in
 * creation order, so a review newer than the seen one sits at the newest end, but one created earlier and submitted later sits on
 * an earlier page: the read starts at the last page and walks back through this many pages on EVERY poll, with no early stop (a page
 * with nothing submitted after the seen review does not prove the pages before it hold nothing). A pending review is not read at
 * all (`listReviews` leaves it out), and one without a time never orders anything; once it is submitted it carries a time and is
 * found by a later poll while it lies inside this budget. The budget is a cost bound, not a guarantee: a review created on a page
 * past it and submitted late is not found, because the list is ordered by creation and finding it would take reading every page.
 */
const REVIEW_TAIL_MAX_PAGES = 10;
const REVIEW_BODY_MAX_CHARS = 20_000;

const submittedReviewSchema = z.object({
    author_association: z.string().optional(),
    body: z.string().nullable().optional(),
    commit_id: z.string().nullable().optional(),
    id: z.number(),
    state: z.string(),
    submitted_at: z.string().nullable().optional(),
    user: z.object({ id: z.number().optional(), login: z.string() }).nullable().optional(),
});

const REVIEW_STATES: Record<string, ReviewState> = {
    APPROVED: "approved",
    CHANGES_REQUESTED: "changes_requested",
    COMMENTED: "commented",
    DISMISSED: "dismissed",
    PENDING: "pending",
};

/** The page number a `Link` header names as `rel="last"`, or `undefined` when there is one page. Split, not matched by pattern. */
export const lastPageOf = (link: string | null): number | undefined => {
    const last = link?.split(",").find((part) => part.includes('rel="last"'));
    const start = last?.indexOf("<") ?? -1;
    const end = last?.indexOf(">") ?? -1;

    if (last === undefined || start < 0 || end <= start) {
        return undefined;
    }

    try {
        const page = Number(new URL(last.slice(start + 1, end)).searchParams.get("page"));

        return Number.isSafeInteger(page) && page > 0 ? page : undefined;
    } catch {
        return undefined;
    }
};

/**
 * The newest reviews, newest first, and how many there are in all. The host lists reviews oldest first, so past one
 * page the last page is read too, with the one before it when the last is short. With `seenId`, earlier pages are read
 * too until that review is listed (at most {@link REVIEW_SEEN_MAX_PAGES} pages in all), so a watch can tell what came after it.
 */
const listReviews = async (request: HostRequest, ref: PullRequestRef, options?: ListReviewsOptions): Promise<{ items: PullRequestReview[]; total: number }> => {
    const path = `${repoPath(ref)}/pulls/${ref.number}/reviews`;
    const readPage = async (page: number): Promise<{ last: number | undefined; values: unknown[] }> => {
        const response = await request(path, { query: { page, per_page: REVIEW_PAGE_SIZE } });
        const last = lastPageOf(response.headers.get("link"));

        return { last, values: parse(z.array(z.unknown()), await readJson(response)) };
    };
    const readNewestEnd = async (last: number, seenId: string): Promise<{ earliest: number; lastLength: number; values: unknown[] } | undefined> => {
        let seenAt: number;

        try {
            seenAt = await reviewSubmittedAt(request, ref, seenId);
        } catch (error) {
            if (error instanceof HostApiError && error.status === 401) {
                throw error;
            }

            return undefined;
        }

        if (seenAt <= 0) {
            return undefined;
        }

        let tailValues: unknown[] = [];
        let lastLength = 0;
        let earliestPage = last;

        for (let page = last; page >= 2 && last - page < REVIEW_TAIL_MAX_PAGES; page -= 1) {
            const read = await readPage(page);

            tailValues = [...read.values, ...tailValues];
            earliestPage = page;

            if (page === last) {
                lastLength = read.values.length;
            }
        }

        return { earliest: earliestPage, lastLength, values: tailValues };
    };
    const first = await readPage(1);
    let { values } = first;
    let total = first.values.length;
    let earliest = 1;
    let pagesRead = 1;

    // Past the bound, with a seen review: the newest pages of the list, a fixed number on every poll (`REVIEW_TAIL_MAX_PAGES`). The
    // seen review's own time costs one request; one that cannot be read leaves the plain fallback below.
    const tail =
        options?.readAll === true && options.seenId !== undefined && first.last !== undefined && first.last > REVIEW_ALL_MAX_PAGES
            ? await readNewestEnd(first.last, options.seenId)
            : undefined;

    if (tail !== undefined) {
        values = tail.values;
        earliest = tail.earliest;
        total = (first.last ?? 1) * REVIEW_PAGE_SIZE - REVIEW_PAGE_SIZE + tail.lastLength;
        // The tail read is the walk back to the seen review: the plain one below must not run again.
        pagesRead = REVIEW_SEEN_MAX_PAGES;
    } else if (options?.readAll === true && first.last !== undefined && first.last > 1 && first.last <= REVIEW_ALL_MAX_PAGES) {
        // The whole list fits under the bound: every page, in order, so the decision sees all of it. One request when there is one page.
        for (let page = 2; page <= first.last; page += 1) {
            const next = await readPage(page);

            values = [...values, ...next.values];
        }

        total = values.length;
    } else if (first.last !== undefined && first.last > 1) {
        const last = await readPage(first.last);

        values = last.values;
        earliest = first.last;
        pagesRead += 1;
        total = (first.last - 1) * REVIEW_PAGE_SIZE + last.values.length;

        if (last.values.length < REVIEW_PAGE_SIZE) {
            const before = first.last > 2 ? await readPage(first.last - 1) : first;

            values = [...before.values, ...last.values];

            if (first.last > 2) {
                earliest = first.last - 1;
                pagesRead += 1;
            } else {
                earliest = 1;
            }
        }
    }

    // A full read that is over the bound keeps the first page it already read beside the trailing pages (no extra request). Pages can
    // overlap once the seen-review lookup walks back to it, so a review is kept once.
    if (options?.readAll === true && earliest > 1) {
        values = [...first.values, ...values];
    }

    const listsSeen = (): boolean =>
        values.some((value) => typeof value === "object" && value !== null && "id" in value && String(value.id) === options?.seenId);

    // The seen review is older than the pages read: go back a page at a time, within the bound. Past it the caller treats it as gone.
    while (options?.seenId !== undefined && earliest > 1 && pagesRead < REVIEW_SEEN_MAX_PAGES && !listsSeen()) {
        earliest -= 1;
        pagesRead += 1;
        const older = await readPage(earliest);

        values = [...older.values, ...values];
    }

    // A page read twice (the first page, once the walk back reaches it) lists its reviews twice: keep each once.
    const seenIds = new Set<string>();

    values = values.filter((value) => {
        const id = typeof value === "object" && value !== null && "id" in value ? String(value.id) : undefined;

        if (id === undefined) {
            return true;
        }

        if (seenIds.has(id)) {
            return false;
        }

        seenIds.add(id);

        return true;
    });

    const items = values.flatMap((value): PullRequestReview[] => {
        const review = submittedReviewSchema.safeParse(value);
        const state = review.success ? REVIEW_STATES[review.data.state] : undefined;

        // Someone's own unsubmitted review is not a review anyone else has read.
        if (!review.success || state === undefined || state === "pending") {
            return [];
        }

        return [
            {
                ...(review.data.author_association !== undefined && { authorAssociation: review.data.author_association }),
                ...(review.data.user?.id !== undefined && { authorId: String(review.data.user.id) }),
                authorLogin: review.data.user?.login ?? "",
                body: cutText(review.data.body ?? "", REVIEW_BODY_MAX_CHARS),
                ...(review.data.commit_id && { commitSha: review.data.commit_id }),
                id: String(review.data.id),
                state,
                submittedAt: toMs(review.data.submitted_at),
            },
        ];
    });

    // Newest first: the latest verdict is what a reader acts on.
    // The total counts what the host listed; drafts and entries that could not be read on the pages read are not reviews
    // anyone sees, so they leave the count. Pages not read may hold more of them: the count is then an upper bound.
    const dropped = values.length - items.length;

    // Two reviews submitted in the same second keep the host's order reversed (the later id first), so the newer verdict leads.
    const newestFirst = items.toSorted((left, right) => right.submittedAt - left.submittedAt || Number(right.id) - Number(left.id));

    return { items: newestFirst, total: Math.max(items.length, total - dropped) };
};

const RESOLVE_MUTATION = `mutation ($threadId: ID!) { resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } } }`;
const UNRESOLVE_MUTATION = `mutation ($threadId: ID!) { unresolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } } }`;

/** Both by id, so a repository that was renamed since still matches. */
const THREAD_PLACE_QUERY = `query ($threadId: ID!, $owner: String!, $name: String!, $number: Int!) {
  node(id: $threadId) { ... on PullRequestReviewThread { pullRequest { id } } }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`;

const pullRequestIdSchema = z.object({ pullRequest: z.object({ id: z.string() }).nullish() }).nullable();
const threadPlaceSchema = z.object({ node: pullRequestIdSchema, repository: pullRequestIdSchema });

const resolvedSchema = z.object({ thread: z.object({ isResolved: z.boolean() }) });

const setThreadResolved = async (request: HostRequest, ref: PullRequestRef, threadId: string, resolved: boolean): Promise<void> => {
    if (!NODE_ID.test(threadId)) {
        throw new HostApiError("Not a thread id", 404);
    }

    // The mutation takes the id alone, and an id is good for every repository the account can write to. An earlier client of the app names no
    // pull request (`review-functions.ts`): there is nothing to hold the thread to.
    if (ref.repository !== "") {
        const [owner, name] = ref.repository.split("/", 2);
        const place = await graphqlRequest(request, THREAD_PLACE_QUERY, { name, number: ref.number, owner, threadId }, threadPlaceSchema);
        const threadOn = place.node?.pullRequest?.id;

        if (threadOn === undefined || threadOn !== place.repository?.pullRequest?.id) {
            throw new HostApiError(ANOTHER_PULL_REQUEST, 404);
        }
    }

    const data = await graphqlRequest(
        request,
        resolved ? RESOLVE_MUTATION : UNRESOLVE_MUTATION,
        { threadId },
        z.object({ resolveReviewThread: resolvedSchema.optional(), unresolveReviewThread: resolvedSchema.optional() }),
    );
    const confirmed = (resolved ? data.resolveReviewThread : data.unresolveReviewThread)?.thread.isResolved;

    // A mutation that answers without the state asked for did not do it.
    if (confirmed !== resolved) {
        throw new HostApiError("The host did not confirm the thread change", 0);
    }
};

const VIEWED_QUERY = `query ($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      files(first: ${VIEWED_PAGE_SIZE}, after: $after) {
        pageInfo { endCursor hasNextPage }
        nodes { path viewerViewedState }
      }
    }
  }
}`;

const VIEWED_STATES: Record<string, ViewedState> = { DISMISSED: "changed", VIEWED: "viewed" };

const viewedDataSchema = z.object({
    repository: z
        .object({
            pullRequest: z
                .object({
                    files: z.object({
                        nodes: z.array(z.object({ path: z.string(), viewerViewedState: z.string() })),
                        pageInfo: pageInfoSchema,
                    }),
                })
                .nullable(),
        })
        .nullable(),
});

const listViewed = async (request: HostRequest, ref: PullRequestRef, after: string | null): Promise<CursorPage<ViewedFile>> => {
    const data = await graphqlRequest(request, VIEWED_QUERY, { ...repoParts(ref), after }, viewedDataSchema);
    const { files } = pullRequestOf(data.repository);

    return {
        endCursor: files.pageInfo.endCursor,
        hasMore: files.pageInfo.hasNextPage,
        items: files.nodes.map((node) => {
            return { path: node.path, state: VIEWED_STATES[node.viewerViewedState] ?? "unviewed" };
        }),
    };
};

const PULL_ID_QUERY = `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`;
const MARK_VIEWED_MUTATION = `mutation ($pullRequestId: ID!, $path: String!) { markFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) { clientMutationId } }`;
const UNMARK_VIEWED_MUTATION = `mutation ($pullRequestId: ID!, $path: String!) { unmarkFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) { clientMutationId } }`;

/** The GraphQL node id of a pull request, which the host's mutations address it by. */
const pullNodeId = async (request: HostRequest, ref: PullRequestRef): Promise<string> => {
    const data = await graphqlRequest(
        request,
        PULL_ID_QUERY,
        repoParts(ref),
        z.object({ repository: z.object({ pullRequest: z.object({ id: z.string() }).nullable() }).nullable() }),
    );

    return pullRequestOf(data.repository).id;
};

const setViewed = async (request: HostRequest, ref: PullRequestRef, path: string, viewed: boolean, beforeWrite?: () => Promise<void>): Promise<void> => {
    const pullRequestId = await pullNodeId(request, ref);

    // The mutation takes only the pull request's node id and the path, no revision: the caller's check runs as late as it can.
    await beforeWrite?.();

    // The mutation's own field must come back: a null or empty `data` is a call the host did not act on.
    await graphqlRequest(
        request,
        viewed ? MARK_VIEWED_MUTATION : UNMARK_VIEWED_MUTATION,
        { path, pullRequestId },
        z.object({ [viewed ? "markFileAsViewed" : "unmarkFileAsViewed"]: z.object({}).passthrough() }),
    );
};

/** One review by id: when it was submitted. A 404 (a deleted review) rejects like any other read; the caller tells it from a failure by its status. */
const reviewSubmittedAt = async (request: HostRequest, ref: PullRequestRef, reviewId: string): Promise<number> => {
    const review = parse(
        z.object({ submitted_at: z.string().nullable().optional() }),
        await readJson(await request(`${repoPath(ref)}/pulls/${ref.number}/reviews/${encodeURIComponent(reviewId)}`)),
    );

    return toMs(review.submitted_at);
};

const reviewSchema = z.object({ html_url: z.string().optional(), id: z.number(), state: z.string() });

/** One `POST .../reviews`: every comment, the verdict and the commit in the same call. */
const submitReview = async (request: HostRequest, ref: PullRequestRef, submission: ReviewSubmission): Promise<SubmittedReview> => {
    if (!SHA.test(submission.commitId)) {
        throw new HostApiError("Not a commit id", 404);
    }

    const response = await request(`${repoPath(ref)}/pulls/${ref.number}/reviews`, {
        json: {
            body: submission.body,
            comments: submission.comments.map((comment) => {
                return {
                    body: comment.body,
                    line: comment.line,
                    path: comment.path,
                    side: HOST_SIDES[comment.side],
                    ...(comment.startLine !== null && { start_line: comment.startLine, start_side: HOST_SIDES[comment.side] }),
                };
            }),
            commit_id: submission.commitId,
            event: EVENTS[submission.verdict],
        },
        method: "POST",
    });
    let review: z.infer<typeof reviewSchema>;

    try {
        review = parse(reviewSchema, await readJson(response));
    } catch {
        // The host answered 2xx, so it took the review; we just cannot say which one it is.
        throw new HostApiError("The host's answer to the review could not be read", 0, false, { unconfirmed: true });
    }

    // With an event the review is submitted; a pending one is not a review anybody can see yet, and
    // while it exists GitHub refuses the reviewer another, so a retry would fail: the wording says so.
    if (review.state === "PENDING") {
        throw new HostApiError("The host kept the review as a pending draft, which blocks another review", 0, false, { unconfirmed: true });
    }

    return { id: String(review.id), url: webUrl(review.html_url) };
};

// ─── Checks ─────────────────────────────────────────────────────────────────

const checkRunsSchema = z.object({
    check_runs: z.array(z.unknown()),
    total_count: z.number(),
});

const checkRunSchema = z.object({
    conclusion: z.string().nullable(),
    html_url: z.string().nullable().optional(),
    id: z.number().optional(),
    name: z.string(),
    status: z.string(),
});

const commitStatusSchema = z.object({
    statuses: z.array(z.unknown()),
    total_count: z.number().optional(),
});

const statusSchema = z.object({ context: z.string(), state: z.string(), target_url: z.string().nullable().optional() });

const finishedRunSchema = z.object({ completed_at: z.string() });
const finishedStatusSchema = z.object({ state: z.enum(["error", "failure", "success"]), updated_at: z.string() });

/** When the newest check run or commit status finished; 0 when none did. */
const newestFinishOf = (runs: ReadonlyArray<unknown>, statuses: ReadonlyArray<unknown>): number => {
    const finishedRuns = runs.map((run) => finishedRunSchema.safeParse(run).data?.completed_at);
    const finishedStatuses = statuses.map((status) => finishedStatusSchema.safeParse(status).data?.updated_at);

    return Math.max(0, ...[...finishedRuns, ...finishedStatuses].map((at) => toMs(at)));
};

const CONCLUSIONS: Record<string, CheckState> = {
    action_required: "failure",
    cancelled: "cancelled",
    failure: "failure",
    neutral: "neutral",
    skipped: "skipped",
    stale: "neutral",
    startup_failure: "failure",
    success: "success",
    timed_out: "failure",
};

const runState = (status: string, conclusion: string | null): CheckState =>
    status === "completed" && conclusion !== null ? (CONCLUSIONS[conclusion] ?? "neutral") : "pending";

const STATUS_STATES: Record<string, CheckState> = { error: "failure", failure: "failure", success: "success" };

const statusState = (state: string): CheckState => STATUS_STATES[state] ?? "pending";

/** Longest branch name that is read; a longer one is treated as unreadable rather than sent. */
const BRANCH_MAX_CHARS = 250;

/**
 * A branch name as a URL path, one encoded segment at a time, or `undefined` when it cannot be one safely. Git allows
 * almost any character in a name, so the characters are not limited, only the segments that would walk the path
 * (`.`, `..`) or vanish (empty).
 */
const branchPath = (branch: string): string | undefined => {
    const segments = branch.split("/");

    if (branch.length > BRANCH_MAX_CHARS || segments.some((segment) => ["", ".", ".."].includes(segment))) {
        return undefined;
    }

    try {
        return segments.map((segment) => encodeURIComponent(segment)).join("/");
    } catch {
        // A lone surrogate cannot be encoded.
        return undefined;
    }
};

const comparisonSchema = z.object({ ahead_by: z.int().nonnegative(), behind_by: z.int().nonnegative() });

/**
 * `GET /repos/{o}/{r}/compare/{base}...{sha}`: the head by its commit, which the host finds in a fork too (a fork shares the
 * base repository's network). Only the counts are read, and the host sends them on every page but lists the changed files
 * (patches included, up to 300) only on the first, so the second page of one commit is asked for: a large diff is
 * never downloaded and cannot outgrow the response cap.
 */
const compareWithBase = async (request: HostRequest, ref: PullRequestRef, baseBranch: string, headSha: string): Promise<BranchComparison> => {
    const base = branchPath(baseBranch);

    if (base === undefined || !SHA.test(headSha)) {
        throw new HostApiError("Not a branch and commit to compare", 404);
    }

    const comparison = parse(
        comparisonSchema,
        await readJson(await request(`${repoPath(ref)}/compare/${base}...${headSha}`, { query: { page: 2, per_page: 1 } })),
    );

    return { aheadBy: comparison.ahead_by, behindBy: comparison.behind_by };
};

const createdPullRequestSchema = z.object({ html_url: z.string().nullable().optional(), number: z.int().positive() });

/**
 * Opens a pull request for a branch that is already pushed, and answers its web page. The branch names become JSON
 * values (never a URL path), and the repository address is the host's own `owner/name`.
 *
 * A 2xx whose body cannot be read is NOT a failure to report as "nothing happened": the host may have opened it, so the
 * answer is marked unconfirmed and a caller looks before trying again.
 */
const createPullRequest = async (request: HostRequest, input: CreatePullRequestInput): Promise<CreatedPullRequest> => {
    const parts = splitGithubRepo(input.repository);

    if (!parts) {
        throw new HostApiError("Not a GitHub pull request address", 404);
    }

    // The names are JSON values, not path parts: `branchPath` only vets them (an encoded `+` would name another branch).
    if (branchPath(input.base) === undefined || branchPath(input.head) === undefined) {
        throw new HostApiError("Not a branch this can open a pull request from", 404);
    }

    const response = await request(`/repos/${parts.owner}/${parts.name}/pulls`, {
        json: { base: input.base, body: input.body, head: input.head, title: input.title },
        method: "POST",
    });
    let created: z.infer<typeof createdPullRequestSchema>;

    try {
        created = parse(createdPullRequestSchema, await readJson(response));
    } catch {
        // The host answered 2xx, so it took the request; we just cannot say which pull request it is.
        throw new HostApiError("The host's answer to the pull request could not be read", 0, false, { unconfirmed: true });
    }

    return { url: webUrl(created.html_url) ?? `${GITHUB_WEB_ORIGIN}/${parts.owner}/${parts.name}/pull/${String(created.number)}` };
};

const openPullRequestsSchema = z.array(z.object({ html_url: z.string().nullable().optional(), number: z.int().positive() }));

/** The open pull request from a branch of the repository itself, or `undefined`. The head is `owner:branch`, as the host wants it. */
const findOpenPullRequest = async (request: HostRequest, input: { head: string; repository: string }): Promise<CreatedPullRequest | undefined> => {
    const parts = splitGithubRepo(input.repository);

    if (!parts || branchPath(input.head) === undefined) {
        return undefined;
    }

    const response = await request(`/repos/${parts.owner}/${parts.name}/pulls`, {
        query: { head: `${parts.owner}:${input.head}`, per_page: 1, state: "open" },
    });
    const [found] = parse(openPullRequestsSchema, await readJson(response));

    return found === undefined
        ? undefined
        : { url: webUrl(found.html_url) ?? `${GITHUB_WEB_ORIGIN}/${parts.owner}/${parts.name}/pull/${String(found.number)}` };
};

/** Reads a source of required-check rules, which may be withheld: only a sign-in or rate-limit problem is the caller's. */
const readable = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
    try {
        return await read();
    } catch (error) {
        if (!(error instanceof HostApiError) || error.status === 401 || error.rateLimited) {
            throw error;
        }

        return undefined;
    }
};

const rulesSchema = z.array(
    z.object({
        // Other rules (`pull_request`, `merge_queue`...) carry parameters of their own, without this key.
        parameters: z.object({ required_status_checks: z.array(z.object({ context: z.string() })).optional() }).optional(),
        type: z.string(),
    }),
);

const protectionSchema = z.object({ checks: z.array(z.object({ context: z.string() })).optional(), contexts: z.array(z.string()) });

/**
 * The required-check patterns of the rulesets that apply to `branch`; anyone who can read the repository can read these.
 * `complete` is false when the rules fill a whole page: the host may hold more.
 */
const rulesetPatterns = async (request: HostRequest, ref: PullRequestRef, branch: string): Promise<{ complete: boolean; patterns: string[] }> => {
    const rules = parse(rulesSchema, await readJson(await request(`${repoPath(ref)}/rules/branches/${branch}`, { query: { per_page: GITHUB_PAGE_SIZE } })));

    return {
        complete: rules.length < GITHUB_PAGE_SIZE,
        patterns: rules.flatMap((rule) =>
            rule.type === "required_status_checks" ? (rule.parameters?.required_status_checks ?? []).map((check) => check.context) : [],
        ),
    };
};

const branchSchema = z.object({
    protected: z.boolean(),
    protection: z.object({ required_status_checks: protectionSchema.partial().nullable().optional() }).optional(),
});

const contextsOf = (protection: { checks?: { context: string }[]; contexts?: string[] }): string[] => [
    ...(protection.contexts ?? []),
    ...(protection.checks ?? []).map((check) => check.context),
];

/**
 * The patterns of legacy branch protection, or `undefined` when they cannot be told. The host answers 404 both for a branch
 * with no protection and for a reader it will not show the settings to, so a 404 means "none" only when the branch itself
 * says it is not protected; otherwise the branch's own summary is used, and failing that the answer stays unknown.
 */
const protectionPatterns = async (request: HostRequest, ref: PullRequestRef, branch: string): Promise<string[] | undefined> => {
    const repo = repoPath(ref);
    const info = parse(branchSchema, await readJson(await request(`${repo}/branches/${branch}`)));

    if (!info.protected) {
        return [];
    }

    try {
        return contextsOf(parse(protectionSchema, await readJson(await request(`${repo}/branches/${branch}/protection/required_status_checks`))));
    } catch (error) {
        if (!(error instanceof HostApiError) || error.rateLimited || ![403, 404].includes(error.status)) {
            throw error;
        }
    }

    const summary = info.protection?.required_status_checks;

    return summary ? contextsOf(summary) : undefined;
};

const baseSchema = z.object({ base: z.object({ ref: z.string() }) });

const refSchema = z.object({ object: z.object({ sha: z.string() }) });

/** The commit a branch points at now; `undefined` for a name that cannot go in a path. */
const getBranchSha = async (request: HostRequest, repo: string, branch: string): Promise<string | undefined> => {
    const path = branchPath(branch);
    const parts = splitGithubRepo(repo);

    if (path === undefined || !parts) {
        return undefined;
    }

    return parse(refSchema, await readJson(await request(`/repos/${parts.owner}/${parts.name}/git/ref/heads/${path}`))).object.sha;
};

/** What the base branch's rules require; a source that cannot be read leaves `complete` false. */
const requiredChecksOf = async (request: HostRequest, ref: PullRequestRef): Promise<RequiredChecks> => {
    const pull = await readable(async () => parse(baseSchema, await readJson(await request(`${repoPath(ref)}/pulls/${ref.number}`))));

    if (pull === undefined) {
        return { complete: false, patterns: [] };
    }

    const branch = branchPath(pull.base.ref);

    if (branch === undefined) {
        return { complete: false, patterns: [] };
    }

    const [rulesets, protection] = await Promise.all([
        readable(async () => await rulesetPatterns(request, ref, branch)),
        readable(async () => await protectionPatterns(request, ref, branch)),
    ]);

    return {
        complete: rulesets?.complete === true && protection !== undefined,
        patterns: [...(rulesets?.patterns ?? []), ...(protection ?? [])],
    };
};

/** Every page past the first, up to `maxPages`, of a list whose first page said how many it holds. */
const laterPages = async (request: HostRequest, path: string, total: number, maxPages: number, itemsOf: (body: unknown) => unknown[]): Promise<unknown[]> => {
    const pages = Math.min(maxPages, Math.ceil(total / GITHUB_PAGE_SIZE));
    const items: unknown[] = [];

    for (let page = 2; page <= pages; page += 1) {
        items.push(...itemsOf(await readJson(await request(path, { query: { page, per_page: GITHUB_PAGE_SIZE } }))));
    }

    return items;
};

const listChecks = async (request: HostRequest, ref: PullRequestRef, headSha: string, maxPages = 1): Promise<CheckSummary> => {
    if (!SHA.test(headSha)) {
        throw new HostApiError("Not a commit id", 404);
    }

    const base = `${repoPath(ref)}/commits/${headSha}`;
    const settled = await Promise.allSettled([
        request(`${base}/check-runs`, { query: { per_page: GITHUB_PAGE_SIZE } }),
        request(`${base}/status`, { query: { per_page: GITHUB_PAGE_SIZE } }),
    ]);
    const rejected = settled.find((outcome) => outcome.status === "rejected");

    if (rejected) {
        // The other request may have succeeded: its body is still open and nobody will read it.
        await Promise.all(settled.map(async (outcome) => (outcome.status === "fulfilled" ? await discard(outcome.value) : undefined)));

        throw rejected.reason;
    }

    const [runsResponse, statusResponse] = settled.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : []));

    if (!runsResponse || !statusResponse) {
        throw new HostApiError("The host did not answer", 0);
    }

    let runs: z.infer<typeof checkRunsSchema>;

    try {
        runs = parse(checkRunsSchema, await readJson(runsResponse));
    } catch (error) {
        await discard(statusResponse);

        throw error;
    }

    const statuses = parse(commitStatusSchema, await readJson(statusResponse));

    // A reader that wants more than one bounded page (an agent looking for every failure) reads on, page by page.
    if (maxPages > 1) {
        runs.check_runs.push(
            ...(await laterPages(request, `${base}/check-runs`, runs.total_count, maxPages, (body) => parse(checkRunsSchema, body).check_runs)),
        );
        statuses.statuses.push(
            ...(await laterPages(request, `${base}/status`, statuses.total_count ?? 0, maxPages, (body) => parse(commitStatusSchema, body).statuses)),
        );
    }

    const required = await requiredChecksOf(request, ref);
    const finishedAt = newestFinishOf(runs.check_runs, statuses.statuses);
    const checks: CheckRun[] = [
        ...runs.check_runs.flatMap((value) => {
            const run = checkRunSchema.safeParse(value);

            return run.success
                ? [
                      {
                          id: run.data.id !== undefined && Number.isSafeInteger(run.data.id) ? String(run.data.id) : null,
                          name: run.data.name,
                          required: requirementOf(run.data.name, required),
                          state: runState(run.data.status, run.data.conclusion),
                          url: webUrl(run.data.html_url),
                      },
                  ]
                : [];
        }),
        ...statuses.statuses.flatMap((value) => {
            const status = statusSchema.safeParse(value);

            // A status's link is the CI system's own, not a GitHub address: it is not kept. A status cannot be re-run.
            return status.success
                ? [
                      {
                          id: null,
                          name: status.data.context,
                          required: requirementOf(status.data.context, required),
                          state: statusState(status.data.state),
                          url: null,
                      },
                  ]
                : [];
        }),
    ];

    return {
        checks,
        ...(finishedAt > 0 && { finishedAt }),
        required,
        total: runs.total_count + (statuses.total_count ?? statuses.statuses.length),
    };
};

const runAppSchema = z.object({ app: z.object({ slug: z.string() }).nullable().optional() });

/** Actions runs a check run as a job, which can be re-run alone; any other app's check is asked to run again. */
const ACTIONS_APP = "github-actions";

const rerunCheck = async (request: HostRequest, ref: PullRequestRef, checkId: string): Promise<void> => {
    if (!COMMENT_ID.test(checkId)) {
        throw new HostApiError("Not a check id", 404);
    }

    const repo = repoPath(ref);
    const run = parse(runAppSchema, await readJson(await request(`${repo}/check-runs/${checkId}`)));
    const path = run.app?.slug === ACTIONS_APP ? `${repo}/actions/jobs/${checkId}/rerun` : `${repo}/check-runs/${checkId}/rerequest`;

    try {
        await discard(await request(path, { json: {}, method: "POST" }));
    } catch (error) {
        // A 403 that is not a rate limit and says why ("cannot re-run a job while other jobs in the run are in progress") is a
        // refusal of this call, not a lack of access: the reason is what the person needs.
        if (error instanceof HostApiError && error.status === 403 && !error.rateLimited && error.detail !== undefined) {
            throw new HostApiError(error.message, 422, false, { detail: error.detail });
        }

        throw error;
    }
};

const jobRunSchema = z.object({ run_id: z.number() });

/** The workflow run an Actions job belongs to: its jobs re-run together. Any other app's check re-runs alone. */
const rerunGroupOf = async (request: HostRequest, ref: PullRequestRef, checkId: string): Promise<string | null> => {
    if (!COMMENT_ID.test(checkId)) {
        throw new HostApiError("Not a check id", 404);
    }

    const repo = repoPath(ref);
    const run = parse(runAppSchema, await readJson(await request(`${repo}/check-runs/${checkId}`)));

    if (run.app?.slug !== ACTIONS_APP) {
        return null;
    }

    const job = parse(jobRunSchema, await readJson(await request(`${repo}/actions/jobs/${checkId}`)));

    return Number.isSafeInteger(job.run_id) ? String(job.run_id) : null;
};

const runJobsSchema = z.object({ jobs: z.array(z.object({ conclusion: z.string().nullable(), id: z.number() })), total_count: z.number() });

/** Conclusions the host's "re-run failed jobs" call re-runs. */
const RERUN_FAILED_CONCLUSIONS: ReadonlySet<string> = new Set(["action_required", "cancelled", "failure", "startup_failure", "timed_out"]);

/** The latest jobs of a workflow run that its "re-run failed jobs" call would re-run; `null` past one page of jobs. */
const rerunnableOfGroup = async (request: HostRequest, ref: PullRequestRef, groupId: string): Promise<string[] | null> => {
    if (!COMMENT_ID.test(groupId)) {
        throw new HostApiError("Not a workflow run id", 404);
    }

    const page = parse(
        runJobsSchema,
        await readJson(await request(`${repoPath(ref)}/actions/runs/${groupId}/jobs`, { query: { filter: "latest", per_page: GITHUB_PAGE_SIZE } })),
    );

    if (page.total_count > page.jobs.length) {
        return null;
    }

    return page.jobs.flatMap((job) => (job.conclusion !== null && RERUN_FAILED_CONCLUSIONS.has(job.conclusion) ? [String(job.id)] : []));
};

/** One call that re-runs every failed job of a workflow run: re-running them one by one is refused after the first. */
const rerunFailedOfGroup = async (request: HostRequest, ref: PullRequestRef, groupId: string): Promise<void> => {
    if (!COMMENT_ID.test(groupId)) {
        throw new HostApiError("Not a workflow run id", 404);
    }

    try {
        await discard(await request(`${repoPath(ref)}/actions/runs/${groupId}/rerun-failed-jobs`, { json: {}, method: "POST" }));
    } catch (error) {
        // As for one job: a 403 that says why is a refusal of this call, and its reason is what the person needs.
        if (error instanceof HostApiError && error.status === 403 && !error.rateLimited && error.detail !== undefined) {
            throw new HostApiError(error.message, 422, false, { detail: error.detail });
        }

        throw error;
    }
};

const checkOutputSchema = z.object({
    app: z.object({ slug: z.string() }).nullable().optional(),
    output: z
        .object({ summary: z.string().nullable().optional(), text: z.string().nullable().optional(), title: z.string().nullable().optional() })
        .nullable()
        .optional(),
});

/** The job's log answer: `undefined` when the host has none to give (expired, not written yet, gone), `refused` on a 403. */
const jobLogAnswer = async (request: HostRequest, ref: PullRequestRef, checkId: string, timeoutMs: number): Promise<Response | "refused" | undefined> => {
    try {
        // An Actions job has the id of its check run, so the check's id names the job.
        return await request(`${repoPath(ref)}/actions/jobs/${checkId}/logs`, { redirect: "return", timeoutMs });
    } catch (error) {
        // Gone, never written, or refused to this account (403 that is not a rate limit): the check's own output is next.
        if (error instanceof HostApiError && !error.rateLimited && [404, 410].includes(error.status)) {
            return undefined;
        }

        if (error instanceof HostApiError && !error.rateLimited && error.status === 403) {
            return "refused";
        }

        throw error;
    }
};

/** A job log: the API answers with a redirect to a signed address on a storage origin, read there without the token. */
const jobLog = async (
    request: HostRequest,
    ref: PullRequestRef,
    checkId: string,
    maxChars: number,
    timeoutMs: number,
): Promise<CheckLog | "refused" | undefined> => {
    // One deadline for the whole log read: the API's answer, then the download, each gets only what is left of it.
    const deadline = Date.now() + timeoutMs;
    const answer = await jobLogAnswer(request, ref, checkId, Math.min(timeoutMs, FETCH_TIMEOUT_MS));

    if (answer === undefined || answer === "refused") {
        return answer;
    }

    const location = answer.headers.get("location");

    if (answer.status < 300 || answer.status >= 400) {
        // A host that answers the log in place: read it here, it came from the API's own origin.
        const read = await readTail(answer).catch(() => {
            // Cut off before any byte (its deadline, the connection): a host failure, so the check's own output is next.
            throw new HostApiError("The log could not be read", 0);
        });

        return excerptRead(read, maxChars);
    }

    if (location === null || !isLogAddress(location)) {
        return undefined;
    }

    // Not followed: the signed address is the log itself, and a redirect from it leads nowhere this reads.
    // A log is a large download: the longer deadline, and what arrived before it fires is still read (`readTail`).
    const response = await fetchWithDeadline(location, { redirect: "manual", timeoutMs: Math.max(1, deadline - Date.now()) }).catch(() => {
        throw new HostApiError("The log could not be fetched", 0);
    });

    if (!response.ok) {
        await discard(response);

        // A log that has expired, or is not written yet, is a check without one.
        return undefined;
    }

    const read = await readTail(response).catch(() => {
        throw new HostApiError("The log could not be read", 0);
    });

    return excerptRead(read, maxChars);
};

const readCheckLog = async (
    request: HostRequest,
    ref: PullRequestRef,
    checkId: string,
    maxChars: number,
    timeoutMs: number = FETCH_TIMEOUT_LONG_MS,
): Promise<CheckLog> => {
    if (!COMMENT_ID.test(checkId)) {
        throw new HostApiError("Not a check id", 404);
    }

    // The caller's time budget covers every request of this read, not the download alone.
    const deadline = Date.now() + timeoutMs;
    const left = (): number => Math.max(1, deadline - Date.now());
    const run = parse(
        checkOutputSchema,
        await readJson(await request(`${repoPath(ref)}/check-runs/${checkId}`, { timeoutMs: Math.min(left(), FETCH_TIMEOUT_MS) })),
    );

    // A log that could not be had in the time left (or the host could not be reached for it) is no log: the check's own
    // output, already read, is the excerpt then. A rate limit is the host's answer, and stays one.
    const log =
        run.app?.slug === ACTIONS_APP
            ? await jobLog(request, ref, checkId, maxChars, left()).catch((error: unknown) => {
                  if (error instanceof HostApiError && !error.rateLimited && error.status === 0) {
                      return undefined;
                  }

                  throw error;
              })
            : undefined;

    if (log !== undefined && log !== "refused" && log.excerpt !== "") {
        return log;
    }

    // Any other app reports what failed in the check's own output.
    const output = [run.output?.title, run.output?.summary, run.output?.text]
        .filter((part): part is string => typeof part === "string" && part.trim() !== "")
        .join("\n\n");

    if (output === "") {
        // A log refused to the account is one that may exist: unavailable, not absent.
        return { excerpt: "", source: "none", truncated: false, ...(log === "refused" && { refused: true as const }) };
    }

    return { ...excerptLog(output, maxChars), source: "check_output" };
};

// ─── Merge ──────────────────────────────────────────────────────────────────

const mergeSettingsSchema = z.object({
    allow_auto_merge: z.boolean().optional(),
    allow_merge_commit: z.boolean().optional(),
    allow_rebase_merge: z.boolean().optional(),
    allow_squash_merge: z.boolean().optional(),
    default_branch: z.string().optional(),
    delete_branch_on_merge: z.boolean().optional(),
});

const mergeabilitySchema = z.object({
    auto_merge: z.unknown().nullable().optional(),
    base: z.object({ repo: z.object({ id: z.number() }).nullable().optional() }).optional(),
    head: z.object({ ref: z.string().optional(), repo: z.object({ id: z.number() }).nullable().optional(), sha: z.string() }).optional(),
    mergeable_state: z.string().optional(),
    stack: pullStackSchema,
});

const getDefaultBranch = async (request: HostRequest, repo: string): Promise<string> => {
    const parts = splitGithubRepo(repo);

    if (!parts) {
        throw new HostApiError("Not a GitHub repository address", 404);
    }

    const read = await readJson(await request(`/repos/${parts.owner}/${parts.name}`));

    return requireDefaultBranch(parse(z.object({ default_branch: z.string().nullish() }), read).default_branch);
};

/**
 * Whether another open pull request is to merge into `branch`. Deleting its base through the API closes such a pull request for good;
 * only the repository's own setting moves it to the next base.
 */
const isBaseOfAnother = async (request: HostRequest, ref: PullRequestRef, branch: string): Promise<boolean> => {
    const response = await request(`${repoPath(ref)}/pulls`, { query: { base: branch, per_page: 1, state: "open" } });

    return parse(z.array(z.unknown()), await readJson(response)).length > 0;
};

/** What a merge does to the head branch. Read again right before a merge that is to delete it: the settings may have changed. */
const branchDeletionOf = async (
    request: HostRequest,
    ref: PullRequestRef,
    settings: z.infer<typeof mergeSettingsSchema>,
    pull: z.infer<typeof mergeabilitySchema>,
): Promise<BranchDeletion> => {
    const branch = pull.head?.ref;
    const path = branch === undefined ? undefined : branchPath(branch);

    if (
        branch === undefined ||
        path === undefined ||
        pull.head?.repo?.id === undefined ||
        pull.head.repo.id !== pull.base?.repo?.id ||
        branch === settings.default_branch
    ) {
        return "none";
    }

    if (settings.delete_branch_on_merge === true) {
        return "always";
    }

    try {
        // Rulesets count as protection here too.
        const [{ protected: isProtected }, isBase] = await Promise.all([
            request(`${repoPath(ref)}/branches/${path}`).then(async (response) => parse(branchSchema, await readJson(response))),
            isBaseOfAnother(request, ref, branch),
        ]);

        return isProtected || isBase ? "none" : "offered";
    } catch (error) {
        // Gone already.
        if (error instanceof HostApiError && error.status === 404) {
            return "none";
        }

        throw error;
    }
};

/** Deletes the branch a merge came from, only while it is still at the commit that was merged. The merge is done, so nothing here fails it. */
const deleteMergedBranch = async (request: HostRequest, ref: PullRequestRef, branch: string, headSha: string): Promise<"deleted" | "kept"> => {
    try {
        if ((await getBranchSha(request, ref.repository, branch)) !== headSha || (await isBaseOfAnother(request, ref, branch))) {
            return "kept";
        }

        await discard(await request(`${repoPath(ref)}/git/refs/heads/${String(branchPath(branch))}`, { method: "DELETE" }));

        return "deleted";
    } catch (error) {
        return error instanceof HostApiError && error.status === 404 ? "deleted" : "kept";
    }
};

const getMergeStatus = async (request: HostRequest, ref: PullRequestRef): Promise<MergeStatus> => {
    const repo = repoPath(ref);
    const settings = parse(mergeSettingsSchema, await readJson(await request(repo)));
    const pull = parse(mergeabilitySchema, await readJson(await request(`${repo}/pulls/${ref.number}`)));
    const allowed: [MergeMethod, boolean | undefined][] = [
        ["merge", settings.allow_merge_commit],
        ["squash", settings.allow_squash_merge],
        ["rebase", settings.allow_rebase_merge],
    ];

    return {
        autoMergeAllowed: settings.allow_auto_merge === true,
        autoMergeEnabled: pull.auto_merge != null,
        branchDeletion: await branchDeletionOf(request, ref, settings, pull),
        methods: allowed.flatMap(([method, on]) => (on === true ? [method] : [])),
        // Read with the same pull request: a stacked one costs one more request, for the stack's members.
        stack: await stackOrUnreadable(async () => await stackOf(request, repo, ref.number, pull)),
        state: MERGE_STATES[pull.mergeable_state ?? ""] ?? "unknown",
    };
};

const mergedSchema = z.object({ merged: z.boolean(), message: z.string().optional(), sha: z.string().nullish() });

const mergedPullSchema = z.object({ head: z.object({ sha: z.string() }), merge_commit_sha: z.string().nullable().optional(), merged: z.boolean().optional() });

/**
 * Whether the pull request is already merged at `headSha`: a second tab's merge, or a retry, is then the same merge done,
 * not a refusal. `undefined` when the host answered that it is not; a read that could not be answered (rate limited, down, unreadable) is
 * unconfirmed, because the merge may have happened.
 */
const alreadyMerged = async (request: HostRequest, ref: PullRequestRef, headSha: string): Promise<MergedPullRequest | undefined> => {
    try {
        const pull = parse(mergedPullSchema, await readJson(await request(`${repoPath(ref)}/pulls/${ref.number}`)));

        return pull.merged === true && pull.head.sha === headSha ? { sha: pull.merge_commit_sha ?? null } : undefined;
    } catch (error) {
        // A read the host answered with a refusal says nothing about the merge; one it could not answer (throttled, down, unreadable) may hide it.
        if (error instanceof HostApiError && (error.rateLimited || error.status === 0 || error.status >= 500)) {
            throw new HostApiError("The host could not say whether the pull request was merged", 0, false, { unconfirmed: true });
        }

        if (error instanceof HostApiError) {
            return undefined;
        }

        throw error;
    }
};

/** The head branch a merge is asked to delete, or `undefined` where the repository deletes it by itself. Refused, before the merge, for one that stays. */
const requireDeletableBranch = async (request: HostRequest, ref: PullRequestRef): Promise<string | undefined> => {
    const settings = parse(mergeSettingsSchema, await readJson(await request(repoPath(ref))));
    const pull = parse(mergeabilitySchema, await readJson(await request(`${repoPath(ref)}/pulls/${ref.number}`)));
    const deletion = await branchDeletionOf(request, ref, settings, pull);

    if (deletion === "none") {
        throw new HostApiError("The branch may not be deleted", 422, false, { detail: BRANCH_STAYS_REASON });
    }

    return deletion === "always" ? undefined : pull.head?.ref;
};

/** One `PUT .../merge` naming the head the person saw: the host merges that commit or refuses, with its reason. */
const mergePullRequest = async (
    request: HostRequest,
    ref: PullRequestRef,
    merge: MergeRequest,
    beforeWrite?: () => Promise<void>,
): Promise<MergedPullRequest> => {
    if (!SHA.test(merge.headSha)) {
        throw new HostApiError("Not a commit id", 404);
    }

    const branch = merge.deleteSourceBranch === true ? await requireDeletableBranch(request, ref) : undefined;
    // The branch goes only once the merge is certain.
    const merged = async (sha: string | null): Promise<MergedPullRequest> => {
        return { sha, ...(branch !== undefined && { sourceBranch: await deleteMergedBranch(request, ref, branch, merge.headSha) }) };
    };

    // The merge names only the head: the caller's base check runs here, immediately before the PUT.
    await beforeWrite?.();

    let response: Response;

    try {
        response = await request(`${repoPath(ref)}/pulls/${ref.number}/merge`, {
            json: {
                merge_method: merge.method,
                sha: merge.headSha,
                ...(merge.method === "squash" && merge.commit !== undefined && { commit_message: merge.commit.body, commit_title: merge.commit.title }),
            },
            method: "PUT",
        });
    } catch (error) {
        // 405 ("not mergeable") and 409 ("head modified") are also what a merge that already happened answers.
        if (error instanceof HostApiError && !error.rateLimited && [405, 409].includes(error.status)) {
            const done = await alreadyMerged(request, ref, merge.headSha);

            if (done) {
                return await merged(done.sha);
            }
        }

        throw error;
    }

    let result: z.infer<typeof mergedSchema>;

    try {
        result = parse(mergedSchema, await readJson(response));
    } catch {
        // The host answered 2xx, so it merged; we just cannot say which commit.
        throw new HostApiError("The host's answer to the merge could not be read", 0, false, { unconfirmed: true });
    }

    if (!result.merged) {
        throw new HostApiError("The host did not merge", 405, false, { detail: result.message });
    }

    return await merged(result.sha ?? null);
};

const AUTO_MERGE_METHODS = { merge: "MERGE", rebase: "REBASE", squash: "SQUASH" } as const satisfies Record<MergeMethod, string>;

const ENABLE_AUTO_MERGE = `mutation ($pullRequestId: ID!, $method: PullRequestMergeMethod!, $expectedHeadOid: GitObjectID!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $method, expectedHeadOid: $expectedHeadOid }) { pullRequest { autoMergeRequest { enabledAt } } }
}`;
const DISABLE_AUTO_MERGE = `mutation ($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) { pullRequest { autoMergeRequest { enabledAt } } }
}`;

const autoMergeResultSchema = z.object({ pullRequest: z.object({ autoMergeRequest: z.unknown().nullable() }) });

const setAutoMerge = async (
    request: HostRequest,
    ref: PullRequestRef,
    enabled: boolean,
    method: MergeMethod,
    headSha: string,
    beforeWrite?: () => Promise<void>,
): Promise<void> => {
    // Turning it on names the head the person looked at, so a branch that moved since is not merged unseen.
    if (enabled && !SHA.test(headSha)) {
        throw new HostApiError("Not a commit id", 404);
    }

    const pullRequestId = await pullNodeId(request, ref);

    // The enabling mutation checks only the head: the caller's comparison check runs after the node lookup, right before it. For both
    // directions the caller learns here that the lookup succeeded and the mutation is next.
    await beforeWrite?.();

    const data = await graphqlRequest(
        request,
        enabled ? ENABLE_AUTO_MERGE : DISABLE_AUTO_MERGE,
        enabled ? { expectedHeadOid: headSha, method: AUTO_MERGE_METHODS[method], pullRequestId } : { pullRequestId },
        z.object({ disablePullRequestAutoMerge: autoMergeResultSchema.optional(), enablePullRequestAutoMerge: autoMergeResultSchema.optional() }),
    );
    const result = enabled ? data.enablePullRequestAutoMerge : data.disablePullRequestAutoMerge;

    // A mutation that answers without the state asked for did not do it.
    if (result === undefined || (result.pullRequest.autoMergeRequest != null) !== enabled) {
        throw new HostApiError("The host did not confirm the auto-merge change", 0);
    }
};

const PULL_EDIT_MUTATION = `mutation ($input: UpdatePullRequestInput!) { updatePullRequest(input: $input) { pullRequest { id title body } } }`;
const REQUEST_REVIEWERS_MUTATION = `mutation ($pullRequestId: ID!, $logins: [String!]!) { requestReviewsByLogin(input: { pullRequestId: $pullRequestId, userLogins: $logins, union: true }) { pullRequest { id } } }`;
const REVERT_MUTATION = `mutation ($pullRequestId: ID!, $title: String, $body: String) { revertPullRequest(input: { pullRequestId: $pullRequestId, title: $title, body: $body }) { revertPullRequest { number url } } }`;

/**
 * A GitHub login: letters and digits, with single hyphens or underscores between them (managed users have underscores),
 * at most 39 characters. A trailing or doubled hyphen or underscore is not a login.
 */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|[-_](?=[A-Za-z0-9])){0,38}$/u;
const CRLF = /\r\n/gu;

/** Reviewers one call may add; a longer list is refused rather than split without the person knowing. */
export const MAX_REVIEWERS_PER_CALL = 15;

/**
 * A mutation the host accepted but whose answer could not be read may have happened, so it is unconfirmed and a retry is
 * not offered as safe. A real refusal (a status, the host's reason, a rate limit) keeps its own classification.
 */
const confirmedOrUnknown = async <T>(mutation: () => Promise<T>): Promise<T> => {
    try {
        return await mutation();
    } catch (error) {
        // A real refusal always carries a status, so only a failure that could not be read lands here.
        if (error instanceof HostApiError && error.status === 0 && !error.unconfirmed && !error.rateLimited) {
            throw new HostApiError("The host's answer to the change could not be read", 0, false, { unconfirmed: true });
        }

        throw error;
    }
};

const editedSchema = z.object({ pullRequest: z.object({ body: z.string().nullable(), id: z.string(), title: z.string() }).nullable() }).nullable();

const editPullRequest = async (request: HostRequest, ref: PullRequestRef, edit: PullRequestEdit, beforeWrite?: () => Promise<void>): Promise<void> => {
    // The title is compared after the host's own trimming, so a stray space does not read as a change the host did not keep.
    const title = edit.title?.trim();

    // getPullRequest cuts a long description for display, so an edit built on that cut would overwrite the rest. A change
    // to the description is refused while the host's current one is longer than what is read.
    const current = edit.body === undefined ? null : await getPullRequest(request, ref);

    if (current?.bodyTruncated === true) {
        throw new HostApiError("The description is too long to edit", 422, false, { detail: BODY_TOO_LONG_REASON });
    }

    // A description another editor changed since the caller read it is theirs to keep: the caller offers the choice.
    if (current !== null && edit.bodyAtRead !== undefined && current.body.replaceAll(CRLF, "\n") !== edit.bodyAtRead.replaceAll(CRLF, "\n")) {
        throw new HostApiError("The description changed since it was read", 409, false, { detail: DESCRIPTION_CHANGED_REASON });
    }

    const pullRequestId = await pullNodeId(request, ref);

    await beforeWrite?.();

    const data = await confirmedOrUnknown(
        async () =>
            await graphqlRequest(
                request,
                PULL_EDIT_MUTATION,
                // Only the fields the person changed go in the input: a field left out is not sent at all, so it keeps its value.
                { input: { pullRequestId, ...(title !== undefined && { title }), ...(edit.body !== undefined && { body: edit.body }) } },
                z.object({ updatePullRequest: editedSchema.optional() }),
                "/graphql",
                { untypedMayHaveRun: true },
            ),
    );
    const pull = data.updatePullRequest?.pullRequest;

    // A mutation that answers without the pull request did not change it. What the host kept must match what was asked
    // (line endings aside): a title or description it changed is not a confirmed edit.
    if (
        pull == null ||
        (title !== undefined && pull.title.trim() !== title) ||
        (edit.body !== undefined && (pull.body ?? "").replaceAll(CRLF, "\n") !== edit.body.replaceAll(CRLF, "\n"))
    ) {
        throw new HostApiError("The host did not confirm the edit", 0, false, { unconfirmed: true });
    }
};

const isReviewerLogin = (login: string): boolean => LOGIN.test(login);

const requestReviewers = async (request: HostRequest, ref: PullRequestRef, reviewerLogins: string[]): Promise<void> => {
    if (reviewerLogins.length === 0 || reviewerLogins.length > MAX_REVIEWERS_PER_CALL || reviewerLogins.some((login) => !isReviewerLogin(login))) {
        throw new HostApiError("Not a list of logins", 422);
    }

    const pullRequestId = await pullNodeId(request, ref);
    const data = await confirmedOrUnknown(
        async () =>
            await graphqlRequest(
                request,
                REQUEST_REVIEWERS_MUTATION,
                { logins: reviewerLogins, pullRequestId },
                z.object({ requestReviewsByLogin: z.object({ pullRequest: z.object({ id: z.string() }).nullable() }).optional() }),
                "/graphql",
                { untypedMayHaveRun: true },
            ),
    );

    if (data.requestReviewsByLogin?.pullRequest == null) {
        throw new HostApiError("The host did not confirm the review request", 0, false, { unconfirmed: true });
    }
};

const LABELS_MUTATION = `mutation ($pullRequestId: ID!, $add: [ID!]!, $remove: [ID!]!, $adds: Boolean!, $removes: Boolean!) {
  addLabelsToLabelable(input: { labelableId: $pullRequestId, labelIds: $add }) @include(if: $adds) { clientMutationId }
  removeLabelsFromLabelable(input: { labelableId: $pullRequestId, labelIds: $remove }) @include(if: $removes) { clientMutationId }
}`;

const labelIdsSchema = z.object({ repository: z.record(z.string(), z.object({ id: z.string() }).nullable()).nullable() });

/** The labels to add and to take away, by the ids the host knows them by. The names travel as variables; the query's text only counts them. */
const readLabelIds = async (
    request: HostRequest,
    ref: PullRequestRef,
    { addLabels, removeLabels }: Pick<LabelsAndReviewersChange, "addLabels" | "removeLabels">,
): Promise<{ add: string[]; pullRequestId: string; remove: string[] }> => {
    const names = [...addLabels, ...removeLabels];
    const keys = names.map((_name, index) => `l${String(index)}`);
    const query = `query ($owner: String!, $name: String!, $number: Int!, ${keys.map((key) => `$${key}: String!`).join(", ")}) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } ${keys.map((key) => `${key}: label(name: $${key}) { id }`).join(" ")} }
}`;
    const variables = { ...repoParts(ref), ...Object.fromEntries(names.map((label, index) => [`l${String(index)}`, label])) };
    const { repository: found } = await graphqlRequest(request, query, variables, labelIdsSchema);

    if (found?.["pullRequest"] == null) {
        throw new HostApiError("The pull request was not found", 404);
    }

    const ids = keys.map((key) => found[key]?.id);
    const unknown = addLabels.find((_label, index) => ids[index] === undefined);

    if (unknown !== undefined) {
        throw new HostApiError("No such label", 422, false, { detail: `This repository has no label "${unknown}".` });
    }

    return {
        add: ids.slice(0, addLabels.length).filter((id) => id !== undefined),
        pullRequestId: found["pullRequest"].id,
        // One the repository no longer has is on no pull request either.
        remove: ids.slice(addLabels.length).filter((id) => id !== undefined),
    };
};

/** GitHub has no one call for all of it: labels, requests and the taking back of a request go out as one call each. */
const changeLabelsAndReviewers = async (request: HostRequest, ref: PullRequestRef, change: LabelsAndReviewersChange): Promise<LabelsAndReviewers> => {
    const { addLabels, addReviewers, removeLabels, removeReviewers } = change;
    const labels = addLabels.length + removeLabels.length > 0 ? await readLabelIds(request, ref, change) : undefined;
    const refusal = await sendInParts([
        ...(labels !== undefined && labels.add.length + labels.remove.length > 0
            ? [
                  async () => {
                      await confirmedOrUnknown(
                          async () =>
                              await graphqlRequest(
                                  request,
                                  LABELS_MUTATION,
                                  { ...labels, adds: labels.add.length > 0, removes: labels.remove.length > 0 },
                                  z.object({}),
                                  "/graphql",
                                  { untypedMayHaveRun: true },
                              ),
                      );
                  },
              ]
            : []),
        ...(addReviewers.length > 0 ? [async () => await requestReviewers(request, ref, addReviewers)] : []),
        ...(removeReviewers.length > 0
            ? [
                  async () => {
                      await discard(
                          await request(`${repoPath(ref)}/pulls/${ref.number}/requested_reviewers`, { json: { reviewers: removeReviewers }, method: "DELETE" }),
                      );
                  },
              ]
            : []),
    ]);
    const after = await getPullRequest(request, ref).catch(() => {
        throw new HostApiError("The host took the change, but it could not be read again", 0, false, { unconfirmed: true });
    });

    return { labels: after.labels ?? [], reviewers: after.reviewers ?? [], ...(refusal !== undefined && { refusal }) };
};

const setMaintainerEdits = async (request: HostRequest, ref: PullRequestRef, allowed: boolean): Promise<void> => {
    const response = await request(`${repoPath(ref)}/pulls/${ref.number}`, { json: { maintainer_can_modify: allowed }, method: "PATCH" });
    const kept = await readJson(response)
        .then((body) => parse(z.object({ maintainer_can_modify: z.boolean() }), body).maintainer_can_modify)
        .catch(() => {
            throw new HostApiError("The host's answer to the change could not be read", 0, false, { unconfirmed: true });
        });

    if (kept !== allowed) {
        throw new HostApiError("The host did not change it", 422, false, { detail: "GitHub did not change who may push to this branch. Only its author can." });
    }
};

// The mutation's payload carries the new pull request under its own `revertPullRequest` field.
const revertedSchema = z.object({
    revertPullRequest: z
        .object({ revertPullRequest: z.object({ number: z.int().positive(), url: z.string() }).nullable().optional() })
        .nullable()
        .optional(),
});

const revertPullRequest = async (request: HostRequest, ref: PullRequestRef, revert: PullRequestEdit): Promise<RevertPullRequestResult> => {
    const pullRequestId = await pullNodeId(request, ref);
    const data = await confirmedOrUnknown(
        async () =>
            await graphqlRequest(request, REVERT_MUTATION, { body: revert.body, pullRequestId, title: revert.title }, revertedSchema, "/graphql", {
                untypedMayHaveRun: true,
            }),
    );
    const created = data.revertPullRequest?.revertPullRequest;

    // The host took the revert and answered without a usable link: it must not be posted again.
    if (created == null || !created.url.startsWith(`${GITHUB_WEB_ORIGIN}/`)) {
        throw new HostApiError("The host's answer to the revert could not be read", 0, false, { unconfirmed: true });
    }

    return { number: created.number, repository: ref.repository, url: created.url };
};

export const githubDriver: HostDriver = {
    apiOrigin: GITHUB_API_ORIGIN,
    approveRun: async (request, ref, runId) => await approveRun(request, repoPath(ref), runId),
    changedFiles,
    changeLabelsAndReviewers,
    checkoutOf: (ref) => {
        return {
            cli: { name: "gh", repository: ref.repository, server: GITHUB_HOST },
            headRef: `refs/pull/${String(ref.number)}/head`,
        };
    },
    compareWithBase,
    createPullRequest,
    editComment,
    editPullRequest,
    files: githubFileReader,
    findOpenPullRequest,
    getBranchSha,
    getDefaultBranch,
    getMergeStatus,
    getPullRequest,
    git: {
        cloneUrl: (repo) => `${GITHUB_WEB_ORIGIN}/${repo}.git`,
        followRedirects: true,
        // The name GitHub documents for a token of an app; it reads only the password.
        user: "x-access-token",
    },
    headers: { Accept: "application/vnd.github+json", "User-Agent": "neore-chat", "X-GitHub-Api-Version": "2022-11-28" },
    isReviewerLogin,
    issues: githubIssueReader,
    kind: "github",
    listChecks,
    listCommits,
    listDiscussions,
    listFiles,
    listInbox,
    listQueueFacts,
    listReviews,
    listRunsAwaitingApproval: async (request, ref, headSha) => await listRunsAwaitingApproval(request, repoPath(ref), headSha),
    listThreads,
    listViewed,
    mergePullRequest,
    mergeStack: async (request, ref, merge, beforeWrite) => await mergeStack(request, repoPath(ref), ref.number, merge, beforeWrite),
    newestNoteAt,
    normalizeRepository: normalizeRepo,
    pollReviewRequests,
    postComment,
    pullRequestUrl,
    readBackgroundMerge: async (request, ref, id) => await readBackgroundMerge(request, repoPath(ref), ref.number, id),
    readCheckLog,
    readComparison,
    readLogin: signedInLogin,
    readStack: async (request, ref) => await readStack(request, repoPath(ref), ref.number),
    readUpload,
    remotesOf: (repo) => {
        return { https: [`${GITHUB_HOST}/${repo}`], ssh: [{ host: GITHUB_HOST, path: repo }] };
    },
    replyToThread,
    requestReviewers,
    rerunCheck,
    rerunFailedOfGroup,
    rerunGroupOf,
    rerunnableOfGroup,
    revertPullRequest,
    reviewSubmittedAt,
    setAutoMerge,
    setMaintainerEdits,
    setThreadResolved,
    setViewed,
    submitReview,
    textRules: (repo) => {
        const page = `${GITHUB_WEB_ORIGIN}/${repo}`;

        return {
            lineBreaks: true,
            references: {
                commit: `${page}/commit/${ID}`,
                // It sends a pull request's number on to its page.
                numbers: [{ prefix: "#", url: `${page}/issues/${ID}` }],
                person: `${GITHUB_WEB_ORIGIN}/${ID}`,
            },
            uploads: { prefixes: [`${GITHUB_WEB_ORIGIN}/user-attachments/assets/`], root: null },
        };
    },
    view: {
        capabilities: GITHUB_CAPABILITIES,
        connectorSlug: "github",
        label: "GitHub",
        limits: { commits: GITHUB_COMMIT_LIMIT, files: GITHUB_FILE_LIMIT, reviewers: MAX_REVIEWERS_PER_CALL },
        requestNoun: "pull request",
    },
    webhookScheme: "native",
    webOrigin: GITHUB_WEB_ORIGIN,
};
