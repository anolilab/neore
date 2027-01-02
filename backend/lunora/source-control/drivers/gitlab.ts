/**
 * The GitLab driver: its assembly, and the reads of one merge request, its files and its commits. One driver per server, since a
 * self-managed one has its own origin and may sit under a path (`https://example.com/gitlab`). Every call goes through the
 * `HostRequest` the caller bound to that origin, so the token reaches nowhere else.
 *
 * Shapes and limits are from GitLab's REST and GraphQL documentation (read 2026-12-24): lists page by 100, a list past
 * 10,000 rows names no total, and a diff holds 1000 files unless a server's administrator changed that. Reading files needs
 * GitLab 15.7 or later.
 */
import z from "zod/v4";

import type { HostCapabilityReport } from "../capabilities";
import type { HostDriver } from "../driver";
import type { ChangedFileReader } from "../file-at-head";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { pathOnServer } from "../repo-address";
import { discard, parse, readBytes, readJson } from "../response";
import type { FileStatus, PullRequestDetail, PullRequestFile, PullRequestRef } from "../types";
import { cutText } from "../../lib/cut-text";
import { GITLAB_MAX_REVIEWERS_PER_CALL, gitlabChanges } from "./gitlab-changes";
import { gitlabChecks } from "./gitlab-checks";
import { gitlabComments } from "./gitlab-comments";
import { gitlabFileReader } from "./gitlab-files";
import type { GitlabServer } from "./gitlab-host";
import { byId, createGitlabHost, GITLAB_PAGE_SIZE, hasNextPage, headOf, isProject, projectPathOf, readable, readList, totalOf } from "./gitlab-host";
import { gitlabInbox } from "./gitlab-inbox";
import { gitlabIssueReader } from "./gitlab-issues";
import { gitlabMerge, mergeStateOf } from "./gitlab-merge";
import { gitlabReviews } from "./gitlab-review";
import { BODY_MAX_CHARS, clampPage, fitPatches, ID, requireDefaultBranch, toMs } from "./shared";

/** Files a merge request's diff holds, by GitLab's default. */
const GITLAB_FILE_LIMIT = 1000;
/** Commits read for one merge request: ours, the host sets none. */
const GITLAB_COMMIT_LIMIT = 1000;
const MAX_FILE_PAGE = GITLAB_FILE_LIMIT / GITLAB_PAGE_SIZE;
const MAX_COMMIT_PAGE = GITLAB_COMMIT_LIMIT / GITLAB_PAGE_SIZE;

const NATIVE = { degradation: "none", supported: true } as const;
const NOT_OFFERED = { reason: "not_offered", supported: false } as const;

/** Declared for every server alike; what needs a newer one says so, and is refused with that reason on an older one. */
export const GITLAB_CAPABILITIES: HostCapabilityReport = {
    groups: {
        checks: {
            approveRuns: {
                degradation: "divergent",
                note: "Lists the merge request pipeline a fork's change has not had in this project, and manual jobs that hold the pipeline. A job that deploys to an environment is left out, and so is every manual job on a server that does not name environments.",
                supported: true,
            },
            requiredState: {
                degradation: "divergent",
                note: "GitLab requires a pipeline, not single checks: every job counts unless it may fail.",
                supported: true,
            },
            rerun: NATIVE,
        },
        freshness: {
            conditionalPolling: {
                degradation: "divergent",
                note: "An unchanged list answers without its content, but still counts against the server's rate limit.",
                supported: true,
            },
            webhooks: NATIVE,
        },
        inbox: {
            drafts: NATIVE,
            mine: NATIVE,
            needsMyReview: { degradation: "synthetic", note: "An older server also lists merge requests you have already reviewed.", supported: true },
            readyToMerge: {
                degradation: "synthetic",
                note: "What GitLab calls mergeable. One it has not checked lately is missing until it has.",
                supported: true,
            },
            reasons: NOT_OFFERED,
        },
        issues: {
            read: {
                degradation: "divergent",
                note: "In a list, the merge requests that would close an issue include closed ones.",
                supported: true,
            },
        },
        labels: { edit: NATIVE },
        merge: {
            auto: { degradation: "divergent", note: "Offered only while GitLab has something to wait for.", supported: true },
            deleteSourceBranch: NATIVE,
            now: {
                degradation: "divergent",
                note: "The project decides between a merge commit and a fast-forward; only squashing can be chosen.",
                supported: true,
            },
            squashMessage: NATIVE,
            stack: NOT_OFFERED,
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
            media: { degradation: "divergent", note: "Needs GitLab 17.4 or later.", supported: true },
            revert: {
                degradation: "divergent",
                note: "Makes a branch in the project first. Several commits merged by fast-forward cannot be reverted in one step.",
                supported: true,
            },
        },
        repository: { readFiles: NATIVE },
        review: {
            batchedSubmit: {
                degradation: "divergent",
                note: "Comments are staged as drafts and published by one call; an approval follows as a second one.",
                supported: true,
            },
            editComments: NATIVE,
            lineComments: NATIVE,
            rangeComments: NATIVE,
            read: NATIVE,
            replies: { degradation: "divergent", note: "A reply is posted at once, not with the rest of the review.", supported: true },
            resolveDiscussions: NATIVE,
            resolveThreads: NATIVE,
            verdictApprove: NATIVE,
            verdictComment: NATIVE,
            verdictRequestChanges: {
                degradation: "divergent",
                note: "Needs GitLab 19.2 or later, and a reviewer who may approve the merge request.",
                supported: true,
            },
            viewedMarks: { degradation: "synthetic", note: "Kept in Neore: GitLab has no viewed marks another app can set.", supported: true },
        },
        reviewers: {
            remove: NATIVE,
            request: { degradation: "divergent", note: "Projects on GitLab's free tier allow one reviewer.", supported: true },
        },
    },
    reportedAt: 0,
    version: 1,
};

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

const FILE_VERSIONS_QUERY = `query ($project: ID!, $paths: [String!]!, $base: String!, $head: String!) {
  project(fullPath: $project) {
    repository {
      base: blobs(ref: $base, paths: $paths, first: ${String(GITLAB_PAGE_SIZE)}) { nodes { oid path } }
      head: blobs(ref: $head, paths: $paths, first: ${String(GITLAB_PAGE_SIZE)}) { nodes { oid path } }
    }
  }
}`;

const blobsSchema = z.object({ nodes: z.array(z.object({ oid: z.string(), path: z.string() })) }).nullable();
const fileVersionsSchema = z.object({ project: z.object({ repository: z.object({ base: blobsSchema, head: blobsSchema }).nullable() }).nullable() });

const changedPathSchema = z.object({ new_path: z.string() });

/** Before the id of what a deleted file held. */
const REMOVED = "removed:";

/** An upload's address: under the project's page, by its path or by its number. */
const UPLOAD = /^(?<path>(?:\/[\w.-]+)*?(?:\/-\/project\/(?<project>\d{1,12}))?)\/uploads\/(?<secret>[\da-f]{32})\/(?<file>(?!.*%2f)[^/]{1,255})$/iu;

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

export const createGitlabDriver = (gitlab: GitlabServer): HostDriver => {
    const host = createGitlabHost(gitlab);
    const { listReviewers, ...reviews } = gitlabReviews(host);

    const getPullRequest = async (request: HostRequest, ref: PullRequestRef): Promise<PullRequestDetail> => {
        const mergeRequest = await host.readMergeRequest(request, ref);
        // The REST answer has no line, file or commit count that is a number; GraphQL has them.
        const { mergeRequest: counted } = await host.askGraphql(request, STATS_QUERY, byId(mergeRequest), statsSchema);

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
            body: cutText(body, BODY_MAX_CHARS),
            bodyTruncated: body.length > BODY_MAX_CHARS,
            changedFiles: counted.diffStatsSummary?.fileCount ?? 0,
            commitCount: counted.commitCount ?? 0,
            createdAt: toMs(mergeRequest.created_at),
            deletions: counted.diffStatsSummary?.deletions ?? 0,
            draft: mergeRequest.draft === true,
            headBranch: mergeRequest.source_branch,
            headInBaseRepository: mergeRequest.source_project_id === mergeRequest.target_project_id,
            headSha: headOf(mergeRequest),
            labels: mergeRequest.labels ?? [],
            ...(mergeRequest.state === "opened" &&
                mergeRequest.source_project_id !== null &&
                mergeRequest.source_project_id !== mergeRequest.target_project_id && { maintainerEdits: mergeRequest.allow_collaboration === true }),
            ...(mergedAt > 0 && { mergedAt }),
            mergeState: mergeStateOf(mergeRequest.detailed_merge_status),
            number: mergeRequest.iid,
            repository: ref.repository,
            reviewers: (mergeRequest.reviewers ?? []).map(({ username }) => username),
            state: stateOf(mergeRequest.state),
            title: mergeRequest.title,
            updatedAt: toMs(mergeRequest.updated_at),
            url: host.webUrl(mergeRequest.web_url) ?? host.pullRequestUrl(ref),
        };
    };

    const readFileVersions: NonNullable<HostDriver["readFileVersions"]> = async (request, ref, at, paths) => {
        const mergeRequest = await host.readMergeRequest(request, ref);
        const versions = new Map<string, string>();

        for (let from = 0; from < paths.length; from += GITLAB_PAGE_SIZE) {
            const { project } = await host.askGraphql(
                request,
                FILE_VERSIONS_QUERY,
                { base: at.baseSha, head: at.headSha, paths: paths.slice(from, from + GITLAB_PAGE_SIZE), project: projectPathOf(mergeRequest) },
                fileVersionsSchema,
            );

            const before = project?.repository?.base?.nodes ?? [];
            const after = project?.repository?.head?.nodes ?? [];

            for (const { oid, path } of before) {
                versions.set(path, `${REMOVED}${oid}`);
            }

            for (const { oid, path } of after) {
                versions.set(path, oid);
            }
        }

        return versions;
    };

    const changedFiles: ChangedFileReader = {
        find: async (request, ref, at, { page, path }) => {
            const response = await request(`${host.mergeRequestPath(ref)}/diffs`, {
                query: { page: clampPage(page, MAX_FILE_PAGE), per_page: GITLAB_PAGE_SIZE },
            });
            const listed = readable(changedPathSchema, await readList(response));

            if (listed.every((entry) => entry.new_path !== path)) {
                return undefined;
            }

            // The list names no content, so the host is asked for the path. A deleted file is named by what it held, a submodule not at all.
            const versions = await readFileVersions(request, ref, at, [path]);
            const version = versions.get(path);

            return version === undefined || version.startsWith(REMOVED) ? null : version;
        },
        readBlob: async (request, repo, id, maxBytes) => {
            try {
                const response = await request(`${host.projectPath(repo)}/repository/blobs/${encodeURIComponent(id)}/raw`);

                return (await readBytes(response, maxBytes)) ?? "too_large";
            } catch (error) {
                if (error instanceof HostApiError && error.status === 404) {
                    return undefined;
                }

                throw error;
            }
        },
    };

    return {
        apiOrigin: host.origin,
        ...gitlabChanges(host, listReviewers),
        ...gitlabChecks(host),
        ...gitlabComments(host),
        ...gitlabInbox(host),
        ...gitlabMerge(host),
        ...reviews,
        changedFiles,
        checkoutOf: (ref) => {
            return {
                cli: { name: "glab", repository: host.projectOf(ref.repository), server: host.server },
                headRef: `refs/merge-requests/${String(ref.number)}/head`,
            };
        },
        compareWithBase: async (request, ref, baseBranch, headSha) => {
            const path = host.mergeRequestPath(ref);
            const [mergeRequest, commits] = await Promise.all([
                host.readMergeRequest(request, ref, { include_diverged_commits_count: "true" }),
                request(`${path}/commits`, { query: { per_page: 1 } }),
            ]);
            const rows = await readList(commits);

            if (headOf(mergeRequest) !== headSha || mergeRequest.target_branch !== baseBranch || mergeRequest.diverged_commits_count === undefined) {
                throw new HostApiError("The merge request is not at that comparison", 409);
            }

            return { aheadBy: commitTotalOf(commits, rows.length), behindBy: mergeRequest.diverged_commits_count };
        },
        files: gitlabFileReader(host),
        getBranchSha: async (request, repo, branch) => {
            const found = z
                .object({ commit: z.object({ id: z.string() }) })
                .safeParse(await readJson(await request(`${host.projectPath(repo)}/repository/branches/${encodeURIComponent(branch)}`)));

            return found.success ? found.data.commit.id : undefined;
        },
        getDefaultBranch: async (request, repo) => {
            const project = await readJson(await request(host.projectPath(repo)));

            return requireDefaultBranch(parse(z.object({ default_branch: z.string().nullish() }), project).default_branch);
        },
        getPullRequest,
        // Any user name does for a personal access token; this one also takes an OAuth token.
        git: { cloneUrl: host.cloneUrl, followRedirects: false, user: "oauth2" },
        headers: { Accept: "application/json", "User-Agent": "neore-chat" },
        issues: gitlabIssueReader(host),
        kind: "gitlab",
        listCommits: async (request, ref, page) => {
            const current = clampPage(page, MAX_COMMIT_PAGE);
            const readPage = async (at: number): Promise<Response> =>
                await request(`${host.mergeRequestPath(ref)}/commits`, { query: { page: at, per_page: GITLAB_PAGE_SIZE } });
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
            const response = await request(`${host.mergeRequestPath(ref)}/diffs`, { query: { page: current, per_page: GITLAB_PAGE_SIZE } });
            let files = readable(diffSchema, await readList(response)).map((file) => toFile(file));

            // A left-out diff has no lines to count, and a file read as unchanged would be passed over in a review.
            if (files.some((file) => file.patch === null)) {
                const stats = await host.askGraphql(request, FILE_STATS_QUERY, byId(await host.readMergeRequest(request, ref)), fileStatsSchema);
                const counts = new Map(stats.mergeRequest?.diffStats?.map(({ additions, deletions, path }) => [path, { additions, deletions }]));

                files = files.map((file) => (file.patch === null ? { ...file, ...counts.get(file.path) } : file));
            }

            return { files: fitPatches(files), hasMore: hasNextPage(response) && current < MAX_FILE_PAGE, page: current };
        },
        normalizeRepository: (input) => {
            const project = pathOnServer(input.trim(), host.server);

            return project !== null && isProject(project) ? `${host.server}/${project}` : null;
        },
        pullRequestUrl: host.pullRequestUrl,
        readComparison: async (request, ref) => {
            const mergeRequest = await host.readMergeRequest(request, ref);

            return { baseBranch: mergeRequest.target_branch, baseSha: mergeRequest.diff_refs?.start_sha ?? "", headSha: headOf(mergeRequest) };
        },
        // GitLab keeps no viewed marks for its API: its own page has them in the browser alone.
        readFileVersions,
        readLogin: host.readLogin,
        readUpload: async (request, ref, { url }, options) => {
            const { origin, pathname } = new URL(url);
            const { file, path = "", project, secret } = (origin === host.origin && UPLOAD.exec(pathname)?.groups) || {};
            const page = `${origin}${path}`;
            let isHere = page.toLowerCase() === host.projectUrl(ref.repository).toLowerCase();

            // The address GitLab's own page has for it, by the project's number.
            if (project !== undefined && page === `${host.webRoot}/-/project/${project}`) {
                const mergeRequest = await host.readMergeRequest(request, ref);

                isHere = String(mergeRequest.target_project_id) === project;
            }

            if (secret === undefined || file === undefined || !isHere) {
                throw new HostApiError("Not an upload of this project", 404);
            }

            // Kept in the server's file storage, it is answered with a signed address there.
            return await request(`${host.projectPath(ref.repository)}/uploads/${secret}/${file}`, { ...options, redirect: "return" });
        },
        remotesOf: (repo) => {
            const project = host.projectOf(repo);

            // Over ssh the path leaves out the folder a server is mounted under.
            return { https: [`${host.server}/${project}`], ssh: [{ host: new URL(host.origin).hostname, path: project }] };
        },
        textRules: (repo) => {
            const page = host.projectUrl(repo);

            return {
                lineBreaks: false,
                references: {
                    commit: `${page}/-/commit/${ID}`,
                    numbers: [
                        { prefix: "#", url: `${page}/-/issues/${ID}` },
                        { prefix: "!", url: `${page}/-/merge_requests/${ID}` },
                    ],
                    person: `${host.webRoot}/${ID}`,
                },
                uploads: { prefixes: [`${page}/uploads/`, `${host.webRoot}/-/project/`], root: page },
            };
        },
        view: {
            capabilities: GITLAB_CAPABILITIES,
            connectorSlug: "",
            label: "GitLab",
            limits: { commits: GITLAB_COMMIT_LIMIT, files: GITLAB_FILE_LIMIT, reviewers: GITLAB_MAX_REVIEWERS_PER_CALL },
            requestNoun: "merge request",
        },
        webhookScheme: "gitlab-token",
        webOrigin: host.webRoot,
    };
};
