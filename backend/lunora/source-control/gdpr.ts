/**
 * Review drafts, AI guides, watched repositories, pull-request/thread links and issue links in the GDPR export and account deletion.
 *
 * Wired into `gdpr/workflows/export-workflow.ts` ("collect-review-drafts") and
 * `gdpr/workflows/deletion-workflow.ts` ("delete-user-review-drafts"). Deletion
 * follows the residual steps' contract (`gdpr/steps/residual-deletion-steps.ts`):
 * at most `BATCH` rows per call, `{ hasMore }` back, idempotent on retry. Draft
 * text is the user's own writing about someone else's code, so it travels with the
 * export. Of what the host sent us, the only thing stored is a watched repository's cached list of requests that ask
 * the user for a review (title, author, link): the user's own watch list and that cache travel with the export too,
 * and the repository webhook secret (encrypted) does not. Deletion wipes both; the webhook's shard route goes with
 * the owner's other routes (`deleteShardRoutesOf`), and its replay claims are tagged with the user.
 *
 * Connected Git servers travel with the export without their token (at most `MAX_HOST_CONNECTIONS` rows) and are erased. So are the
 * files marked viewed (`viewedFileMarks`), paged by pull request.
 *
 * The pull-request/thread links (`collectPullRequestThreadsForExport`, `deleteUserPullRequestThreads`) are paged in the export and
 * erased in batches. The issue links (`storeIssueLinksExport`, `deleteUserIssueLinks`) are stored for the export as one object and
 * erased the same way; watched repositories at most `MAX_WATCHED_REPOSITORIES` rows, so one export step.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { browserExportUserPrefix } from "../browser/export-pages";
import { omit } from "../lib/collections";
import { withDependency } from "../lib/dependency";
import { MAX_LENGTH } from "../lib/validators";
import { threadDismissalView } from "./findings-logic";
import { MAX_WATCHED_REPOSITORIES } from "./freshness-logic";
import { MAX_HOST_CONNECTIONS } from "./host-drivers";
import {
    vCachedRequest,
    vConnectedHostKind,
    vDraftComment,
    vFinding,
    vReading,
    vGuideProposal,
    vGuideSource,
    vGuideStatus,
    vGuideStop,
    vThreadDismissalView,
    vPollStatus,
    vReviewVerdict,
} from "./validators";

const BATCH = 100;

/** Drafts per export step: the workflow persists each step's result, so a page stays small and a long history takes more steps. */
const EXPORT_PAGE = 50;

export const collectReviewDraftsForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            cursor: v.union(v.string(), v.null()),
            drafts: v.array(
                v.object({
                    body: v.string(),
                    comments: v.array(vDraftComment),
                    commitId: v.string(),
                    createdAt: v.number(),
                    hostOrigin: v.string(),
                    number: v.number(),
                    repository: v.string(),
                    updatedAt: v.number(),
                    verdict: v.union(vReviewVerdict, v.null()),
                }),
            ),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("reviewDrafts")
            .withIndex("by_user_and_pull", (q) => q.eq("userId", userId))
            .paginate({ cursor: cursor ?? null, numItems: EXPORT_PAGE });

        return {
            cursor: page.isDone ? null : page.continueCursor,
            drafts: page.page.map((draft) => {
                return {
                    body: draft.body,
                    comments: draft.comments,
                    commitId: draft.commitId,
                    createdAt: draft.createdAt,
                    hostOrigin: draft.hostOrigin,
                    number: draft.number,
                    repository: draft.repository,
                    updatedAt: draft.updatedAt,
                    verdict: draft.verdict,
                };
            }),
        };
    });

export const deleteUserReviewDrafts = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const drafts = await ctx.db
            .query("reviewDrafts")
            .withIndex("by_user_and_pull", (q) => q.eq("userId", userId))
            .take(BATCH);

        await Promise.all(drafts.map((draft) => ctx.db.delete("reviewDrafts", draft._id)));

        return { hasMore: drafts.length >= BATCH };
    });

export const collectWatchedRepositoriesForExport = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            watched: v.array(
                v.object({
                    createdAt: v.number(),
                    hostOrigin: v.string(),
                    lastStatus: vPollStatus,
                    repository: v.string(),
                    requested: v.array(vCachedRequest),
                    webhookEnabled: v.boolean(),
                }),
            ),
        }),
    )
    .query(async ({ args: { userId }, ctx }) => {
        const rows = await ctx.db
            .query("watchedRepositories")
            .withIndex("by_user_and_repository", (q) => q.eq("userId", userId))
            .take(MAX_WATCHED_REPOSITORIES + 1);

        return {
            watched: rows.map((row) => {
                return {
                    createdAt: row.createdAt,
                    hostOrigin: row.hostOrigin,
                    lastStatus: row.lastStatus,
                    repository: row.repository,
                    requested: row.requested,
                    webhookEnabled: row.webhookSecret !== undefined,
                };
            }),
        };
    });

export const deleteUserWatchedRepositories = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const rows = await ctx.db
            .query("watchedRepositories")
            .withIndex("by_user_and_repository", (q) => q.eq("userId", userId))
            .take(BATCH);

        await Promise.all(rows.map((row) => ctx.db.delete("watchedRepositories", row._id)));

        return { hasMore: rows.length >= BATCH };
    });

/** The Git servers the user connected. The encrypted token stays out: it is a credential, not a record about the person. */
export const collectHostConnectionsForExport = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            connections: v.array(
                v.object({
                    basePath: v.string(),
                    createdAt: v.number(),
                    expiresAt: v.union(v.number(), v.null()),
                    kind: vConnectedHostKind,
                    login: v.string(),
                    origin: v.string(),
                    updatedAt: v.number(),
                }),
            ),
        }),
    )
    .query(async ({ args: { userId }, ctx }) => {
        const rows = await ctx.db
            .query("sourceControlConnections")
            .withIndex("by_user_and_host", (q) => q.eq("userId", userId))
            .take(MAX_HOST_CONNECTIONS);

        return {
            connections: rows.map((row) => {
                return {
                    basePath: row.basePath,
                    createdAt: row.createdAt,
                    expiresAt: row.expiresAt,
                    kind: row.kind,
                    login: row.login,
                    origin: row.origin,
                    updatedAt: row.updatedAt,
                };
            }),
        };
    });

export const deleteUserHostConnections = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const rows = await ctx.db
            .query("sourceControlConnections")
            .withIndex("by_user_and_host", (q) => q.eq("userId", userId))
            .take(BATCH);

        await Promise.all(rows.map((row) => ctx.db.delete("sourceControlConnections", row._id)));

        return { hasMore: rows.length >= BATCH };
    });

/** Pull requests per export step: each may hold as many marks as it has files. */
const VIEWED_MARKS_EXPORT_PAGE = 5;

export const collectViewedMarksForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            cursor: v.union(v.string(), v.null()),
            pullRequests: v.array(
                v.object({ hostOrigin: v.string(), number: v.number(), repository: v.string(), updatedAt: v.number(), viewedFiles: v.array(v.string()) }),
            ),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("viewedFileMarks")
            .withIndex("by_user_and_pull", (q) => q.eq("userId", userId))
            .paginate({ cursor: cursor ?? null, numItems: VIEWED_MARKS_EXPORT_PAGE });

        return {
            cursor: page.isDone ? null : page.continueCursor,
            pullRequests: page.page.map(({ files, hostOrigin, number, repository, updatedAt }) => {
                return { hostOrigin, number, repository, updatedAt, viewedFiles: files.map((file) => file.path) };
            }),
        };
    });

export const deleteUserViewedMarks = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const rows = await ctx.db
            .query("viewedFileMarks")
            .withIndex("by_user_and_pull", (q) => q.eq("userId", userId))
            .take(BATCH);

        await Promise.all(rows.map((row) => ctx.db.delete("viewedFileMarks", row._id)));

        return { hasMore: rows.length >= BATCH };
    });

/** Pull requests per export step: a row holds up to a hundred findings and the reading, and is bound to `MAX_FINDINGS_BYTES` as a whole. */
const FINDINGS_EXPORT_PAGE = 5;

/** The findings Neore made on the user's pull requests, what they did about them, and which files were read (with their fingerprints). */
export const collectFindingsForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            cursor: v.union(v.string(), v.null()),
            pullRequests: v.array(
                v.object({
                    findings: v.array(vFinding),
                    hostOrigin: v.string(),
                    number: v.number(),
                    reading: v.union(vReading, v.null()),
                    repository: v.string(),
                    threads: v.array(vThreadDismissalView),
                    updatedAt: v.number(),
                }),
            ),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("pullRequestFindings")
            .withIndex("by_user_and_pull", (q) => q.eq("userId", userId))
            .paginate({ cursor: cursor ?? null, numItems: FINDINGS_EXPORT_PAGE });

        return {
            cursor: page.isDone ? null : page.continueCursor,
            pullRequests: page.page.map(({ findings, hostOrigin, number, reading, repository, threads, updatedAt }) => {
                return { findings, hostOrigin, number, reading, repository, threads: threads.map((thread) => threadDismissalView(thread)), updatedAt };
            }),
        };
    });

export const deleteUserFindings = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const rows = await ctx.db
            .query("pullRequestFindings")
            .withIndex("by_user_and_pull", (q) => q.eq("userId", userId))
            .take(BATCH);

        await Promise.all(rows.map((row) => ctx.db.delete("pullRequestFindings", row._id)));

        return { hasMore: rows.length >= BATCH };
    });

/** Skips per export step: each row is small. */
const SKIPS_EXPORT_PAGE = 100;

export const collectQueueSkipsForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            cursor: v.union(v.string(), v.null()),
            skips: v.array(v.object({ hostOrigin: v.string(), number: v.number(), repository: v.string(), until: v.number() })),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("reviewQueueSkips")
            .withIndex("by_user_and_pull", (q) => q.eq("userId", userId))
            .paginate({ cursor: cursor ?? null, numItems: SKIPS_EXPORT_PAGE });

        return {
            cursor: page.isDone ? null : page.continueCursor,
            skips: page.page.map(({ hostOrigin, number, repository, until }) => {
                return { hostOrigin, number, repository, until };
            }),
        };
    });

export const deleteUserQueueSkips = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const rows = await ctx.db
            .query("reviewQueueSkips")
            .withIndex("by_user_and_pull", (q) => q.eq("userId", userId))
            .take(BATCH);

        await Promise.all(rows.map((row) => ctx.db.delete("reviewQueueSkips", row._id)));

        return { hasMore: rows.length >= BATCH };
    });

/** Guides per export step: each is persisted as a workflow step result, and a guide of a large pull request is big. */
const GUIDE_EXPORT_PAGE = 3;

/** The user's guides: their instructions, and what was written about code they reviewed. */
export const collectGuidesForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            cursor: v.union(v.string(), v.null()),
            guides: v.array(
                v.object({
                    createdAt: v.number(),
                    generatedAt: v.number(),
                    headSha: v.string(),
                    hostOrigin: v.string(),
                    instructions: v.string(),
                    number: v.number(),
                    proposals: v.array(vGuideProposal),
                    readStops: v.array(v.string()),
                    repository: v.string(),
                    source: vGuideSource,
                    status: vGuideStatus,
                    stops: v.array(vGuideStop),
                    summary: v.string(),
                }),
            ),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("pullRequestGuides")
            .withIndex("by_user_and_pull", (q) => q.eq("userId", userId))
            .paginate({ cursor: cursor ?? null, numItems: GUIDE_EXPORT_PAGE });

        return {
            cursor: page.isDone ? null : page.continueCursor,
            guides: page.page.map((guide) => {
                return {
                    createdAt: guide.createdAt,
                    generatedAt: guide.generatedAt,
                    headSha: guide.headSha,
                    hostOrigin: guide.hostOrigin,
                    instructions: guide.instructions,
                    number: guide.number,
                    proposals: guide.proposals,
                    readStops: guide.readStops ?? [],
                    repository: guide.repository,
                    source: guide.source,
                    status: guide.status,
                    stops: guide.stops,
                    summary: guide.summary,
                };
            }),
        };
    });

export const deleteUserGuides = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const guides = await ctx.db
            .query("pullRequestGuides")
            .withIndex("by_user_and_pull", (q) => q.eq("userId", userId))
            .take(BATCH);

        await Promise.all(guides.map((guide) => ctx.db.delete("pullRequestGuides", guide._id)));

        return { hasMore: guides.length >= BATCH };
    });

/** Links per export step: each row is small, so a page is generous and a long history still takes few steps. */
const PULL_REQUEST_LINKS_EXPORT_PAGE = 100;

const vWatchWakeReason = v.union(
    v.literal("approval"),
    v.literal("base"),
    v.literal("checks"),
    v.literal("conflict"),
    v.literal("merged"),
    v.literal("note"),
    v.literal("passed"),
    v.literal("rebase"),
    v.literal("review"),
    v.literal("settled"),
    v.literal("unchecked"),
);

/**
 * The user's links between threads and the pull requests they work on. `title` is a copy of the thread's title when
 * the link was made (the user's own words, and it outlives a rename or a deletion), so the links travel with the export.
 */
export const collectPullRequestThreadsForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            cursor: v.union(v.string(), v.null()),
            links: v.array(
                v.object({
                    baseBranch: v.optional(v.string()),
                    createdAt: v.number(),
                    headBranch: v.optional(v.string()),
                    kind: v.union(v.literal("attached"), v.literal("linked"), v.literal("opened")),
                    mergeAttemptedAt: v.optional(v.number()),
                    mergedAt: v.optional(v.number()),
                    mergedBefore: v.optional(v.number()),
                    mergeRecordedAt: v.optional(v.number()),
                    mergeSettledAt: v.optional(v.number()),
                    number: v.number(),
                    repository: v.string(),
                    snooze: v.optional(
                        v.object({
                            approvals: v.optional(v.string()),
                            checks: v.optional(v.string()),
                            conflicting: v.optional(v.boolean()),
                            headSha: v.optional(v.string()),
                            reviewAt: v.optional(v.number()),
                            since: v.number(),
                        }),
                    ),
                    state: v.optional(v.union(v.literal("open"), v.literal("closed"), v.literal("merged"))),
                    stateCheckedAt: v.optional(v.number()),
                    statusReadAt: v.optional(v.number()),
                    threadId: v.string(),
                    title: v.string(),
                    url: v.string(),
                    watch: v.optional(
                        v.object({
                            approvals: v.optional(v.string()),
                            baseHeadSha: v.optional(v.string()),
                            baseKey: v.optional(v.string()),
                            baselined: v.optional(v.boolean()),
                            checksHeadSha: v.optional(v.string()),
                            checksRepeats: v.optional(v.number()),
                            conflictHeadSha: v.optional(v.string()),
                            extended: v.optional(v.boolean()),
                            failedChecks: v.optional(v.array(v.string())),
                            headSha: v.optional(v.string()),
                            lastWakeAt: v.optional(v.number()),
                            merged: v.optional(v.boolean()),
                            noChecksSince: v.optional(v.number()),
                            noteAt: v.optional(v.number()),
                            passedHeadSha: v.optional(v.string()),
                            rebaseHeadSha: v.optional(v.string()),
                            reviewId: v.optional(v.string()),
                            settledHeadSha: v.optional(v.string()),
                            startedAt: v.number(),
                            stoppedAt: v.optional(v.number()),
                            uncheckedHeadSha: v.optional(v.string()),
                            wakes: v.optional(v.number()),
                        }),
                    ),
                    watchPending: v.optional(v.array(vWatchWakeReason)),
                    watchReadFailure: v.optional(
                        v.object({
                            at: v.number(),
                            attempts: v.number(),
                            status: v.union(
                                v.literal("forbidden"),
                                v.literal("host_error"),
                                v.literal("needs_reconnect"),
                                v.literal("not_connected"),
                                v.literal("not_found"),
                                v.literal("rate_limited"),
                            ),
                        }),
                    ),
                    watchWakeFailure: v.optional(
                        v.object({
                            at: v.number(),
                            attempts: v.number(),
                            kind: v.union(v.literal("retryable"), v.literal("shared"), v.literal("terminal"), v.literal("unavailable")),
                            retryAt: v.number(),
                        }),
                    ),
                }),
            ),
        }),
    )
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("pullRequestThreads")
            .withIndex("by_user_and_threadId", (q) => q.eq("userId", userId))
            .paginate({ cursor: cursor ?? null, numItems: PULL_REQUEST_LINKS_EXPORT_PAGE });

        return {
            cursor: page.isDone ? null : page.continueCursor,
            links: page.page.map((link) => {
                return {
                    ...(link.baseBranch !== undefined && { baseBranch: link.baseBranch }),
                    createdAt: link.createdAt,
                    ...(link.headBranch !== undefined && { headBranch: link.headBranch }),
                    ...(link.mergeAttemptedAt !== undefined && { mergeAttemptedAt: link.mergeAttemptedAt }),
                    ...(link.mergedAt !== undefined && { mergedAt: link.mergedAt }),
                    ...(link.mergedBefore !== undefined && { mergedBefore: link.mergedBefore }),
                    ...(link.mergeRecordedAt !== undefined && { mergeRecordedAt: link.mergeRecordedAt }),
                    ...(link.mergeSettledAt !== undefined && { mergeSettledAt: link.mergeSettledAt }),
                    kind: link.kind,
                    number: link.number,
                    repository: link.repository,
                    // What the thread's snooze has seen of the pull request. When it is read next is the poller's own.
                    ...(link.snooze !== undefined && { snooze: omit(link.snooze, ["lease", "nextReadAt", "readAt", "readFailure"]) }),
                    ...(link.statusReadAt !== undefined && { statusReadAt: link.statusReadAt }),
                    ...(link.state !== undefined && { state: link.state }),
                    ...(link.stateCheckedAt !== undefined && { stateCheckedAt: link.stateCheckedAt }),
                    ...(link.watch !== undefined && { watch: link.watch }),
                    ...(link.watchPending !== undefined && { watchPending: link.watchPending }),
                    ...(link.watchReadFailure !== undefined && { watchReadFailure: link.watchReadFailure }),
                    ...(link.watchWakeFailure !== undefined && { watchWakeFailure: link.watchWakeFailure }),
                    threadId: link.threadId,
                    title: link.title,
                    url: link.url,
                };
            }),
        };
    });

/** Erased on account deletion, batch by batch. */
export const deleteUserPullRequestThreads = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const links = await ctx.db
            .query("pullRequestThreads")
            .withIndex("by_user_and_threadId", (q) => q.eq("userId", userId))
            .take(BATCH);

        await Promise.all(links.map((link) => ctx.db.delete("pullRequestThreads", link._id)));

        const hasMore = links.length >= BATCH;

        // The scan position goes with the last batch, so no sweep resumes over links that are gone.
        if (!hasMore) {
            const scan = await ctx.db
                .query("pullRequestStateScans")
                .withIndex("by_userId", (q) => q.eq("userId", userId))
                .unique();

            if (scan) {
                await ctx.db.delete("pullRequestStateScans", scan._id);
            }
        }

        return { hasMore };
    });

const ISSUE_LINKS_EXPORT_PAGE = 100;

/** The most the stored section can be: some thirty thousand links at the longest address one may have. */
const ISSUE_LINKS_EXPORT_MAX_BYTES = 16 * 1024 * 1024;

const vExportedIssueLink = v.object({
    createdAt: v.number(),
    createdBy: v.union(v.literal("owner"), v.literal("agent")),
    threadId: v.string(),
    tracker: v.string(),
    url: v.string(),
});

/** One page of the links between the user's threads and the issues pasted into them. */
export const listIssueLinksForExport = internalQuery
    .input({ cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), links: v.array(vExportedIssueLink) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("threadIssueLinks")
            .withIndex("by_user_and_threadId", (q) => q.eq("userId", userId))
            .paginate({ cursor, numItems: ISSUE_LINKS_EXPORT_PAGE });

        return {
            cursor: page.isDone ? null : page.continueCursor,
            links: page.page.map(({ createdAt, createdBy, threadId, tracker, url }) => {
                return { createdAt, createdBy, threadId, tracker, url };
            }),
        };
    });

/** Where a run's issue links are stored for the export file: under its browser prefix, deleted with the browser pages. */
export const issueLinksExportKey = (prefix: string): string => `${prefix}thread-issue-links.json`;

type ExportedIssueLinks = {
    cursor: string | null;
    links: { createdAt: number; createdBy: "agent" | "owner"; threadId: string; tracker: string; url: string }[];
};

/** Stores every issue link of the user as one object: together they can pass what the export file's dispatch carries. */
export const storeIssueLinksExport = internalAction
    .input({ key: v.string(), runKey: v.string().max(MAX_LENGTH.key), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ stored: v.boolean() }))
    .action(async ({ args: { key, runKey, userId }, ctx }) => {
        // Only ever under the user's own export prefix: a key anywhere else would write another account's object.
        if (!key.startsWith(browserExportUserPrefix(userId))) {
            throw new LunoraError("FORBIDDEN", "The issue links belong under the user's own export prefix");
        }

        const stopIfRunStopped = async (): Promise<void> => {
            if ((await ctx.runQuery(internal.usage.gdpr.exportRunStopped, { runKey, userId })) !== true) {
                return;
            }

            await withDependency("file storage", () => ctx.storage.delete(key));

            throw new LunoraError("CONFLICT", "The export has stopped: its request ended or the account's deletion is underway");
        };

        await stopIfRunStopped();

        const links: ExportedIssueLinks["links"] = [];
        let cursor: string | null = null;

        do {
            const page: ExportedIssueLinks = await ctx.runQuery(internal.source_control.gdpr.listIssueLinksForExport, { cursor, userId });

            links.push(...page.links);
            cursor = page.cursor;
        } while (cursor !== null);

        if (links.length === 0) {
            return { stored: false };
        }

        const blob = new Blob([JSON.stringify(links)], { type: "application/json" });

        await withDependency("file storage", () =>
            ctx.storage.store(key, blob, {
                allowedContentTypes: ["application/json"],
                contentType: "application/json",
                maxSize: ISSUE_LINKS_EXPORT_MAX_BYTES,
            }),
        );
        // A run that stopped while the object was written leaves none behind.
        await stopIfRunStopped();

        return { stored: true };
    });

/** Erased on account deletion, batch by batch. */
export const deleteUserIssueLinks = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        const links = await ctx.db
            .query("threadIssueLinks")
            .withIndex("by_user_and_threadId", (q) => q.eq("userId", userId))
            .take(BATCH);

        await Promise.all(links.map((link) => ctx.db.delete("threadIssueLinks", link._id)));

        return { hasMore: links.length >= BATCH };
    });
