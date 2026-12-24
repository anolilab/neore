/**
 * The GitLab driver's reads: a merge request, its files, commits, jobs, threads and reviews. One driver per server, since
 * a self-managed one has its own origin and may sit under a path (`https://example.com/gitlab`). Every call goes through
 * the `HostRequest` the caller bound to that origin, so the token reaches nowhere else.
 *
 * Shapes and limits are from GitLab's REST and GraphQL documentation (read 2026-12-24): lists page by 100, a list past
 * 10,000 rows names no total, and a diff holds 1000 files unless a server's administrator changed that.
 */
import z from "zod/v4";

import type { HostDriver } from "../driver";
import { graphqlRequest } from "../graphql";
import { HostApiError } from "../origin-fetch";
import type { HostRequest } from "../origin-fetch";
import { parse, readJson } from "../response";
import type {
    CheckRun,
    CheckState,
    CheckSummary,
    CursorPage,
    FileStatus,
    InboxPage,
    InboxSection,
    MergeState,
    PullRequestDetail,
    PullRequestFile,
    PullRequestRef,
    PullRequestReview,
    PullRequestSummary,
    ReviewThread,
} from "../types";
import { BODY_MAX_CHARS, clampPage, fitPatches, toMs } from "./shared";

/** Files a merge request's diff holds, by GitLab's default. */
const GITLAB_FILE_LIMIT = 1000;
/** Commits read for one merge request: ours, the host sets none. */
const GITLAB_COMMIT_LIMIT = 1000;
const GITLAB_PAGE_SIZE = 100;

const INBOX_PAGE_SIZE = 30;
const MAX_INBOX_PAGE = 100;
const MAX_FILE_PAGE = GITLAB_FILE_LIMIT / GITLAB_PAGE_SIZE;
const MAX_COMMIT_PAGE = GITLAB_COMMIT_LIMIT / GITLAB_PAGE_SIZE;
const THREAD_PAGE_SIZE = 50;
const MAX_THREAD_PAGE = 100;
/** Child pipelines whose jobs one read lists; past them, a child shows as one check. */
const MAX_CHILD_PIPELINES = 10;
const COMMENT_MAX_CHARS = 20_000;

/** The members of the interface this driver has so far. */
type GitlabReads = Pick<
    HostDriver,
    | "apiOrigin"
    | "compareWithBase"
    | "getBranchSha"
    | "getPullRequest"
    | "headers"
    | "kind"
    | "listChecks"
    | "listCommits"
    | "listFiles"
    | "listInbox"
    | "listReviews"
    | "listThreads"
    | "normalizeRepository"
    | "readComparison"
    | "readLogin"
    | "reviewSubmittedAt"
    | "webOrigin"
>;

interface GitlabServer {
    /** The path the server is mounted under (`gitlab`), without slashes at its ends. Unset at the root of its origin. */
    basePath?: string;
    /** `https://gitlab.com`. */
    origin: string;
}

// A name never starts with a dot or a dash: `/-/` ends the project's path in a web address.
const SEGMENT = /^\w[\w.-]{0,254}$/u;
const MAX_SEGMENTS = 21;

/** Whether this is a project's full path, subgroups included (`group/sub/project`). */
const isProject = (project: string): boolean => {
    const segments = project.split("/");

    return segments.length >= 2 && segments.length <= MAX_SEGMENTS && segments.every((segment) => SEGMENT.test(segment));
};

const requireProject = (project: string): string => {
    if (!isProject(project)) {
        throw new HostApiError("Not a GitLab project address", 404);
    }

    return project;
};

const userSchema = z.object({ id: z.int(), username: z.string() });

const mergeRequestSchema = z.object({
    author: userSchema.nullable(),
    created_at: z.string(),
    description: z.string().nullable(),
    detailed_merge_status: z.string().optional(),
    // Empty right after a merge request is created, until the host has made its diff.
    diff_refs: z.object({ head_sha: z.string().nullable(), start_sha: z.string().nullable() }).nullable().optional(),
    diverged_commits_count: z.number().optional(),
    draft: z.boolean().optional(),
    head_pipeline: z.object({ id: z.int(), project_id: z.int() }).nullable().optional(),
    iid: z.int(),
    merged_at: z.string().nullable().optional(),
    sha: z.string().nullable(),
    source_branch: z.string(),
    // Null once a fork is deleted.
    source_project_id: z.int().nullable(),
    state: z.string(),
    target_branch: z.string(),
    target_project_id: z.int(),
    title: z.string(),
    updated_at: z.string(),
    web_url: z.string(),
});

type MergeRequest = z.infer<typeof mergeRequestSchema>;

const listedSchema = z.object({
    author: userSchema.nullable(),
    created_at: z.string(),
    draft: z.boolean().optional(),
    iid: z.int(),
    labels: z.array(z.string()).optional(),
    references: z.object({ full: z.string() }),
    title: z.string(),
    updated_at: z.string(),
    user_notes_count: z.number().optional(),
    web_url: z.string(),
});

const statsSchema = z.object({
    project: z
        .object({
            mergeRequest: z
                .object({
                    commitCount: z.number().nullable(),
                    diffStatsSummary: z.object({ additions: z.number(), deletions: z.number(), fileCount: z.number() }).nullable(),
                })
                .nullable(),
        })
        .nullable(),
});

const STATS_QUERY = `query ($path: ID!, $iid: String!) {
  project(fullPath: $path) { mergeRequest(iid: $iid) { commitCount diffStatsSummary { additions deletions fileCount } } }
}`;

/** `detailed_merge_status`, as ours. Every other status is a rule that is not met yet, so it reads as blocked. */
const MERGE_STATES: Record<string, MergeState> = {
    approvals_syncing: "unknown",
    checking: "unknown",
    conflict: "conflicting",
    draft_status: "draft",
    mergeable: "clean",
    need_rebase: "behind",
    not_open: "unknown",
    preparing: "unknown",
    unchecked: "unknown",
};

const mergeStateOf = (status: string | undefined): MergeState => (status === undefined ? "unknown" : (MERGE_STATES[status] ?? "blocked"));

const stateOf = (state: string): PullRequestDetail["state"] => (state === "merged" || state === "closed" ? state : "open");

/** The job states that are over or need no waiting for; every other state is on its way. */
const CHECK_STATES: Record<string, CheckState> = {
    canceled: "cancelled",
    canceling: "cancelled",
    failed: "failure",
    // Waits for a person to start it.
    manual: "neutral",
    skipped: "skipped",
    success: "success",
};

const checkStateOf = (status: string): CheckState => CHECK_STATES[status] ?? "pending";

const jobSchema = z.object({
    allow_failure: z.boolean().optional(),
    id: z.int(),
    name: z.string(),
    status: z.string(),
    web_url: z.string().nullable().optional(),
});

const bridgeSchema = jobSchema.extend({ downstream_pipeline: z.object({ id: z.int(), project_id: z.int().optional() }).nullable().optional() });

const commitSchema = z.object({ author_name: z.string(), authored_date: z.string().nullable().optional(), id: z.string(), message: z.string() });

const diffSchema = z.object({
    collapsed: z.boolean().optional(),
    deleted_file: z.boolean(),
    diff: z.string(),
    new_file: z.boolean(),
    new_path: z.string(),
    old_path: z.string(),
    renamed_file: z.boolean(),
    too_large: z.boolean().nullable().optional(),
});

const lineSchema = z.object({ new_line: z.int().nullable().optional(), old_line: z.int().nullable().optional() });

const positionSchema = lineSchema.extend({
    head_sha: z.string().nullable().optional(),
    line_range: z.object({ start: lineSchema }).nullable().optional(),
    new_path: z.string().nullable().optional(),
    old_path: z.string().nullable().optional(),
    position_type: z.string().optional(),
});

const discussionSchema = z.object({
    id: z.string(),
    notes: z.array(
        z.object({
            author: userSchema.nullable(),
            body: z.string(),
            created_at: z.string(),
            id: z.int(),
            position: positionSchema.nullable().optional(),
            resolvable: z.boolean().optional(),
            resolved: z.boolean().optional(),
            system: z.boolean(),
        }),
    ),
});

const approvalsSchema = z.object({ approved_by: z.array(z.object({ approved_at: z.string().nullable().optional(), user: userSchema })) });

const reviewersSchema = z.array(z.object({ state: z.string(), user: userSchema }));

/** The entries of a list that have the shape this reads: one odd row does not hide the rest. */
const readable = <T>(schema: z.ZodType<T>, values: unknown[]): T[] =>
    values.flatMap((value) => {
        const parsed = schema.safeParse(value);

        return parsed.success ? [parsed.data] : [];
    });

const readList = async (response: Response): Promise<unknown[]> => parse(z.array(z.unknown()), await readJson(response));

/** How many rows the host says a list has; at least `seen` when it does not say (it leaves the header out past 10,000 rows). */
const totalOf = (response: Response, seen: number): number => {
    const header = response.headers.get("x-total");
    const total = header === null ? NaN : Number(header);

    return Number.isSafeInteger(total) && total >= 0 ? total : seen;
};

const hasNextPage = (response: Response): boolean => (response.headers.get("x-next-page") ?? "") !== "";

const statusOf = (file: z.infer<typeof diffSchema>): FileStatus => {
    if (file.new_file) {
        return "added";
    }

    if (file.deleted_file) {
        return "removed";
    }

    return file.renamed_file ? "renamed" : "modified";
};

const toFile = (file: z.infer<typeof diffSchema>): PullRequestFile => {
    const patch = file.collapsed === true || file.too_large === true || file.diff === "" ? null : file.diff;
    // The host sends the hunks alone, so every line that starts with a sign is a change. It gives no count of its own.
    const lines = patch?.split("\n") ?? [];

    return {
        additions: lines.filter((line) => line.startsWith("+")).length,
        deletions: lines.filter((line) => line.startsWith("-")).length,
        patch,
        patchState: patch === null ? "host_omitted" : "full",
        path: file.new_path,
        previousPath: file.renamed_file ? file.old_path : null,
        status: statusOf(file),
    };
};

/** Lines of the new file where the comment has one, else of the old: a comment on an unchanged line names both. */
const lineOf = (line: z.infer<typeof lineSchema>, side: "new" | "old"): number | null => (side === "new" ? line.new_line : line.old_line) ?? null;

const SECTION_QUERY: Partial<Record<InboxSection, (login: string) => Record<string, string>>> = {
    // `wip` is deprecated since 19.0 for `draft`, which older servers ignore: they would then list every merge request here.
    drafts: () => {
        return { scope: "created_by_me", wip: "yes" };
    },
    mine: () => {
        return { scope: "created_by_me" };
    },
    // By name, not the newer `reviews_for_me` scope, which older servers refuse.
    needsMyReview: (login) => {
        return { reviewer_username: login, scope: "all", wip: "no" };
    },
};

/** `approved:<user>:<time>` or `requested_changes:<user>:0`: GitLab gives a review no id, and this names one standing verdict. */
const reviewIdOf = (state: "approved" | "requested_changes", user: number, at: number): string => `${state}:${String(user)}:${String(at)}`;

export const createGitlabReads = ({ basePath = "", origin }: GitlabServer): GitlabReads => {
    const root = basePath === "" ? "" : `/${basePath}`;
    const webRoot = `${origin}${root}/`;
    const api = `${root}/api/v4`;
    const logins = new WeakMap<HostRequest, Promise<string>>();

    const projectPath = (project: string): string => `${api}/projects/${encodeURIComponent(requireProject(project))}`;

    const mergeRequestPath = (ref: PullRequestRef): string => {
        if (!Number.isSafeInteger(ref.number) || ref.number < 1) {
            throw new HostApiError("Not a GitLab merge request address", 404);
        }

        return `${projectPath(ref.repository)}/merge_requests/${String(ref.number)}`;
    };

    /** A link the host sent, kept only when it leads to this server. */
    const webUrl = (url: string | null | undefined): string | null => (url?.startsWith(webRoot) ? url : null);

    const pageUrl = (ref: PullRequestRef): string => `${webRoot}${ref.repository}/-/merge_requests/${String(ref.number)}`;

    const readMergeRequest = async (request: HostRequest, ref: PullRequestRef, query?: Record<string, string>): Promise<MergeRequest> =>
        parse(mergeRequestSchema, await readJson(await request(mergeRequestPath(ref), { query })));

    const headOf = (mergeRequest: MergeRequest): string => mergeRequest.sha ?? mergeRequest.diff_refs?.head_sha ?? "";

    const readLogin = async (request: HostRequest): Promise<string> => {
        const known = logins.get(request);

        if (known) {
            return await known;
        }

        const read = (async () => parse(z.object({ username: z.string() }), await readJson(await request(`${api}/user`))).username)();

        logins.set(request, read);
        // A failed read is not kept, so a retry asks again.
        read.catch(() => logins.delete(request));

        return await read;
    };

    const toSummary = (item: z.infer<typeof listedSchema>): PullRequestSummary[] => {
        const url = webUrl(item.web_url);
        const [repo = ""] = item.references.full.split("!", 1);

        return url === null || !isProject(repo)
            ? []
            : [
                  {
                      authorLogin: item.author?.username ?? "ghost",
                      commentCount: item.user_notes_count ?? 0,
                      createdAt: toMs(item.created_at),
                      draft: item.draft === true,
                      labels: item.labels ?? [],
                      number: item.iid,
                      repository: repo,
                      title: item.title,
                      updatedAt: toMs(item.updated_at),
                      url,
                  },
              ];
    };

    const listInbox = async (request: HostRequest, section: InboxSection, page: number): Promise<InboxPage> => {
        const current = clampPage(page, MAX_INBOX_PAGE);
        const filter = SECTION_QUERY[section];

        // Not declared by the driver: the page never asks for it.
        if (filter === undefined) {
            return { hasMore: false, items: [], page: current, total: 0 };
        }

        const response = await request(`${api}/merge_requests`, {
            query: {
                ...filter(await readLogin(request)),
                non_archived: "true",
                order_by: "updated_at",
                page: current,
                per_page: INBOX_PAGE_SIZE,
                state: "opened",
            },
        });
        const rows = await readList(response);

        return {
            hasMore: hasNextPage(response) && current < MAX_INBOX_PAGE,
            items: readable(listedSchema, rows).flatMap((item) => toSummary(item)),
            page: current,
            total: totalOf(response, (current - 1) * INBOX_PAGE_SIZE + rows.length),
        };
    };

    const getPullRequest = async (request: HostRequest, ref: PullRequestRef): Promise<PullRequestDetail> => {
        // Checked before either read starts: a throw between the two would leave the first one's failure unhandled.
        const project = requireProject(ref.repository);
        // The REST answer has no line, file or commit count that is a number; GraphQL has them.
        const [mergeRequest, stats] = await Promise.all([
            readMergeRequest(request, ref),
            graphqlRequest(request, STATS_QUERY, { iid: String(ref.number), path: project }, statsSchema, `${root}/api/graphql`),
        ]);
        const counted = stats.project?.mergeRequest;

        if (counted == null) {
            throw new HostApiError("The merge request was not found", 404);
        }

        const body = mergeRequest.description ?? "";
        const mergedAt = toMs(mergeRequest.merged_at);

        return {
            additions: counted.diffStatsSummary?.additions ?? 0,
            authorLogin: mergeRequest.author?.username ?? "ghost",
            baseBranch: mergeRequest.target_branch,
            ...(mergeRequest.diff_refs?.start_sha != null && { baseSha: mergeRequest.diff_refs.start_sha }),
            body: body.slice(0, BODY_MAX_CHARS),
            bodyTruncated: body.length > BODY_MAX_CHARS,
            changedFiles: counted.diffStatsSummary?.fileCount ?? 0,
            commitCount: counted.commitCount ?? 0,
            createdAt: toMs(mergeRequest.created_at),
            deletions: counted.diffStatsSummary?.deletions ?? 0,
            draft: mergeRequest.draft === true,
            headBranch: mergeRequest.source_branch,
            headInBaseRepository: mergeRequest.source_project_id === mergeRequest.target_project_id,
            headSha: headOf(mergeRequest),
            ...(mergedAt > 0 && { mergedAt }),
            mergeState: mergeStateOf(mergeRequest.detailed_merge_status),
            number: mergeRequest.iid,
            repository: ref.repository,
            state: stateOf(mergeRequest.state),
            title: mergeRequest.title,
            updatedAt: toMs(mergeRequest.updated_at),
            url: webUrl(mergeRequest.web_url) ?? pageUrl(ref),
        };
    };

    /** The jobs of one pipeline, up to `maxPages` pages, and how many it has. */
    const listJobs = async (request: HostRequest, pipeline: { id: number; project: number }, prefix: string, maxPages: number) => {
        const checks: CheckRun[] = [];
        let total = 0;

        for (let page = 1; page <= maxPages; page += 1) {
            const response = await request(`${api}/projects/${String(pipeline.project)}/pipelines/${String(pipeline.id)}/jobs`, {
                query: { page, per_page: GITLAB_PAGE_SIZE },
            });
            const rows = await readList(response);

            checks.push(
                ...readable(jobSchema, rows).map((job) => {
                    return {
                        // A job of a fork's pipeline lives in the fork, so the id names the project too.
                        id: `${String(pipeline.project)}/${String(job.id)}`,
                        name: `${prefix}${job.name}`,
                        required: job.allow_failure !== true,
                        state: checkStateOf(job.status),
                        url: webUrl(job.web_url),
                    };
                }),
            );

            total = totalOf(response, (page - 1) * GITLAB_PAGE_SIZE + rows.length);

            if (!hasNextPage(response)) {
                break;
            }
        }

        return { checks, total };
    };

    /** The jobs that start other pipelines. A child's own jobs stand in for it; one in another project is a check of its own. */
    const listDownstream = async (request: HostRequest, pipeline: { id: number; project: number }, maxPages: number) => {
        const response = await request(`${api}/projects/${String(pipeline.project)}/pipelines/${String(pipeline.id)}/bridges`, {
            query: { per_page: GITLAB_PAGE_SIZE },
        });
        const rows = await readList(response);
        const checks: CheckRun[] = [];
        let total = totalOf(response, rows.length);
        let children = 0;

        for (const bridge of readable(bridgeSchema, rows)) {
            const child = bridge.downstream_pipeline;

            if (child?.project_id === pipeline.project && children < MAX_CHILD_PIPELINES) {
                children += 1;

                const jobs = await listJobs(request, { id: child.id, project: pipeline.project }, `${bridge.name} / `, maxPages);

                // A child that may fail does not hold the merge request, whatever its jobs say of themselves.
                checks.push(...jobs.checks.map((check) => (bridge.allow_failure === true ? { ...check, required: false } : check)));
                total += jobs.total - 1;
            } else {
                checks.push({
                    id: null,
                    name: bridge.name,
                    required: bridge.allow_failure !== true,
                    state: checkStateOf(bridge.status),
                    url: webUrl(bridge.web_url),
                });
            }
        }

        return { checks, total };
    };

    const listChecks = async (request: HostRequest, ref: PullRequestRef, headSha: string, maxPages = 1): Promise<CheckSummary> => {
        const mergeRequest = await readMergeRequest(request, ref);

        // The pipeline is the merge request's newest, so it says nothing about an earlier head.
        if (headOf(mergeRequest) !== headSha) {
            throw new HostApiError("The merge request moved on from that commit", 409);
        }

        const required = { complete: true, patterns: [] };

        if (mergeRequest.head_pipeline == null) {
            return { checks: [], required, total: 0 };
        }

        const pipeline = { id: mergeRequest.head_pipeline.id, project: mergeRequest.head_pipeline.project_id };
        const [own, downstream] = await Promise.all([listJobs(request, pipeline, "", maxPages), listDownstream(request, pipeline, maxPages)]);

        return { checks: [...own.checks, ...downstream.checks], required, total: own.total + downstream.total };
    };

    const listThreads = async (request: HostRequest, ref: PullRequestRef, after: string | null): Promise<CursorPage<ReviewThread>> => {
        const page = clampPage(after === null ? 1 : Number(after), MAX_THREAD_PAGE);
        const path = mergeRequestPath(ref);
        const [mergeRequest, response] = await Promise.all([
            readMergeRequest(request, ref),
            request(`${path}/discussions`, { query: { page, per_page: THREAD_PAGE_SIZE } }),
        ]);
        const items = readable(discussionSchema, await readList(response)).flatMap((discussion): ReviewThread[] => {
            const notes = discussion.notes.filter((note) => !note.system);
            const position = notes[0]?.position;
            const file = position?.new_path ?? position?.old_path;

            // Only a thread on a line of the diff: one on the overview, an image or a whole file has no line to show it at.
            if (position?.position_type !== "text" || file == null) {
                return [];
            }

            const side = position.new_line == null ? "old" : "new";
            const line = lineOf(position, side);
            const start = position.line_range == null ? null : lineOf(position.line_range.start, side);
            const resolvable = notes.some((note) => note.resolvable === true);
            const isResolved = resolvable && notes.every((note) => note.resolvable !== true || note.resolved === true);

            return [
                {
                    canResolve: resolvable && !isResolved,
                    canUnresolve: isResolved,
                    commentCount: notes.length,
                    comments: notes.map((note) => {
                        return {
                            authorLogin: note.author?.username ?? "ghost",
                            body: note.body.slice(0, COMMENT_MAX_CHARS),
                            createdAt: toMs(note.created_at),
                            // A reply is posted to the discussion, so a comment's id names both.
                            id: `${discussion.id}:${String(note.id)}`,
                            url: `${pageUrl(ref)}#note_${String(note.id)}`,
                        };
                    }),
                    id: discussion.id,
                    // The host moves a comment's position along with a push until its lines change.
                    isOutdated: position.head_sha !== headOf(mergeRequest),
                    isResolved,
                    line,
                    path: file,
                    side,
                    startLine: start === line ? null : start,
                },
            ];
        });
        const hasMore = hasNextPage(response) && page < MAX_THREAD_PAGE;

        return { endCursor: hasMore ? String(page + 1) : null, hasMore, items };
    };

    /** The verdicts that stand now: GitLab keeps no history of reviews here, only who approves and who asks for changes. */
    const readReviews = async (request: HostRequest, ref: PullRequestRef): Promise<PullRequestReview[]> => {
        const [approvals, reviewers] = await Promise.all([
            request(`${mergeRequestPath(ref)}/approvals`).then(async (response) => parse(approvalsSchema, await readJson(response))),
            request(`${mergeRequestPath(ref)}/reviewers`).then(async (response) => parse(reviewersSchema, await readJson(response))),
        ]);
        const approved = approvals.approved_by.map(({ approved_at: approvedAt, user }): PullRequestReview => {
            const submittedAt = toMs(approvedAt);

            return {
                authorId: String(user.id),
                authorLogin: user.username,
                body: "",
                id: reviewIdOf("approved", user.id, submittedAt),
                state: "approved",
                submittedAt,
            };
        });
        const requested = reviewers.flatMap(({ state, user }): PullRequestReview[] =>
            state === "requested_changes"
                ? [
                      {
                          authorId: String(user.id),
                          authorLogin: user.username,
                          body: "",
                          id: reviewIdOf("requested_changes", user.id, 0),
                          state: "changes_requested",
                          // The host gives the time the person became a reviewer, not the time of the verdict.
                          submittedAt: 0,
                      },
                  ]
                : [],
        );

        return [...requested, ...approved.toSorted((left, right) => right.submittedAt - left.submittedAt)];
    };

    return {
        apiOrigin: origin,
        compareWithBase: async (request, ref, baseBranch, headSha) => {
            const path = mergeRequestPath(ref);
            const [mergeRequest, commits] = await Promise.all([
                readMergeRequest(request, ref, { include_diverged_commits_count: "true" }),
                request(`${path}/commits`, { query: { per_page: 1 } }),
            ]);
            const rows = await readList(commits);

            if (headOf(mergeRequest) !== headSha || mergeRequest.target_branch !== baseBranch || mergeRequest.diverged_commits_count === undefined) {
                throw new HostApiError("The merge request is not at that comparison", 409);
            }

            return { aheadBy: totalOf(commits, rows.length), behindBy: mergeRequest.diverged_commits_count };
        },
        getBranchSha: async (request, repo, branch) => {
            const found = z
                .object({ commit: z.object({ id: z.string() }) })
                .safeParse(await readJson(await request(`${projectPath(repo)}/repository/branches/${encodeURIComponent(branch)}`)));

            return found.success ? found.data.commit.id : undefined;
        },
        getPullRequest,
        headers: { Accept: "application/json", "User-Agent": "neore-chat" },
        kind: "gitlab",
        listChecks,
        listCommits: async (request, ref, page) => {
            const current = clampPage(page, MAX_COMMIT_PAGE);
            const response = await request(`${mergeRequestPath(ref)}/commits`, { query: { page: current, per_page: GITLAB_PAGE_SIZE } });
            const commits = readable(commitSchema, await readList(response)).map((commit) => {
                return { authorName: commit.author_name, committedAt: toMs(commit.authored_date), message: commit.message, sha: commit.id };
            });

            return { commits, hasMore: hasNextPage(response) && current < MAX_COMMIT_PAGE, page: current };
        },
        listFiles: async (request, ref, page) => {
            const current = clampPage(page, MAX_FILE_PAGE);
            const response = await request(`${mergeRequestPath(ref)}/diffs`, { query: { page: current, per_page: GITLAB_PAGE_SIZE } });
            const files = readable(diffSchema, await readList(response)).map((file) => toFile(file));

            return { files: fitPatches(files), hasMore: hasNextPage(response) && current < MAX_FILE_PAGE, page: current };
        },
        listInbox,
        listReviews: async (request, ref) => {
            const items = await readReviews(request, ref);

            return { items, total: items.length };
        },
        listThreads,
        normalizeRepository: (input) => {
            const project = input.trim();

            return isProject(project) ? project : null;
        },
        readComparison: async (request, ref) => {
            const mergeRequest = await readMergeRequest(request, ref);

            return { baseBranch: mergeRequest.target_branch, baseSha: mergeRequest.diff_refs?.start_sha ?? "", headSha: headOf(mergeRequest) };
        },
        readLogin,
        reviewSubmittedAt: async (request, ref, reviewId) => {
            const standing = await readReviews(request, ref);
            const review = standing.find((item) => item.id === reviewId);

            if (!review) {
                throw new HostApiError("That review no longer stands", 404);
            }

            return review.submittedAt;
        },
        webOrigin: origin,
    };
};
