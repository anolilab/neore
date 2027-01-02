/**
 * Develop mode, read side: the signed-in user's pull requests on their Git host.
 *
 * Every procedure is an ACTION: it calls the host with the user's own connector
 * token, and an external call never belongs in a query or mutation. Nothing here
 * is stored; the page caches what it reads. The review half (drafts, threads,
 * viewed marks) is in `review-*.ts`. The token is decrypted inside the action,
 * used for the call and never returned. A failure a person can act on is a
 * `status`, not a throw.
 *
 * The driver is picked in one place (`openHost`), and the page reads what
 * the host can do from the capability report.
 */
import { readFileAtHead } from "./file-at-head";
import { readCommitsPage, readFilesPage } from "./files-read";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { hasGithubGrant } from "../connectors/lib/github-token";
import { authAction, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { offered, requireCapability } from "./capability-gate";
import { rollupOf } from "./checks-logic";
import { leftOutPast } from "./coverage";
import { DEVELOP_DRIVER } from "./develop-driver";
import { driverOf } from "./host-drivers";
import { openHost } from "./open-host";
import { readFromHost } from "./read-host";
import { serverAddressOf } from "./repo-address";
import { vCheckout, vFailed, vReadFailed, vRequestNoun, vTextRules } from "./validators";

const vCapability = v.union(
    v.object({ degradation: v.literal("none"), supported: v.literal(true) }),
    v.object({
        degradation: v.union(v.literal("restart"), v.literal("synthetic"), v.literal("divergent")),
        note: v.string().max(MAX_LENGTH.long),
        supported: v.literal(true),
    }),
    v.object({ reason: v.union(v.literal("not_offered"), v.literal("not_enforced"), v.literal("unknown")), supported: v.literal(false) }),
);

const vSummary = v.object({
    authorLogin: v.string(),
    commentCount: v.number(),
    createdAt: v.number(),
    draft: v.boolean(),
    labels: v.array(v.string()),
    number: v.number(),
    repository: v.string(),
    title: v.string(),
    updatedAt: v.number(),
    url: v.string(),
});

const vDetail = v.object({
    additions: v.number(),
    authorLogin: v.string(),
    baseBranch: v.string(),
    baseSha: v.optional(v.string()),
    body: v.string(),
    bodyTruncated: v.boolean(),
    changedFiles: v.number(),
    commitCount: v.number(),
    createdAt: v.number(),
    deletions: v.number(),
    draft: v.boolean(),
    headBranch: v.string(),
    headInBaseRepository: v.boolean(),
    headSha: v.string(),
    labels: v.optional(v.array(v.string())),
    lineCountsUnknown: v.optional(v.literal(true)),
    maintainerEdits: v.optional(v.boolean()),
    mergeState: v.optional(
        v.union(
            v.literal("behind"),
            v.literal("blocked"),
            v.literal("clean"),
            v.literal("conflicting"),
            v.literal("draft"),
            v.literal("unknown"),
            v.literal("unstable"),
        ),
    ),
    number: v.number(),
    repository: v.string(),
    reviewers: v.optional(v.array(v.string())),
    state: v.union(v.literal("closed"), v.literal("merged"), v.literal("open")),
    title: v.string(),
    updatedAt: v.number(),
    url: v.string(),
});

const vCommit = v.object({ authorName: v.string(), committedAt: v.number(), message: v.string(), sha: v.string() });

const vFile = v.object({
    additions: v.number(),
    deletions: v.number(),
    patch: v.union(v.string(), v.null()),
    patchState: v.union(v.literal("full"), v.literal("host_omitted"), v.literal("over_budget"), v.literal("truncated")),
    path: v.string(),
    previousPath: v.union(v.string(), v.null()),
    status: v.union(
        v.literal("added"),
        v.literal("changed"),
        v.literal("copied"),
        v.literal("modified"),
        v.literal("removed"),
        v.literal("renamed"),
        v.literal("unchanged"),
    ),
});

const vCheck = v.object({
    id: v.union(v.string(), v.null()),
    name: v.string(),
    required: v.union(v.boolean(), v.null()),
    state: v.union(v.literal("cancelled"), v.literal("failure"), v.literal("neutral"), v.literal("pending"), v.literal("skipped"), v.literal("success")),
    url: v.union(v.string(), v.null()),
});

const vRollup = v.object({
    complete: v.boolean(),
    failing: v.number(),
    optionalFailing: v.number(),
    pending: v.number(),
    state: v.union(v.literal("failing"), v.literal("none"), v.literal("passing"), v.literal("pending")),
    waiting: v.array(v.string().max(MAX_LENGTH.short)),
});

const vRef = {
    number: v.number(),
    repository: v.string().max(MAX_LENGTH.short),
};

const vHost = v.object({
    capabilities: v.object({ groups: v.record(v.string(), v.record(v.string(), vCapability)), reportedAt: v.number(), version: v.literal(1) }),
    connectorSlug: v.string(),
    label: v.string(),
    limits: v.object({ commits: v.number(), files: v.number(), reviewers: v.number() }),
    requestNoun: vRequestNoun,
});

/**
 * The hosts Develop can read for the caller and what each can do. No call to a host. `host` and `connected` are the connector's, for a
 * client that knows only that one; `hosts` holds it too, first, then the servers the person connected with an access token.
 */
export const getDevelopHost = authAction
    .use(rateLimit("sourceControl/read"))
    .input({})
    .output(
        v.object({
            connected: v.boolean(),
            host: vHost,
            hosts: v.array(
                v.object({
                    /** The server's own address, which its repositories' names start with; `null` for the connector's host. */
                    address: v.union(v.string(), v.null()),
                    connected: v.boolean(),
                    host: vHost,
                }),
            ),
        }),
    )
    .action(async ({ ctx }) => {
        const [connected, servers] = await Promise.all([
            hasGithubGrant(ctx, ctx.user.userId),
            ctx.runQuery(internal.source_control.host_connections_internal.listServers, { userId: ctx.user.userId }),
        ]);

        ctx.log.event("source_control.get_host", { connected, servers: servers.length });

        const host = DEVELOP_DRIVER.view;

        return {
            connected,
            host,
            hosts: [
                { address: null, connected, host },
                ...servers.map((server) => {
                    return { address: serverAddressOf(server), connected: true, host: driverOf(server).view };
                }),
            ],
        };
    });

/** One section of the inbox: needs my review, mine, ready to merge, drafts. */
export const getInbox = authAction
    .use(rateLimit("sourceControl/read"))
    .input({
        /** The server to list from, by its address; left out, the connector's host. */
        host: v.optional(v.string().max(MAX_LENGTH.short)),
        page: v.optional(v.number()),
        section: v.union(v.literal("needsMyReview"), v.literal("mine"), v.literal("readyToMerge"), v.literal("drafts")),
    })
    .output(v.union(v.object({ hasMore: v.boolean(), items: v.array(vSummary), page: v.number(), status: v.literal("ok"), total: v.number() }), vFailed))
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.host);
        const token = await readToken();
        const outcome = await readFromHost(driver, token, (request) => driver.listInbox(request, args.section, args.page ?? 1));

        ctx.log.event("source_control.get_inbox", { section: args.section, status: outcome.status });

        return outcome;
    });

/** A pull request's header and description, with how much of its commits and files the host will not list. */
export const getPullRequest = authAction
    .use(rateLimit("sourceControl/read"))
    .input(vRef)
    .output(
        v.union(
            v.object({
                checkout: v.optional(vCheckout),
                detail: vDetail,
                leftOut: v.object({ commits: v.number(), files: v.number() }),
                // The account the read was made under, so a page can tell it is not another account's; an older client ignores it.
                readAs: v.optional(v.string()),
                requestNoun: v.optional(vRequestNoun),
                status: v.literal("ok"),
                // How the description and the comments read on the host.
                text: v.optional(vTextRules),
            }),
            vFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);
        const token = await readToken();
        const outcome = await readFromHost(driver, token, async (request) => {
            const detail = await driver.getPullRequest(request, args);
            const { limits } = driver.view;

            return {
                checkout: { ...driver.checkoutOf(args), remotes: driver.remotesOf(args.repository) },
                detail,
                leftOut: { commits: leftOutPast(detail.commitCount, limits.commits), files: leftOutPast(detail.changedFiles, limits.files) },
                readAs: ctx.user.userId,
                requestNoun: driver.view.requestNoun,
                text: driver.textRules(args.repository),
            };
        });

        ctx.log.event("source_control.get_pull_request", { status: outcome.status });

        // Nothing tells Neore when a pull request ends, so what it keeps for one starts to run out here.
        if (outcome.status === "ok" && outcome.detail.state !== "open") {
            const ended = { number: args.number, repository: args.repository, userId: ctx.user.userId };

            if (driver.readFileVersions !== undefined) {
                await ctx.runMutation(internal.source_control.viewed_marks_internal.endViewedMarks, ended);
            }

            await ctx.runMutation(internal.source_control.findings_internal.endFindings, ended);
        }

        return outcome;
    });

/**
 * How far the head commit `headSha` is behind (and ahead of) the base branch `baseBranch`, from the host comparing the two.
 * The answer names the branch and commit it compared, so the page uses it only for the revision it shows.
 */
export const getBranchComparison = authAction
    .use(rateLimit("sourceControl/read"))
    .input({ ...vRef, baseBranch: v.string().max(MAX_LENGTH.short), headSha: v.string().max(MAX_LENGTH.short) })
    .output(v.union(v.object({ aheadBy: v.number(), baseBranch: v.string(), behindBy: v.number(), headSha: v.string(), status: v.literal("ok") }), vFailed))
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);
        const token = await readToken();
        const outcome = await readFromHost(driver, token, async (request) => {
            const comparison = await driver.compareWithBase(request, args, args.baseBranch, args.headSha);

            return { ...comparison, baseBranch: args.baseBranch, headSha: args.headSha };
        });

        ctx.log.event("source_control.get_branch_comparison", { status: outcome.status });

        return outcome;
    });

export const getPullRequestCommits = authAction
    .use(rateLimit("sourceControl/read"))
    .input({
        ...vRef,
        // The comparison the first page of the read was read at, sent with the later pages. Not enforced here: the page names the comparison it was read at, and the client compares it.
        expected: v.optional(
            v.object({ baseBranch: v.string().max(MAX_LENGTH.short), baseSha: v.string().max(MAX_LENGTH.short), headSha: v.string().max(MAX_LENGTH.short) }),
        ),
        page: v.optional(v.number()),
    })
    .output(
        v.union(
            v.object({
                commits: v.array(vCommit),
                // The comparison the page was read at (checked before and after the read); an older client ignores it.
                comparison: v.optional(v.object({ baseBranch: v.string(), baseSha: v.string(), headSha: v.string() })),
                hasMore: v.boolean(),
                page: v.number(),
                // The account the read was made under, so a page can tell it is not another account's; an older client ignores it.
                readAs: v.optional(v.string()),
                status: v.literal("ok"),
            }),
            vReadFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);
        const token = await readToken();
        const outcome = await readFromHost(driver, token, async (request) => await readCommitsPage(driver, request, args, args.page ?? 1));

        ctx.log.event("source_control.get_commits", { status: outcome.status });

        return { ...outcome, readAs: ctx.user.userId };
    });

/** One page (100) of a pull request's files with their patches; the page asks for the next while `hasMore`. */
export const getPullRequestFiles = authAction
    .use(rateLimit("sourceControl/read"))
    .input({
        ...vRef,
        // The comparison the first page of the read was read at, sent with the later pages. Not enforced here: the page names the comparison it was read at, and the client compares it.
        expected: v.optional(
            v.object({ baseBranch: v.string().max(MAX_LENGTH.short), baseSha: v.string().max(MAX_LENGTH.short), headSha: v.string().max(MAX_LENGTH.short) }),
        ),
        page: v.optional(v.number()),
    })
    .output(
        v.union(
            v.object({
                // The comparison the page was read at (checked before and after the read); an older client ignores it.
                comparison: v.optional(v.object({ baseBranch: v.string(), baseSha: v.string(), headSha: v.string() })),
                files: v.array(vFile),
                hasMore: v.boolean(),
                page: v.number(),
                // The account the read was made under, so a page can tell it is not another account's; an older client ignores it.
                readAs: v.optional(v.string()),
                status: v.literal("ok"),
            }),
            vReadFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);
        const token = await readToken();
        const outcome = await readFromHost(driver, token, async (request) => await readFilesPage(driver, request, args, args.page ?? 1));

        ctx.log.event("source_control.get_files", { status: outcome.status });

        return { ...outcome, readAs: ctx.user.userId };
    });

/**
 * The text of one file the pull request changes, at the head whose diff is on screen, for the lines around its changes. Only a path the
 * host lists as changed is read, and only while `headSha` is the head: after a push the diff on screen is an old one, and is read again first.
 */
export const getPullRequestFileText = authAction
    .use(rateLimit("sourceControl/read"))
    .input({
        ...vRef,
        headSha: v.string().max(MAX_LENGTH.short),
        // The page of `getPullRequestFiles` the file was on, so that a host is not asked for the whole list again.
        page: v.number(),
        path: v.string().max(MAX_LENGTH.key),
    })
    .output(
        v.union(
            // The account the read was made under, so a page can tell it is not another account's.
            v.object({ readAs: v.string(), status: v.literal("ok"), text: v.string() }),
            v.object({
                readAs: v.string(),
                reason: v.union(v.literal("moved"), v.literal("not_a_file"), v.literal("not_changed"), v.literal("not_text"), v.literal("too_large")),
                status: v.literal("refused"),
            }),
            vReadFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "pullRequest.fileText");

        const changedFiles = offered(driver.changedFiles);
        const token = await readToken();
        const outcome = await readFromHost(driver, token, async (request) => {
            return { file: await readFileAtHead({ changedFiles, readComparison: driver.readComparison }, request, args, args) };
        });

        if (outcome.status !== "ok") {
            ctx.log.event("source_control.get_file_text", { status: outcome.status });

            return { ...outcome, readAs: ctx.user.userId };
        }

        const { file } = outcome;
        const answer = "reason" in file ? { reason: file.reason, status: "refused" as const } : { status: "ok" as const, text: file.text };

        ctx.log.event("source_control.get_file_text", { ...("reason" in file && { reason: file.reason }), status: answer.status });

        return { ...answer, readAs: ctx.user.userId };
    });

export const getPullRequestChecks = authAction
    .use(rateLimit("sourceControl/read"))
    .input({ ...vRef, headSha: v.string().max(MAX_LENGTH.short) })
    .output(v.union(v.object({ checks: v.array(vCheck), rollup: vRollup, status: v.literal("ok"), total: v.number() }), vFailed))
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);
        const token = await readToken();
        const outcome = await readFromHost(driver, token, async (request) => {
            const summary = await driver.listChecks(request, args, args.headSha);

            return { checks: summary.checks, rollup: rollupOf(summary.checks, summary.total, summary.required), total: summary.total };
        });

        ctx.log.event("source_control.get_checks", { status: outcome.status });

        return outcome;
    });
