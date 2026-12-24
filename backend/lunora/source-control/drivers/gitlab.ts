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
import { discard, readJson } from "../response";
import type { FileStatus, InboxPage, InboxSection, PullRequestDetail, PullRequestFile, PullRequestRef, PullRequestSummary } from "../types";
import { gitlabChanges } from "./gitlab-changes";
import { gitlabChecks } from "./gitlab-checks";
import { gitlabComments } from "./gitlab-comments";
import type { GitlabServer, MergeRequest } from "./gitlab-host";
import { byId, createGitlabHost, GITLAB_PAGE_SIZE, hasNextPage, headOf, isProject, readable, readList, totalOf, userSchema } from "./gitlab-host";
import { gitlabMerge, mergeStateOf } from "./gitlab-merge";
import { gitlabReviews } from "./gitlab-review";
import { BODY_MAX_CHARS, clampPage, fitPatches, toMs } from "./shared";

/** Files a merge request's diff holds, by GitLab's default. */
const GITLAB_FILE_LIMIT = 1000;
/** Commits read for one merge request: ours, the host sets none. */
const GITLAB_COMMIT_LIMIT = 1000;

const INBOX_PAGE_SIZE = 30;
const MAX_INBOX_PAGE = 100;
const MAX_FILE_PAGE = GITLAB_FILE_LIMIT / GITLAB_PAGE_SIZE;
const MAX_COMMIT_PAGE = GITLAB_COMMIT_LIMIT / GITLAB_PAGE_SIZE;

/** The members of the interface this driver has so far. */
type GitlabDriver = Pick<
    HostDriver,
    | "apiOrigin"
    | "approveRun"
    | "compareWithBase"
    | "createPullRequest"
    | "editComment"
    | "editPullRequest"
    | "findOpenPullRequest"
    | "getBranchSha"
    | "getMergeStatus"
    | "getPullRequest"
    | "headers"
    | "isReviewerLogin"
    | "kind"
    | "listChecks"
    | "listCommits"
    | "listDiscussions"
    | "listFiles"
    | "listInbox"
    | "listReviews"
    | "listRunsAwaitingApproval"
    | "listThreads"
    | "mergePullRequest"
    | "normalizeRepository"
    | "postComment"
    | "pullRequestUrl"
    | "readCheckLog"
    | "readComparison"
    | "readLogin"
    | "replyToThread"
    | "requestReviewers"
    | "rerunCheck"
    | "revertPullRequest"
    | "reviewSubmittedAt"
    | "setAutoMerge"
    | "setThreadResolved"
    | "submitReview"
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

// By the merge request's own id: a lookup by the project's path finds nothing once the project is renamed or moved.
const STATS_QUERY = `query ($id: MergeRequestID!) {
  mergeRequest(id: $id) { commitCount diffStatsSummary { additions deletions fileCount } }
}`;
const FILE_STATS_QUERY = `query ($id: MergeRequestID!) { mergeRequest(id: $id) { diffStats { path additions deletions } } }`;

const stateOf = (state: string): PullRequestDetail["state"] => (state === "merged" || state === "closed" ? state : "open");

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

export const createGitlabDriver = (gitlab: GitlabServer): GitlabDriver => {
    const host = createGitlabHost(gitlab);
    const { listReviewers, ...reviews } = gitlabReviews(host);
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

    return {
        apiOrigin: host.origin,
        ...gitlabChanges(host, listReviewers),
        ...gitlabChecks(host),
        ...gitlabComments(host),
        ...gitlabMerge(host),
        ...reviews,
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
        webOrigin: host.webRoot,
    };
};
