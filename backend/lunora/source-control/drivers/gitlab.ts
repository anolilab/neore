/**
 * The GitLab driver, as far as it goes: a merge request, its files, commits, jobs, threads and reviews. One driver per server, since
 * a self-managed one has its own origin and may sit under a path (`https://example.com/gitlab`). Every call goes through
 * the `HostRequest` the caller bound to that origin, so the token reaches nowhere else.
 *
 * Shapes and limits are from GitLab's REST and GraphQL documentation (read 2026-12-24): lists page by 100, a list past
 * 10,000 rows names no total, and a diff holds 1000 files unless a server's administrator changed that.
 */
import z from "zod/v4";

import type { HostDriver } from "../driver";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { pathOnServer } from "../repo-address";
import { discard, parse, readJson } from "../response";
import type {
    CheckRun,
    CheckState,
    CheckSummary,
    FileStatus,
    InboxPage,
    InboxSection,
    MergeState,
    PullRequestDetail,
    PullRequestFile,
    PullRequestRef,
    PullRequestReview,
    PullRequestSummary,
} from "../types";
import { gitlabComments } from "./gitlab-comments";
import type { GitlabServer, MergeRequest } from "./gitlab-host";
import { byId, createGitlabHost, GITLAB_PAGE_SIZE, hasNextPage, headOf, isProject, readable, readList, totalOf, userSchema } from "./gitlab-host";
import { BODY_MAX_CHARS, clampPage, fitPatches, toMs } from "./shared";

/** Files a merge request's diff holds, by GitLab's default. */
const GITLAB_FILE_LIMIT = 1000;
/** Commits read for one merge request: ours, the host sets none. */
const GITLAB_COMMIT_LIMIT = 1000;

const INBOX_PAGE_SIZE = 30;
const MAX_INBOX_PAGE = 100;
const MAX_FILE_PAGE = GITLAB_FILE_LIMIT / GITLAB_PAGE_SIZE;
const MAX_COMMIT_PAGE = GITLAB_COMMIT_LIMIT / GITLAB_PAGE_SIZE;
/** Child pipelines (and theirs) whose jobs one read lists; past them, a child shows as one check. */
const MAX_CHILD_PIPELINES = 10;
/** The host lets one merge request have 200 reviewers. */
const MAX_REVIEWER_PAGES = 2;

/** The members of the interface this driver has so far. */
type GitlabDriver = Pick<
    HostDriver,
    | "apiOrigin"
    | "compareWithBase"
    | "editComment"
    | "getBranchSha"
    | "getPullRequest"
    | "headers"
    | "kind"
    | "listChecks"
    | "listCommits"
    | "listDiscussions"
    | "listFiles"
    | "listInbox"
    | "listReviews"
    | "listThreads"
    | "normalizeRepository"
    | "postComment"
    | "pullRequestUrl"
    | "readComparison"
    | "readLogin"
    | "replyToThread"
    | "reviewSubmittedAt"
    | "setThreadResolved"
    | "webOrigin"
>;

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
    mergeRequest: z
        .object({
            commitCount: z.number().nullable(),
            diffStatsSummary: z.object({ additions: z.number(), deletions: z.number(), fileCount: z.number() }).nullable(),
        })
        .nullable(),
});

const fileStatsSchema = z.object({
    mergeRequest: z.object({ diffStats: z.array(z.object({ additions: z.number(), deletions: z.number(), path: z.string() })).nullable() }).nullable(),
});

const headPipelineSchema = z.object({ mergeRequest: z.object({ headPipeline: z.object({ id: z.string() }).nullable() }).nullable() });

// By the merge request's own id: a lookup by the project's path finds nothing once the project is renamed or moved.
const STATS_QUERY = `query ($id: MergeRequestID!) {
  mergeRequest(id: $id) { commitCount diffStatsSummary { additions deletions fileCount } }
}`;
const FILE_STATS_QUERY = `query ($id: MergeRequestID!) { mergeRequest(id: $id) { diffStats { path additions deletions } } }`;
const HEAD_PIPELINE_QUERY = `query ($id: MergeRequestID!) { mergeRequest(id: $id) { headPipeline { id } } }`;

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
    // Waits for a person to start it, and holds nothing up; one that does is told apart in `jobStateOf`.
    manual: "neutral",
    skipped: "skipped",
    success: "success",
};

const checkStateOf = (status: string): CheckState => CHECK_STATES[status] ?? "pending";

/** A manual job that may not be left out holds its pipeline until a person starts it. */
const jobStateOf = (job: { allow_failure?: boolean; status: string }): CheckState =>
    job.status === "manual" && job.allow_failure !== true ? "pending" : checkStateOf(job.status);

const jobSchema = z.object({
    allow_failure: z.boolean().optional(),
    id: z.int(),
    name: z.string(),
    status: z.string(),
    web_url: z.string().nullable().optional(),
});

const bridgeSchema = jobSchema.extend({
    downstream_pipeline: z.object({ id: z.int(), project_id: z.int().optional(), status: z.string().optional() }).nullable().optional(),
});

interface Pipeline {
    id: number;
    project: number;
}

/** What one read of the checks may still ask for, over all its pipelines: child pipelines, and job pages past each first one. */
interface ChecksBudget {
    children: number;
    pages: number;
}

interface Checks {
    checks: CheckRun[];
    total: number;
}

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

const approvalsSchema = z.object({ approved_by: z.array(z.object({ approved_at: z.string().nullable().optional(), user: userSchema })) });

const reviewersSchema = z.array(z.object({ state: z.string(), user: userSchema }));

/** The number of commits, which has to be exact: their order and the count ahead of the target branch are read from it. */
const commitTotalOf = (response: Response, seen: number): number => {
    if (hasNextPage(response) && !response.headers.has("x-total")) {
        throw new HostApiError("The merge request has too many commits to count", 422);
    }

    return totalOf(response, seen);
};

const statusOf = (file: z.infer<typeof diffSchema>): FileStatus => {
    if (file.new_file) {
        return "added";
    }

    if (file.deleted_file) {
        return "removed";
    }

    return file.renamed_file ? "renamed" : "modified";
};

/** The hunks of a file's diff; `null` when there are none (left out by the host, a binary file, a rename alone). */
const hunksOf = (file: z.infer<typeof diffSchema>): string | null => {
    if (file.collapsed === true || file.too_large === true) {
        return null;
    }

    const start = `\n${file.diff}`.indexOf("\n@@");

    return start === -1 ? null : file.diff.slice(start);
};

const toFile = (file: z.infer<typeof diffSchema>): PullRequestFile => {
    const patch = hunksOf(file);
    // Hunks alone, so every line that starts with a sign is a change. The host gives no count of its own here.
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

const SECTION_QUERY: Partial<Record<InboxSection, (login: string) => Record<string, string>>> = {
    // `wip` is deprecated since 19.0 for `draft`, which older servers ignore: they would then list every merge request here.
    drafts: () => {
        return { scope: "created_by_me", wip: "yes" };
    },
    mine: () => {
        return { scope: "created_by_me" };
    },
    // By name, not the newer `reviews_for_me` scope, which older servers refuse. One the user already approved stays listed:
    // the host has no filter that drops it here.
    needsMyReview: (login) => {
        return { reviewer_username: login, scope: "all", wip: "no" };
    },
};

/** `approved:<user>:<time>` or `requested_changes:<user>:0`: GitLab gives a review no id, and this names one standing verdict. */
const reviewIdOf = (state: "approved" | "requested_changes", user: number, at: number): string => `${state}:${String(user)}:${String(at)}`;

export const createGitlabDriver = (gitlab: GitlabServer): GitlabDriver => {
    const host = createGitlabHost(gitlab);
    const { api, mergeRequestPath, projectPath, pullRequestUrl, readLogin, readMergeRequest, server, webUrl } = host;
    const askGraphql = async <T>(request: HostRequest, query: string, mergeRequest: MergeRequest, schema: z.ZodType<T>): Promise<T> =>
        await host.askGraphql(request, query, byId(mergeRequest), schema);

    const toSummary = (item: z.infer<typeof listedSchema>): PullRequestSummary[] => {
        const url = webUrl(item.web_url);
        const [project = ""] = item.references.full.split("!", 1);

        return url === null || !isProject(project)
            ? []
            : [
                  {
                      authorLogin: item.author?.username ?? "ghost",
                      commentCount: item.user_notes_count ?? 0,
                      createdAt: toMs(item.created_at),
                      draft: item.draft === true,
                      labels: item.labels ?? [],
                      number: item.iid,
                      repository: `${server}/${project}`,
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
        const mergeRequest = await readMergeRequest(request, ref);
        // The REST answer has no line, file or commit count that is a number; GraphQL has them.
        const { mergeRequest: counted } = await askGraphql(request, STATS_QUERY, mergeRequest, statsSchema);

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
            url: webUrl(mergeRequest.web_url) ?? pullRequestUrl(ref),
        };
    };

    /** The jobs of one pipeline, a page and what the budget has left, and how many it has. */
    const listJobs = async (request: HostRequest, pipeline: Pipeline, prefix: string, budget: ChecksBudget): Promise<Checks> => {
        const checks: CheckRun[] = [];

        for (let page = 1; ; page += 1) {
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
                        state: jobStateOf(job),
                        url: webUrl(job.web_url),
                    };
                }),
            );

            if (!hasNextPage(response) || budget.pages <= 0) {
                return { checks, total: totalOf(response, (page - 1) * GITLAB_PAGE_SIZE + rows.length) };
            }

            budget.pages -= 1;
        }
    };

    /**
     * A pipeline's jobs, and those of the pipelines it starts: a child's own jobs, and its children's, stand in for the job that
     * started it. A child in another project, past the budget, or with no jobs of its own (its file was refused) is that one job.
     */
    const listPipeline = async (request: HostRequest, pipeline: Pipeline, prefix: string, budget: ChecksBudget): Promise<Checks> => {
        const { checks, total: jobs } = await listJobs(request, pipeline, prefix, budget);
        const response = await request(`${api}/projects/${String(pipeline.project)}/pipelines/${String(pipeline.id)}/bridges`, {
            query: { per_page: GITLAB_PAGE_SIZE },
        });
        const rows = await readList(response);
        let total = jobs + totalOf(response, rows.length);

        for (const bridge of readable(bridgeSchema, rows)) {
            const name = `${prefix}${bridge.name}`;
            const child = bridge.downstream_pipeline;
            let inner: Checks = { checks: [], total: 0 };

            if (child?.project_id === pipeline.project && budget.children > 0) {
                budget.children -= 1;
                inner = await listPipeline(request, { id: child.id, project: pipeline.project }, `${name} / `, budget);
            }

            if (inner.checks.length === 0) {
                checks.push({ id: null, name, required: bridge.allow_failure !== true, state: jobStateOf(bridge), url: webUrl(bridge.web_url) });
            } else {
                // The starting job is done while its child is not: the pipeline does not wait for the child, so nothing in it is required.
                const holds = bridge.allow_failure !== true && (bridge.status !== "success" || child?.status === "success");

                checks.push(...inner.checks.map((check) => (holds ? check : { ...check, required: false })));
                total += inner.total - 1;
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
        const newest = mergeRequest.head_pipeline;

        // Counted but not listed: checks the user may not see are not "no checks".
        if (newest === undefined) {
            return { checks: [], required, total: 1 };
        }

        if (newest === null) {
            return { checks: [], required, total: 0 };
        }

        const whole = (state: CheckState, url: string | null): CheckRun => {
            return { id: null, name: "Pipeline", required: true, state, url };
        };
        // Until a push has a pipeline of its own the REST answer still names the last commit's. GraphQL names the head's or none.
        const { mergeRequest: current } = await askGraphql(request, HEAD_PIPELINE_QUERY, mergeRequest, headPipelineSchema);

        if (current?.headPipeline?.id.split("/").at(-1) !== String(newest.id)) {
            return { checks: [whole("pending", null)], required, total: 1 };
        }

        // Nothing in it ran (`[skip ci]`, or only jobs a person may start), which is no result: skipped checks alone read as passed.
        if (newest.status === "skipped") {
            return { checks: [], required, total: 0 };
        }

        const { checks, total } = await listPipeline(request, { id: newest.id, project: newest.project_id }, "", {
            children: MAX_CHILD_PIPELINES,
            pages: maxPages - 1,
        });
        const state = jobStateOf(newest);
        const counted = new Set(checks.filter((check) => check.required !== false).map((check) => check.state));
        const failed = state === "failure" || state === "cancelled";
        const accounted = failed ? counted.has("failure") || counted.has("cancelled") : state !== "pending" || counted.has("pending");
        const explained = checks.length > 0 && accounted;

        // The pipeline's own result, where the listed jobs do not account for it: a refused file, or jobs an outside CI reported.
        return explained ? { checks, required, total } : { checks: [...checks, whole(state, webUrl(newest.web_url))], required, total: total + 1 };
    };

    const listReviewers = async (request: HostRequest, ref: PullRequestRef): Promise<z.infer<typeof reviewersSchema>> => {
        const reviewers: z.infer<typeof reviewersSchema> = [];

        for (let page = 1; page <= MAX_REVIEWER_PAGES; page += 1) {
            const response = await request(`${mergeRequestPath(ref)}/reviewers`, { query: { page, per_page: GITLAB_PAGE_SIZE } });

            reviewers.push(...parse(reviewersSchema, await readJson(response)));

            if (!hasNextPage(response)) {
                break;
            }
        }

        return reviewers;
    };

    /** The verdicts that stand now: GitLab keeps no history of reviews here, only who approves and who asks for changes. */
    const readReviews = async (request: HostRequest, ref: PullRequestRef): Promise<PullRequestReview[]> => {
        const [approvals, reviewers] = await Promise.all([
            request(`${mergeRequestPath(ref)}/approvals`).then(async (response) => parse(approvalsSchema, await readJson(response))),
            listReviewers(request, ref),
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
        apiOrigin: host.origin,
        ...gitlabComments(host),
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

            return { aheadBy: commitTotalOf(commits, rows.length), behindBy: mergeRequest.diverged_commits_count };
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
            const readPage = async (at: number): Promise<Response> =>
                await request(`${mergeRequestPath(ref)}/commits`, { query: { page: at, per_page: GITLAB_PAGE_SIZE } });
            // The host lists the newest first and this lists the oldest first, so its last page is our first one.
            const newest = await readPage(1);
            const pages = Math.max(1, Math.ceil(commitTotalOf(newest, 0) / GITLAB_PAGE_SIZE));

            const at = pages - current + 1;

            if (at !== 1) {
                await discard(newest);
            }

            if (at < 1) {
                return { commits: [], hasMore: false, page: current };
            }

            const response = at === 1 ? newest : await readPage(at);
            const commits = readable(commitSchema, await readList(response))
                .map((commit) => {
                    return { authorName: commit.author_name, committedAt: toMs(commit.authored_date), message: commit.message, sha: commit.id };
                })
                .toReversed();

            return { commits, hasMore: current < pages && current < MAX_COMMIT_PAGE, page: current };
        },
        listFiles: async (request, ref, page) => {
            const current = clampPage(page, MAX_FILE_PAGE);
            const response = await request(`${mergeRequestPath(ref)}/diffs`, { query: { page: current, per_page: GITLAB_PAGE_SIZE } });
            let files = readable(diffSchema, await readList(response)).map((file) => toFile(file));

            // A left-out diff has no lines to count, and a file read as unchanged would be passed over in a review.
            if (files.some((file) => file.patch === null)) {
                const stats = await askGraphql(request, FILE_STATS_QUERY, await readMergeRequest(request, ref), fileStatsSchema);
                const counts = new Map(stats.mergeRequest?.diffStats?.map(({ additions, deletions, path }) => [path, { additions, deletions }]));

                files = files.map((file) => (file.patch === null ? { ...file, ...counts.get(file.path) } : file));
            }

            return { files: fitPatches(files), hasMore: hasNextPage(response) && current < MAX_FILE_PAGE, page: current };
        },
        listInbox,
        listReviews: async (request, ref) => {
            const items = await readReviews(request, ref);

            return { items, total: items.length };
        },
        normalizeRepository: (input) => {
            const project = pathOnServer(input.trim(), server);

            return project !== null && isProject(project) ? `${server}/${project}` : null;
        },
        pullRequestUrl,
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
        webOrigin: host.webRoot,
    };
};
