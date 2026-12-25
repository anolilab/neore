/**
 * The Issues page of Develop, read side: a repository's issues with filters, one issue with its comments, and what the
 * filters and the repository picker can offer.
 *
 * Every procedure is an ACTION, as in `functions.ts`: it calls the host with the user's own connector token, stores
 * nothing, and answers a failure a person can act on as a `status`. A rate-limited answer also says when to ask again
 * (`retryAt`, when the host said), so the page waits instead of asking blind.
 */
import { LunoraError, v } from "lunorash/server";

import type { ActionCtx } from "../_generated/server";
import { authAction, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { requireCapability } from "./capability-gate";
import type { IssueReader } from "./issue-reader";
import { ISSUE_LABEL_MAX_CHARS, ISSUE_LABELS_MAX, ISSUE_NOBODY, ISSUE_TEXT_MAX_CHARS, isIssuePerson } from "./issue-types";
import { openHost } from "./open-host";
import type { HostRequest } from "./origin-fetch";
import { HostApiError } from "./origin-fetch";
import type { ReadFailure } from "./read-host";
import { readFromHost } from "./read-host";
import type { HostView } from "./types";
import { vFailedStatus, vTextRules } from "./validators";

const vLabel = v.object({ color: v.union(v.string(), v.null()), name: v.string() });

const issueFields = {
    assignees: v.array(v.string()),
    authorLogin: v.string(),
    closedAs: v.union(v.literal("completed"), v.literal("duplicate"), v.literal("not_planned"), v.null()),
    commentCount: v.number(),
    createdAt: v.number(),
    labels: v.array(vLabel),
    number: v.number(),
    openPullRequests: v.number(),
    state: v.union(v.literal("closed"), v.literal("open")),
    title: v.string(),
    updatedAt: v.number(),
    url: v.string(),
};

const vComments = v.object({
    endCursor: v.union(v.string(), v.null()),
    hasMore: v.boolean(),
    items: v.array(
        v.object({
            authorLogin: v.string(),
            body: v.string(),
            bodyTruncated: v.boolean(),
            createdAt: v.number(),
            hidden: v.boolean(),
            id: v.string(),
        }),
    ),
});

export const vIssueReadFailed = v.object({
    readAs: v.string(),
    /** When the host lets this account ask again (epoch ms), if it said. */
    retryAt: v.optional(v.number()),
    status: vFailedStatus,
});

const vRef = { number: v.number(), repository: v.string().max(MAX_LENGTH.short) };

type IssueReadOutcome<T> = (T & { readAs: string; status: "ok" }) | { readAs: string; retryAt?: number; status: ReadFailure };

/** One read of the host for the caller, with the account it was made under (`readAs`) on every answer. */
export const readIssues = async <T extends object>(
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    readAs: string,
    /** The repository the read is about, or the server where there is none: it names the host. */
    address: string | undefined,
    read: (issues: IssueReader, request: HostRequest, host: HostView) => Promise<T>,
): Promise<IssueReadOutcome<T>> => {
    const { driver, readToken } = await openHost(ctx, readAs, address);

    requireCapability(driver, "issues.read");

    const { issues } = driver;

    if (issues === undefined) {
        throw new LunoraError("BAD_REQUEST", "This host does not offer that");
    }

    let retryAt: number | undefined;
    const outcome = await readFromHost(driver, await readToken(), async (request) => {
        try {
            return await read(issues, request, driver.view);
        } catch (error) {
            retryAt = error instanceof HostApiError ? error.retryAt : undefined;

            throw error;
        }
    });

    return outcome.status === "ok" ? { ...outcome, readAs } : { readAs, status: outcome.status as ReadFailure, ...(retryAt !== undefined && { retryAt }) };
};

/** One page of a repository's issues that match the filters, the most recently updated first. */
export const listIssues = authAction
    .use(rateLimit("sourceControl/read"))
    .input({
        after: v.optional(v.string().max(MAX_LENGTH.short)),
        assignee: v.optional(v.string().max(MAX_LENGTH.short)),
        author: v.optional(v.string().max(MAX_LENGTH.short)),
        labels: v.optional(v.array(v.string().max(ISSUE_LABEL_MAX_CHARS)).max(ISSUE_LABELS_MAX)),
        repository: v.string().max(MAX_LENGTH.short),
        state: v.union(v.literal("open"), v.literal("closed"), v.literal("all")),
        text: v.optional(v.string().max(ISSUE_TEXT_MAX_CHARS)),
    })
    .output(
        v.union(
            v.object({
                endCursor: v.union(v.string(), v.null()),
                hasMore: v.boolean(),
                issuesEnabled: v.boolean(),
                items: v.array(v.object({ ...issueFields })),
                readAs: v.string(),
                repository: v.string(),
                status: v.literal("ok"),
                total: v.number(),
                truncated: v.boolean(),
            }),
            vIssueReadFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { after, labels = [], ...filter } = args;

        // These become part of the host's search text, so only a login gets in unquoted.
        if (
            (filter.author !== undefined && !isIssuePerson(filter.author)) ||
            (filter.assignee !== undefined && filter.assignee !== ISSUE_NOBODY && !isIssuePerson(filter.assignee))
        ) {
            throw new LunoraError("BAD_REQUEST", "That is not a filter issues can be listed by");
        }

        const outcome = await readIssues(ctx, ctx.user.userId, args.repository, (issues, request) =>
            issues.listIssues(request, { ...filter, labels }, after ?? null),
        );

        ctx.log.event("source_control.list_issues", { status: outcome.status });

        return outcome;
    });

/** One issue with the first page of its comments. */
export const getIssue = authAction
    .use(rateLimit("sourceControl/read"))
    .input(vRef)
    .output(
        v.union(
            v.object({
                comments: vComments,
                detail: v.object({
                    ...issueFields,
                    body: v.string(),
                    bodyTruncated: v.boolean(),
                    milestone: v.union(v.string(), v.null()),
                    pullRequests: v.array(
                        v.object({
                            number: v.number(),
                            repository: v.string(),
                            state: v.union(v.literal("closed"), v.literal("draft"), v.literal("merged"), v.literal("open")),
                            title: v.string(),
                        }),
                    ),
                    repository: v.string(),
                }),
                readAs: v.string(),
                status: v.literal("ok"),
                text: v.optional(vTextRules),
            }),
            vIssueReadFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const outcome = await readIssues(ctx, ctx.user.userId, args.repository, (issues, request) => issues.getIssue(request, args));

        ctx.log.event("source_control.get_issue", { status: outcome.status });

        if (outcome.status !== "ok") {
            return outcome;
        }

        const { driver } = await openHost(ctx, ctx.user.userId, args.repository);
        const rules = driver.textRules(args.repository);

        // An issue's uploads are not read here: they stay the text they are.
        return { ...outcome, text: { ...rules, uploads: { prefixes: [], root: null } } };
    });

/** The comments of an issue after the ones already read. */
export const getIssueComments = authAction
    .use(rateLimit("sourceControl/read"))
    .input({ ...vRef, after: v.string().max(MAX_LENGTH.short) })
    .output(v.union(v.object({ comments: vComments, readAs: v.string(), status: v.literal("ok") }), vIssueReadFailed))
    .action(async ({ args, ctx }) => {
        const { after, ...ref } = args;
        const outcome = await readIssues(ctx, ctx.user.userId, args.repository, async (issues, request) => {
            return { comments: await issues.listComments(request, ref, after) };
        });

        ctx.log.event("source_control.get_issue_comments", { status: outcome.status });

        return outcome;
    });

/** The labels and people a repository's filters offer. */
export const getIssueFilterOptions = authAction
    .use(rateLimit("sourceControl/read"))
    .input({ repository: v.string().max(MAX_LENGTH.short) })
    .output(v.union(v.object({ labels: v.array(vLabel), people: v.array(v.string()), readAs: v.string(), status: v.literal("ok") }), vIssueReadFailed))
    .action(async ({ args, ctx }) => {
        const outcome = await readIssues(ctx, ctx.user.userId, args.repository, (issues, request) => issues.listFilterOptions(request, args.repository));

        ctx.log.event("source_control.get_issue_filter_options", { status: outcome.status });

        return outcome;
    });

/** The repositories the person can pick, the most recently pushed first. */
export const listIssueRepositories = authAction
    .use(rateLimit("sourceControl/read"))
    .input({ host: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.union(v.object({ readAs: v.string(), repositories: v.array(v.string()), status: v.literal("ok") }), vIssueReadFailed))
    .action(async ({ args, ctx }) => {
        const outcome = await readIssues(ctx, ctx.user.userId, args.host, async (issues, request) => {
            return { repositories: await issues.listRepositories(request) };
        });

        ctx.log.event("source_control.list_issue_repositories", { status: outcome.status });

        return outcome;
    });
