/**
 * The Azure DevOps driver, for one organization of Azure DevOps Services. This file holds the capability report, the inbox and the
 * reads of one pull request, and puts the rest together: files and commits (`azure-files.ts`), the conversation
 * (`azure-review.ts`), sending a review (`azure-submit.ts`), merging and editing (`azure-merge.ts`), checks (`azure-checks.ts`) and work items (`azure-work-items.ts`).
 */
import z from "zod/v4";

import type { HostCapabilityReport } from "../capabilities";
import type { HostDriver } from "../driver";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { serverAddressOf } from "../repo-address";
import type { InboxPage, InboxSection, PullRequestDetail, PullRequestRef, PullRequestSummary, RepoPoll } from "../types";
import { cutText } from "../../lib/cut-text";
import { createCheckCalls } from "./azure-checks";
import type { AzureServer, Me, Pull } from "./azure-context";
import { AZURE_HEADERS, azureAuthorization, branchOf, createAzureContext, loginOf, pullSchema, refOf, sameId } from "./azure-context";
import { AZURE_COMMIT_LIMIT, AZURE_FILE_LIMIT, createFileReads } from "./azure-files";
import { createMergeCalls, DESCRIPTION_MAX_CHARS, isMerged, mergeStateNow } from "./azure-merge";
import { createPolicyReads } from "./azure-policies";
import { azureFileReader } from "./azure-repo-files";
import { createReviewCalls, isReviewerLogin, MAX_REVIEWERS_PER_CALL, reviewersOf } from "./azure-review";
import { createSubmitCalls } from "./azure-submit";
import { createWorkItemReader } from "./azure-work-items";
import { BODY_MAX_CHARS, clampPage, ID, requireDefaultBranch, toMs } from "./shared";

const INBOX_PAGE_SIZE = 30;
const MAX_INBOX_PAGE = 100;
/** Pull requests read from one project, the newest: they are listed only inside one. */
const PROJECT_PULLS = 100;
const POLL_PAGE_SIZE = 100;

const NATIVE = { degradation: "none", supported: true } as const;
const divergent = (note: string) => ({ degradation: "divergent", note, supported: true }) as const;
const synthetic = (note: string) => ({ degradation: "synthetic", note, supported: true }) as const;
const NOT_OFFERED = { reason: "not_offered", supported: false } as const;

const ACROSS_PROJECTS = "Read from the 100 projects of the organization that changed last.";

const AZURE_CAPABILITIES: HostCapabilityReport = {
    groups: {
        checks: {
            approveRuns: divergent("Lists the builds a branch policy starts only by hand, or whose last result has expired. Starting one queues that policy."),
            // `isBlocking` of the branch policy, which every reader of the pull request may see.
            requiredState: NATIVE,
            rerun: divergent(
                "A policy's build is queued again as a whole. Any other build runs its failed jobs again. A status from another system cannot be run again.",
            ),
        },
        freshness: {
            // The lists carry no validator, so every poll reads the list.
            conditionalPolling: NOT_OFFERED,
            webhooks: divergent(
                "Set up by a project administrator: Project settings, Service hooks, Web Hooks, one for each pull request event, with the address and a user name and password from here.",
            ),
        },
        inbox: {
            // Listed only inside a project, so every section goes through them.
            drafts: divergent(ACROSS_PROJECTS),
            mine: divergent(ACROSS_PROJECTS),
            needsMyReview: divergent(
                `Pull requests that name you as a reviewer and have no vote from you yet. One that names only your team is not listed. ${ACROSS_PROJECTS}`,
            ),
            readyToMerge: synthetic("Approved, with nobody waiting or rejecting, and it merges cleanly. Branch policies are not checked."),
            reasons: NOT_OFFERED,
        },
        issues: {
            read: divergent(
                "The work items of the repository's project: Azure DevOps keeps them for a project, not for a repository. Their rich text is shown as plain text.",
            ),
        },
        labels: { edit: divergent("One call for each label. A label that does not exist yet is made.") },
        merge: {
            auto: divergent(
                "Azure DevOps merges whatever is on the branch once its policies are met: commits pushed after you turned it on are merged too. With nothing left to wait for, it merges at once.",
            ),
            deleteSourceBranch: NATIVE,
            now: divergent("Merge, squash and rebase. The semi-linear merge of Azure DevOps is not offered."),
            squashMessage: NATIVE,
            stack: NOT_OFFERED,
        },
        pullRequest: {
            checks: NATIVE,
            commits: divergent("Azure DevOps cuts long commit messages."),
            conversation: NATIVE,
            create: NATIVE,
            description: NATIVE,
            diff: synthetic("Azure DevOps sends no patches: they are made here from both versions of a file. A file over 1 MB is listed without one."),
            edit: divergent("A description is at most 4000 characters."),
            files: NATIVE,
            fileText: divergent("A file over 600 KB, or not in UTF-8, is not shown."),
            guide: NATIVE,
            // Who may push to a fork is a permission of the fork there, not of the pull request.
            maintainerEdits: NOT_OFFERED,
            media: NATIVE,
            revert: NATIVE,
        },
        repository: { readFiles: NATIVE },
        review: {
            batchedSubmit: synthetic(
                "Azure DevOps has no batched review: the comments are posted one after another, then the vote. What could not be posted stays in the draft.",
            ),
            editComments: NATIVE,
            lineComments: divergent("Azure DevOps moves a thread along with its lines, and does not say when they have changed since."),
            rangeComments: NATIVE,
            read: NATIVE,
            replies: divergent("A reply is posted at once, not with the rest of the review."),
            resolveDiscussions: NATIVE,
            resolveThreads: NATIVE,
            verdictApprove: NATIVE,
            verdictComment: NATIVE,
            verdictRequestChanges: divergent("Cast as the vote to wait for the author, not as a rejection."),
            // Its own page remembers what was viewed, through nothing the published API offers.
            viewedMarks: synthetic("Kept in Neore: Azure DevOps has no viewed marks another app can set."),
        },
        reviewers: {
            remove: NATIVE,
            request: divergent("Finds members of the project's teams by the email address they sign in with, up to 100 teams and 2000 members of each."),
        },
    },
    reportedAt: 0,
    version: 1,
};

const isReviewWanted = (pull: Pull, me: Me): boolean =>
    pull.isDraft !== true && (pull.reviewers ?? []).some((reviewer) => sameId(reviewer.id, me.id) && reviewer.vote === 0 && reviewer.hasDeclined !== true);

const isApproved = (pull: Pull): boolean => {
    const reviewers = pull.reviewers ?? [];

    return (
        pull.isDraft !== true &&
        pull.mergeStatus === "succeeded" &&
        reviewers.some((reviewer) => reviewer.vote > 0) &&
        reviewers.every((reviewer) => reviewer.vote >= 0 && (reviewer.isRequired !== true || reviewer.vote > 0))
    );
};

/** What the host is asked for in each section, and which of its answers belong there. */
const SECTIONS: Record<InboxSection, { criterion: "creatorId" | "reviewerId"; holds: (pull: Pull, me: Me) => boolean }> = {
    drafts: { criterion: "creatorId", holds: (pull) => pull.isDraft === true },
    mine: { criterion: "creatorId", holds: () => true },
    needsMyReview: { criterion: "reviewerId", holds: isReviewWanted },
    readyToMerge: { criterion: "creatorId", holds: isApproved },
};

const stateOf = (pull: Pull): PullRequestDetail["state"] => {
    if (isMerged(pull)) {
        return "merged";
    }

    return pull.status === "abandoned" ? "closed" : "open";
};

export const createAzureDriver = (server: AzureServer): HostDriver => {
    const context = createAzureContext(server);
    const policies = createPolicyReads(context);
    const files = createFileReads(context);
    const { listCommits, listFiles } = files;

    const toSummary = (pull: Pull): PullRequestSummary => {
        const { name, project } = pull.repository;

        return {
            authorLogin: loginOf(pull.createdBy),
            // A list names neither the comments nor the last change.
            commentCount: 0,
            createdAt: toMs(pull.creationDate),
            draft: pull.isDraft === true,
            labels: (pull.labels ?? []).map((label) => label.name),
            number: pull.pullRequestId,
            repository: context.addressOf(project.name, name),
            title: pull.title,
            updatedAt: toMs(pull.creationDate),
            url: context.pullUrl(project.name, name, pull.pullRequestId),
        };
    };

    const listInbox = async (request: HostRequest, section: InboxSection, page: number): Promise<InboxPage> => {
        const current = clampPage(page, MAX_INBOX_PAGE);
        const { criterion, holds } = SECTIONS[section];
        const me = await context.readMe(request);
        const { complete, rows } = await context.listAcross(request, "/git/pullrequests", pullSchema, {
            $top: PROJECT_PULLS,
            [`searchCriteria.${criterion}`]: me.id,
            "searchCriteria.status": "active",
        });
        const items = rows
            .filter((pull) => holds(pull, me))
            .map((pull) => toSummary(pull))
            .toSorted((left, right) => right.createdAt - left.createdAt);
        const start = (current - 1) * INBOX_PAGE_SIZE;

        return {
            hasMore: items.length > start + INBOX_PAGE_SIZE && current < MAX_INBOX_PAGE,
            items: items.slice(start, start + INBOX_PAGE_SIZE),
            page: current,
            // One more than are listed says that there may be others, in a project or a part of one that was not read.
            total: items.length + (complete ? 0 : 1),
        };
    };

    const getPullRequest = async (request: HostRequest, ref: PullRequestRef): Promise<PullRequestDetail> => {
        const pull = await context.readPullAtHead(request, ref);
        const counted = await files.countChanges(request, ref.repository, pull);
        const body = pull.description ?? "";
        const base = pull.lastMergeTargetCommit?.commitId;
        const closedAt = toMs(pull.closedDate);
        const state = stateOf(pull);

        return {
            additions: 0,
            authorLogin: loginOf(pull.createdBy),
            baseBranch: branchOf(pull.targetRefName),
            ...(base !== undefined && { baseSha: base }),
            body: cutText(body, BODY_MAX_CHARS),
            bodyTruncated: body.length > BODY_MAX_CHARS,
            changedFiles: counted.files,
            commitCount: counted.commits,
            createdAt: toMs(pull.creationDate),
            deletions: 0,
            draft: pull.isDraft === true,
            headBranch: branchOf(pull.sourceRefName),
            headInBaseRepository: pull.forkSource == null,
            headSha: pull.head,
            labels: (pull.labels ?? []).map((label) => label.name),
            // Counting them takes both versions of every file.
            lineCountsUnknown: true,
            ...(state === "merged" && closedAt > 0 && { mergedAt: closedAt }),
            mergeState: mergeStateNow(pull),
            number: pull.pullRequestId,
            repository: ref.repository,
            reviewers: reviewersOf(pull),
            state,
            title: pull.title,
            // The newest time the host gives: the last push it tried to merge, or the end.
            updatedAt: Math.max(toMs(pull.creationDate), closedAt, toMs(pull.lastMergeCommit?.committer?.date)),
            url: context.pullRequestUrl(ref),
        };
    };

    const pollReviewRequests = async (request: HostRequest, repo: string): Promise<RepoPoll> => {
        const me = await context.readMe(request);
        const pulls = await context.list(request, `${context.repoPath(repo)}/pullrequests`, pullSchema, {
            query: { $top: POLL_PAGE_SIZE, "searchCriteria.reviewerId": me.id, "searchCriteria.status": "active" },
        });

        return {
            etag: null,
            login: me.login,
            requested: pulls
                .filter((pull) => isReviewWanted(pull, me))
                .map((pull) => {
                    return { ...toSummary(pull), repository: repo };
                }),
            status: "changed",
        };
    };

    return {
        ...createCheckCalls(context, policies),
        ...createMergeCalls(context, policies),
        ...createReviewCalls(context),
        apiOrigin: context.origin,
        authorization: azureAuthorization,
        changedFiles: files.changedFiles,
        checkoutOf: (ref) => {
            const { repository } = context.namesOf(ref.repository);

            // It keeps a ref for the merge of the two branches, and none for the head.
            return { cli: { name: "az", repository: encodeURIComponent(repository), server: serverAddressOf(server) }, headRef: null };
        },
        compareWithBase: async (request, ref, baseBranch, headSha) => await files.compare(request, ref.repository, baseBranch, headSha),
        descriptionMaxChars: DESCRIPTION_MAX_CHARS,
        files: azureFileReader(context, files.readBlob),
        getBranchSha: async (request, repo, branch) => {
            const refName = refOf(branch);

            if (refName === undefined) {
                return undefined;
            }

            const tip = await context.readRef(request, context.repoPath(repo), refName);

            if (tip === undefined) {
                throw new HostApiError("The branch was not found", 404);
            }

            return tip;
        },
        getDefaultBranch: async (request, repo) => {
            const { defaultBranch } = await context.read(request, context.repoPath(repo), z.object({ defaultBranch: z.string().nullish() }));

            return branchOf(requireDefaultBranch(defaultBranch));
        },
        getPullRequest,
        git: { cloneUrl: context.cloneUrl, followRedirects: false, user: "" },
        headers: AZURE_HEADERS,
        isReviewerLogin,
        issues: createWorkItemReader(context),
        kind: "azure",
        listCommits,
        listFiles,
        listInbox,
        normalizeRepository: context.normalizeRepository,
        pollReviewRequests,
        pullRequestUrl: context.pullRequestUrl,
        readComparison: async (request, ref) => {
            const pull = await context.readPullAtHead(request, ref);

            return { baseBranch: branchOf(pull.targetRefName), baseSha: pull.lastMergeTargetCommit?.commitId ?? "", headSha: pull.head };
        },
        readFileVersions: files.readFileVersions,
        readLogin: async (request) => {
            const { login } = await context.readMe(request);

            return login;
        },
        remotesOf: (repo) => {
            const { project, repository: name } = context.namesOf(repo);
            const [projectPath, repoPath] = [encodeURIComponent(project), encodeURIComponent(name)];
            const address = serverAddressOf(server);
            const organization = server.basePath.slice(1);
            // A project's first repository has its name, and then the address may leave the project out.
            const paths = [`${projectPath}/_git/${repoPath}`, ...(project.toLowerCase() === name.toLowerCase() ? [`_git/${repoPath}`] : [])];

            return {
                // An organization's address before it moved to `dev.azure.com` still works.
                https: paths.flatMap((path) => [`${address}/${path}`, `${organization}.visualstudio.com/${path}`]),
                ssh: [{ host: "ssh.dev.azure.com", path: `v3/${organization}/${projectPath}/${repoPath}` }],
            };
        },
        submitReview: createSubmitCalls(context).submitReview,
        textRules: (repo) => {
            const { project, repository: name } = context.namesOf(repo);
            const projectPage = `${context.webRoot}/${encodeURIComponent(project)}`;
            const page = `${projectPage}/_git/${encodeURIComponent(name)}`;

            return {
                lineBreaks: true,
                references: {
                    commit: `${page}/commit/${ID}`,
                    numbers: [
                        { prefix: "#", url: `${projectPage}/_workitems/edit/${ID}` },
                        { prefix: "!", url: `${page}/pullrequest/${ID}` },
                    ],
                    // An account has no page, and its text names one by an id nobody reads.
                    person: null,
                },
                // Its text may name the project and the repository by their ids: whose the upload is, the read decides.
                uploads: { prefixes: [`${context.webRoot}/`], root: null },
            };
        },
        view: {
            capabilities: AZURE_CAPABILITIES,
            // Signed in to with an access token, not through a connector.
            connectorSlug: "",
            label: "Azure DevOps",
            limits: { commits: AZURE_COMMIT_LIMIT, files: AZURE_FILE_LIMIT, reviewers: MAX_REVIEWERS_PER_CALL },
            requestNoun: "pull request",
        },
        /**
         * A service hook proves itself with a user name and password, sent as Basic authorization. A project administrator adds it under
         * Project settings, Service hooks, Web Hooks: the event (pull request created, updated), the address, and both of them.
         */
        webhookScheme: "basic",
        webOrigin: context.webRoot,
    };
};
