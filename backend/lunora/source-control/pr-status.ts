/**
 * What stands between a linked pull request and its merge, for the chat header's pull request chip: failing checks,
 * a conflict with the base branch, reviewers whose latest verdict asks for changes, and comments on the pull request as a whole
 * that nobody has resolved yet, where the host tracks that. One action reads it with the person's own connection and hands back names and short excerpts only; the page caches the answer per pull request.
 * Host text (check names, review bodies, branch names) is data: the page quotes it, it never becomes an instruction.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import { authAction, rateLimit } from "../lib/crpc";
import { threadShardFor } from "../lib/thread-shard";
import { MAX_LENGTH } from "../lib/validators";
import { cutText } from "../lib/cut-text";
import { isHostCapabilityAvailable } from "./capabilities";
import type { HostDriver } from "./driver";
import { openHost } from "./open-host";
import type { HostRequest } from "./origin-fetch";
import { recordMergedPullRequest } from "./pr-merged";
import { readFromHost } from "./read-host";
import { requireAddress } from "./pr-threads";
import type { CheckRun, CursorPage, Discussion, PullRequestRef, PullRequestReview } from "./types";
import { vFailed, vRequestNoun } from "./validators";

/** Failing checks named in the answer; the rest are counted. */
export const STATUS_MAX_FAILING_CHECKS = 10;
/** Check pages read: a failure past the first page of 100 is still found, and the read stays bounded. */
export const STATUS_MAX_CHECK_PAGES = 3;
/** Reviewers asking for changes named in the answer; the rest are counted. */
export const STATUS_MAX_CHANGE_REQUESTS = 5;
/** Unresolved comments named in the answer; the rest are counted. */
export const STATUS_MAX_DISCUSSIONS = 5;
/** Pages of comments read for them: the host lists the oldest first, and an old one can still be open. */
export const STATUS_MAX_DISCUSSION_PAGES = 3;
/** Characters of one review's or comment's text handed over. */
export const STATUS_REVIEW_BODY_MAX_CHARS = 500;

export interface ChangeRequest {
    authorLogin: string;
    body: string;
    bodyTruncated: boolean;
}

interface UnresolvedDiscussion {
    authorLogin: string;
    /** The comment that opened it. */
    body: string;
    bodyTruncated: boolean;
    canReply: boolean;
    canResolve: boolean;
    /** The comment a reply goes to. */
    commentId: string;
    id: string;
    replies: number;
}

const excerptOf = (body: string): { body: string; bodyTruncated: boolean } => {
    const truncated = body.length > STATUS_REVIEW_BODY_MAX_CHARS;

    return { body: truncated ? cutText(body, STATUS_REVIEW_BODY_MAX_CHARS) : body, bodyTruncated: truncated };
};

/** The comments on the pull request as a whole that are still to be settled, oldest first; nothing for a host that does not track that. */
export const readUnresolvedDiscussions = async (
    driver: HostDriver,
    request: HostRequest,
    ref: PullRequestRef,
): Promise<{ complete: boolean; items: UnresolvedDiscussion[] }> => {
    const { capabilities } = driver.view;
    const { listDiscussions } = driver;
    const items: UnresolvedDiscussion[] = [];

    if (listDiscussions === undefined || !isHostCapabilityAvailable(capabilities, "review.resolveDiscussions")) {
        return { complete: true, items };
    }

    let after: string | null = null;

    for (let read = 0; read < STATUS_MAX_DISCUSSION_PAGES; read += 1) {
        const page: CursorPage<Discussion> = await listDiscussions(request, ref, after);

        for (const { canReply, canResolve, comments, id, isResolvable, isResolved } of page.items) {
            const [first, ...replies] = comments;

            if (isResolvable && !isResolved && first !== undefined) {
                items.push({
                    authorLogin: first.authorLogin,
                    ...excerptOf(first.body),
                    canReply: canReply && isHostCapabilityAvailable(capabilities, "review.replies"),
                    canResolve,
                    commentId: first.id,
                    id,
                    replies: replies.length,
                });
            }
        }

        if (!page.hasMore) {
            return { complete: true, items };
        }

        after = page.endCursor;
    }

    return { complete: false, items };
};

/**
 * Standings whose verdict holds a pull request back, as on the host, where only reviewers with write access block a merge.
 * Anyone can review a public repository; a stranger's request is not shown as a blocker, nor its text handed to an agent.
 */
const BLOCKING_REVIEWERS = new Set(["COLLABORATOR", "MEMBER", "OWNER"]);

/** How a deleted account is shown, as the host itself shows it. */
const UNNAMED_REVIEWER = "ghost";

/**
 * Who a review speaks for: the host's id when it names one, else the login. A review with neither (a deleted account)
 * speaks only for itself, so another unnamed review can never supersede its verdict.
 */
const reviewerKeyOf = (review: PullRequestReview): string => {
    if (review.authorId !== undefined) {
        return `id:${review.authorId}`;
    }

    return review.authorLogin === "" ? `review:${review.id}` : `login:${review.authorLogin}`;
};

/**
 * Each reviewer's latest verdict (an approval, a request for changes or a dismissal). `reviews` is newest first; a comment-only
 * review keeps the verdict before it. A review from someone without a standing on the repository (when the host names it) does not count.
 */
const latestVerdictsOf = (reviews: ReadonlyArray<PullRequestReview>): PullRequestReview[] => {
    const decided = new Set<string>();

    return reviews.filter((review) => {
        const reviewer = reviewerKeyOf(review);

        if (
            decided.has(reviewer) ||
            (review.authorAssociation !== undefined && !BLOCKING_REVIEWERS.has(review.authorAssociation)) ||
            (review.state !== "approved" && review.state !== "changes_requested" && review.state !== "dismissed")
        ) {
            return false;
        }

        decided.add(reviewer);

        return true;
    });
};

/** The reviewers whose latest verdict asks for changes; a later approval or a dismissal ends the request. */
export const changeRequestsOf = (reviews: ReadonlyArray<PullRequestReview>): ChangeRequest[] =>
    latestVerdictsOf(reviews)
        .filter((review) => review.state === "changes_requested")
        .map((review) => {
            return { authorLogin: review.authorLogin === "" ? UNNAMED_REVIEWER : review.authorLogin, ...excerptOf(review.body) };
        });

/**
 * How many reviewers' latest verdict approves the change, and how many ask for changes. An approval counts as one of `headSha` only when it
 * was given on it; one of another commit is in `earlierApprovals`, one whose commit the host does not name in `undatedApprovals`.
 */
export const reviewStandingOf = (
    reviews: ReadonlyArray<PullRequestReview>,
    headSha: string,
): { approvals: number; changesRequested: number; earlierApprovals: number; undatedApprovals: number } => {
    const verdicts = latestVerdictsOf(reviews);
    const approved = verdicts.filter((review) => review.state === "approved");
    const approvals = approved.filter((review) => review.commitSha === headSha).length;
    const undatedApprovals = approved.filter((review) => review.commitSha === undefined).length;

    return {
        approvals,
        changesRequested: verdicts.filter((review) => review.state === "changes_requested").length,
        earlierApprovals: approved.length - approvals - undatedApprovals,
        undatedApprovals,
    };
};

/** What the signed-in user's own reviews say about the head on screen. */
export type OwnVerdict = "approved" | "changes_requested" | "earlier_approval" | "earlier_changes_requested" | "none" | "unknown";

/**
 * The latest verdict `login` gave, whatever standing they have on the repository. It counts for `headSha` when it was given on it,
 * or when the host names no commit (it takes an approval back itself when that no longer holds). `unknown` when the host has reviews this
 * list leaves out and none of the listed ones is theirs: a verdict may be among the others.
 */
export const ownVerdictOf = (reviews: ReadonlyArray<PullRequestReview>, login: string, headSha: string, complete: boolean): OwnVerdict => {
    const latest = reviews.find(
        (review) => review.authorLogin.toLowerCase() === login.toLowerCase() && ["approved", "changes_requested", "dismissed"].includes(review.state),
    );

    if (latest === undefined) {
        return complete ? "none" : "unknown";
    }

    const isForHead = latest.commitSha === undefined || latest.commitSha === headSha;

    if (latest.state === "approved") {
        return isForHead ? "approved" : "earlier_approval";
    }

    if (latest.state === "changes_requested") {
        return isForHead ? "changes_requested" : "earlier_changes_requested";
    }

    return "none";
};

/**
 * The names of the checks that block the merge: failed or cancelled, and not optional. The same checks Develop's rollup
 * counts as failing (`checks-logic.ts#rollupOf`), so the chip and Develop agree.
 */
export const failingCheckNamesOf = (checks: ReadonlyArray<CheckRun>): string[] =>
    checks.filter((check) => (check.state === "failure" || check.state === "cancelled") && check.required !== false).map((check) => check.name);

const vOpen = v.object({
    baseBranch: v.string(),
    changeRequests: v.array(v.object({ authorLogin: v.string(), body: v.string(), bodyTruncated: v.boolean() })),
    changeRequestsMore: v.number(),
    conflicting: v.boolean(),
    failingChecks: v.array(v.string()),
    /** Failing checks past the ones named. */
    failingChecksMore: v.number(),
    headBranch: v.string(),
    headSha: v.string(),
    /** The host's name, for the words around a reply or a resolve made from the chat. */
    hostLabel: v.string(),
    /** The host had not worked out yet whether it merges cleanly: a conflict may show on a later read. */
    mergeUnknown: v.boolean(),
    number: v.number(),
    repository: v.string(),
    requestNoun: vRequestNoun,
    state: v.literal("open"),
    status: v.literal("ok"),
    title: v.string(),
    /** Checks the host has but did not list in the one page read: a failure may be among them. */
    unlistedChecks: v.number(),
    unresolvedDiscussions: v.array(
        v.object({
            authorLogin: v.string(),
            body: v.string(),
            bodyTruncated: v.boolean(),
            canReply: v.boolean(),
            canResolve: v.boolean(),
            commentId: v.string(),
            id: v.string(),
            replies: v.number(),
        }),
    ),
    /** Unresolved comments past the ones named, among those read. */
    unresolvedDiscussionsMore: v.number(),
    /** Comments were left unread: some of them may be unresolved too. */
    unresolvedDiscussionsUnread: v.boolean(),
    url: v.string(),
});

/**
 * Whether the caller is the thread's owner: only then may this read write the thread's link rows (the stamp and the merge). A
 * collaborator's read names a pull request the owner's chats may link to, and it must not move or archive the owner's rows, so it
 * writes nothing. A failed grant lookup answers "not the owner": the host answer is still returned, and nothing is written.
 */
export const ownsThread = async (ctx: Pick<ActionCtx, "runQuery">, userId: string, threadId: string | undefined): Promise<boolean> => {
    if (threadId === undefined) {
        return false;
    }

    try {
        return (await threadShardFor(ctx, userId, threadId)) === userId;
    } catch (error) {
        console.error("[source-control] could not read a thread's owner for a status read", error);

        return false;
    }
};

/** Records that the links to this pull request were read now, on the caller's own shard. Never throws: the answer is what the caller gets. */
export const stampStatusRead = async (
    ctx: Pick<ActionCtx, "runMutation">,
    userId: string,
    ref: { number: number; repository: string },
    threadId: string,
    readStartedAt: number,
): Promise<void> => {
    try {
        const address = requireAddress(ref.repository, ref.number);

        await ctx.runMutation(internal.source_control.pr_threads.recordStatusRead, {
            number: address.number,
            // Only links that existed when the host was asked were part of this read: a link made since is left for the next one.
            readStartedAt,
            repository: address.repository,
            threadId,
            userId,
        });
    } catch (error) {
        console.error("[source-control] could not record a status read", error);
    }
};

/** The problems on one open pull request; a closed or merged one is reported as such, with no further host call. */
export const getPullRequestStatus = authAction
    // `threadId`: the chat whose header asks, so its own link rows are the ones stamped as read.
    .input({ number: v.number(), repository: v.string().max(MAX_LENGTH.short), threadId: v.optional(v.string().max(MAX_LENGTH.id)) })
    .use(rateLimit("sourceControl/read"))
    .output(
        v.union(
            vOpen,
            v.object({ mergedAt: v.optional(v.number()), state: v.union(v.literal("closed"), v.literal("merged")), status: v.literal("ok") }),
            vFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);
        const token = await readToken();
        const ref = { number: args.number, repository: args.repository };
        // Taken before the host is asked: a link made after this moment was not part of what the host answered.
        const readStartedAt = Date.now();
        const outcome = await readFromHost(driver, token, async (request) => {
            const detail = await driver.getPullRequest(request, ref);

            if (detail.state !== "open") {
                return { mergedAt: detail.mergedAt, state: detail.state };
            }

            // The merge state comes with the pull request when the host answers it there; only otherwise is it asked for.
            const [checks, mergeState, reviews, discussions] = await Promise.all([
                driver.listChecks(request, ref, detail.headSha, STATUS_MAX_CHECK_PAGES),
                detail.mergeState ?? driver.getMergeStatus(request, ref).then((merge) => merge.state),
                driver.listReviews(request, ref),
                readUnresolvedDiscussions(driver, request, ref),
            ]);
            const failing = failingCheckNamesOf(checks.checks);
            const changeRequests = changeRequestsOf(reviews.items);

            return {
                baseBranch: detail.baseBranch,
                changeRequests: changeRequests.slice(0, STATUS_MAX_CHANGE_REQUESTS),
                changeRequestsMore: Math.max(0, changeRequests.length - STATUS_MAX_CHANGE_REQUESTS),
                conflicting: mergeState === "conflicting",
                failingChecks: failing.slice(0, STATUS_MAX_FAILING_CHECKS),
                failingChecksMore: Math.max(0, failing.length - STATUS_MAX_FAILING_CHECKS),
                headBranch: detail.headBranch,
                headSha: detail.headSha,
                hostLabel: driver.view.label,
                mergeUnknown: mergeState === "unknown",
                number: ref.number,
                repository: ref.repository,
                requestNoun: driver.view.requestNoun,
                state: "open" as const,
                title: detail.title,
                unlistedChecks: Math.max(0, checks.total - checks.checks.length),
                unresolvedDiscussions: discussions.items.slice(0, STATUS_MAX_DISCUSSIONS),
                unresolvedDiscussionsMore: Math.max(0, discussions.items.length - STATUS_MAX_DISCUSSIONS),
                unresolvedDiscussionsUnread: !discussions.complete,
                url: detail.url,
            };
        });

        ctx.log.event("source_control.get_pull_request_status", { status: outcome.status });

        // A host answer moves this chat's links to the back of its read rotation. So does a failure that repeats (the pull request is
        // gone, or the token cannot see it): otherwise such a link holds the front of the rotation and starves the others. A temporary
        // failure (rate limit, host error, reconnect) stays eligible for the next view.
        const repeatableFailure = outcome.status === "not_found" || outcome.status === "forbidden";

        // The links are the owner's: a stamp and a merge record for a shared chat go to the owner's shard (the host read above used
        // the caller's own token, and is unchanged).
        const owner = await ownsThread(ctx, ctx.user.userId, args.threadId);

        if ((outcome.status === "ok" || repeatableFailure) && args.threadId !== undefined && owner) {
            await stampStatusRead(ctx, ctx.user.userId, ref, args.threadId, readStartedAt);
        }

        // A merge made outside the app is seen here, when the chat's pull request is read (`pr-merged.ts`).
        // Without the host's merge time the merge cannot be ordered against the owner's opt-in, so it is not recorded at the
        // sighting time (which could archive chats for a merge that came before the opt-in).
        // Only the owner's own read records a merge: that merge marks every chat the owner linked to the pull request, so a
        // collaborator's read (which names the pull request, not the owner's chats) must not write or archive the owner's chats.
        if (outcome.status === "ok" && outcome.state === "merged" && outcome.mergedAt !== undefined && owner) {
            await recordMergedPullRequest(ctx, ctx.user.userId, ref, outcome.mergedAt);
        } else if (outcome.status === "ok" && outcome.state === "merged" && owner) {
            // Merged without a merge time: the owner's links read merged, so they no longer block archiving. No merge is recorded
            // (it has no time to order against the owner's opt-in), so nothing archives for it.
            // Stored links carry the canonical (lowercase) repository, so the lookup uses it too.
            const address = requireAddress(ref.repository, ref.number);

            // Best-effort: a failed write must not fail the answer GitHub already gave.
            try {
                await ctx.runMutation(internal.source_control.pr_threads.noteLinksMerged, {
                    number: address.number,
                    repository: address.repository,
                    userId: ctx.user.userId,
                });
            } catch (error) {
                console.error("[source-control] could not mark a merged pull request's links", error);
            }
        }

        return outcome;
    });
