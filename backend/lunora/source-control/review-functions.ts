/**
 * Develop mode, review side: the host calls of a review. Every procedure is an
 * ACTION (an external call never belongs in a query or mutation) and every host
 * write is something the user just asked for: nothing here runs on its own.
 *
 * - The review conversation and the viewed marks are READ from the host. One that keeps no such marks has them kept in Neore
 *   (`viewed-marks.ts`), behind the same procedures.
 * - A reply, a resolve and a viewed mark are written at once, as the user does them.
 * - The review itself is the draft in `review-drafts.ts`, posted by `submitReview`
 *   as one host call, and the draft goes only after the host confirmed it.
 *
 * The token is decrypted inside the action, used for the call and never returned.
 * A host that refuses a write is a `status` carrying its reason, not a throw.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { authAction, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { requireCapability } from "./capability-gate";
import { SUBMIT_POST_BY_MS } from "./draft-logic";
import { openHost } from "./open-host";
import { requireComparison } from "./files-read";
import { HostApiError } from "./origin-fetch";
import { ownVerdictOf, reviewStandingOf } from "./pr-status";
import { readFromHost } from "./read-host";
import { submitDraft } from "./submit-review";
import { vDiffSide, vFailed, vThreadComment, vWriteFailed } from "./validators";
import { markAt, viewedStatesAt } from "./viewed-marks";
import { writeToHost } from "./write-host";

/** The comparison the reviewer saw. Never an empty base commit: one the reviewer did not see cannot hold a write to a revision. */
const vExpectedComparison = v.object({
    baseBranch: v.string().max(MAX_LENGTH.short),
    baseSha: v.string().min(1).max(MAX_LENGTH.short),
    headSha: v.string().max(MAX_LENGTH.short),
});

/** One review thread as the driver reads it: every key it sends is declared, since `.output()` refuses any other. */
export const vThread = v.object({
    canResolve: v.boolean(),
    canUnresolve: v.boolean(),
    commentCount: v.optional(v.number()),
    comments: v.array(vThreadComment),
    commentsComplete: v.optional(v.literal(false)),
    id: v.string(),
    isOutdated: v.boolean(),
    isResolved: v.boolean(),
    line: v.union(v.number(), v.null()),
    path: v.string(),
    side: vDiffSide,
    startLine: v.union(v.number(), v.null()),
});

const vViewedFile = v.object({
    path: v.string(),
    state: v.union(v.literal("changed"), v.literal("unviewed"), v.literal("viewed")),
});

const vOk = v.object({ status: v.literal("ok") });

const vRef = {
    number: v.number(),
    repository: v.string().max(MAX_LENGTH.short),
};

const vRefOptional = {
    number: v.optional(v.number()),
    repository: v.optional(v.string().max(MAX_LENGTH.short)),
};

const requireText = (text: string): void => {
    if (text.trim() === "") {
        throw new LunoraError("BAD_REQUEST", "A reply needs some text");
    }
};

/** The review conversation: threads of line comments with their replies, a page at a time. */
export const getReviewThreads = authAction
    .use(rateLimit("sourceControl/read"))
    .input({ ...vRef, after: v.optional(v.string().max(MAX_LENGTH.cursor)) })
    .output(v.union(v.object({ endCursor: v.union(v.string(), v.null()), hasMore: v.boolean(), status: v.literal("ok"), threads: v.array(vThread) }), vFailed))
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);
        const token = await readToken();
        const outcome = await readFromHost(driver, token, async (request) => {
            const page = await driver.listThreads(request, args, args.after ?? null);

            return { endCursor: page.endCursor, hasMore: page.hasMore, threads: page.items };
        });

        ctx.log.event("source_control.get_threads", { status: outcome.status });

        return outcome;
    });

/** Where the reviews stand at the head on screen: how many reviewers approve it and how many ask for changes, from the newest submitted reviews. */
export const getReviewStanding = authAction
    .use(rateLimit("sourceControl/read"))
    .input({ ...vRef, headSha: v.string().max(MAX_LENGTH.short) })
    .output(
        v.union(
            v.object({
                approvals: v.number(),
                changesRequested: v.number(),
                /** `false` when the host has reviews this read did not list: an earlier verdict may be among them. */
                complete: v.boolean(),
                /** Approvals of an earlier commit. */
                earlierApprovals: v.number(),
                status: v.literal("ok"),
                /** Approvals the host names no commit for: of this one or of an earlier one. */
                undatedApprovals: v.number(),
                /** Who the user is on the host and what their own latest verdict says; `null` when the host did not say who they are. */
                viewer: v.union(
                    v.object({
                        login: v.string(),
                        verdict: v.union(
                            v.literal("approved"),
                            v.literal("changes_requested"),
                            v.literal("earlier_approval"),
                            v.literal("earlier_changes_requested"),
                            v.literal("none"),
                            v.literal("unknown"),
                        ),
                    }),
                    v.null(),
                ),
            }),
            vFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "review.read");

        const token = await readToken();
        const outcome = await readFromHost(driver, token, async (request) => {
            const [reviews, login] = await Promise.all([
                driver.listReviews(request, args, { commits: true }),
                // Only the approve button needs it: without it the counts still stand.
                driver.readLogin(request).catch(() => ""),
            ]);
            const complete = reviews.total <= reviews.items.length;

            return {
                ...reviewStandingOf(reviews.items, args.headSha),
                complete,
                viewer: login === "" ? null : { login, verdict: ownVerdictOf(reviews.items, login, args.headSha, complete) },
            };
        });

        ctx.log.event("source_control.get_review_standing", { status: outcome.status });

        return outcome;
    });

/** Which files the user has marked viewed, on the host or in Neore, a page at a time. */
export const getViewedFiles = authAction
    .use(rateLimit("sourceControl/read"))
    .input({ ...vRef, after: v.optional(v.string().max(MAX_LENGTH.cursor)) })
    .output(
        v.union(v.object({ endCursor: v.union(v.string(), v.null()), files: v.array(vViewedFile), hasMore: v.boolean(), status: v.literal("ok") }), vFailed),
    )
    .action(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const { driver, readToken } = await openHost(ctx, userId, args.repository);

        requireCapability(driver, "review.viewedMarks");

        const { listViewed } = driver;
        const marks =
            listViewed === undefined
                ? await ctx.runQuery(internal.source_control.viewed_marks_internal.readViewedMarks, {
                      number: args.number,
                      repository: args.repository,
                      userId,
                  })
                : [];

        // Nothing marked is nothing to ask the host about.
        if (listViewed === undefined && marks.length === 0) {
            return { endCursor: null, files: [], hasMore: false, status: "ok" as const };
        }

        const token = await readToken();
        const outcome = await readFromHost(driver, token, async (request) => {
            if (listViewed === undefined) {
                return { endCursor: null, files: await viewedStatesAt(driver, request, args, marks), hasMore: false };
            }

            const page = await listViewed(request, args, args.after ?? null);

            return { endCursor: page.endCursor, files: page.items, hasMore: page.hasMore };
        });

        ctx.log.event("source_control.get_viewed", { status: outcome.status });

        return outcome;
    });

/** Marks a file viewed (or not): on the host, so it follows the user to the host's own page, or in Neore where the host keeps none. */
export const setFileViewed = authAction
    .use(rateLimit("sourceControl/write"))
    .input({
        ...vRef,
        // The comparison the reviewer saw the file at: when the pull request is no longer at it, the mark is refused, not applied to changes unseen.
        // Required: a mark queued by an earlier client without it is refused here, before any host call, instead of sent unchecked.
        expected: vExpectedComparison,
        path: v.string().max(MAX_LENGTH.key),
        viewed: v.boolean(),
    })
    .output(v.union(vOk, vWriteFailed))
    .action(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const { driver, readToken } = await openHost(ctx, userId, args.repository);

        requireCapability(driver, "review.viewedMarks");

        const { setViewed } = driver;
        const address = { number: args.number, repository: args.repository, userId };

        // Taking back a mark of ours concerns nobody's changes, so the host is not asked.
        if (setViewed === undefined && !args.viewed) {
            await ctx.runMutation(internal.source_control.viewed_marks_internal.removeViewedMark, { ...address, path: args.path });
            ctx.log.event("source_control.set_viewed", { status: "ok", viewed: false });

            return { status: "ok" as const };
        }

        const token = await readToken();
        // Whether the driver got as far as the mutation: only a failure from then on may have been taken by the host.
        let mutationSent = false;
        const written = await writeToHost(driver, token, async (request) => {
            const { expected } = args;

            mutationSent = false;

            if (setViewed === undefined) {
                await requireComparison(driver, request, args, expected);

                const mark = await markAt(driver, request, args, expected, args.path);
                const { saved } = await ctx.runMutation(internal.source_control.viewed_marks_internal.saveViewedMark, { ...address, mark });

                if (!saved) {
                    throw new HostApiError("Too many viewed marks", 422, false, {
                        detail: "This has more viewed files than Neore keeps. Take some marks back first.",
                    });
                }

                return {};
            }

            // GitHub's mark takes no revision, so it cannot be held to one there. The pull request's node id is looked up first and the
            // comparison is checked right before the mutation, so only that one request is left for a push or retarget to land in.
            await setViewed(request, args, args.path, args.viewed, async () => {
                await requireComparison(driver, request, args, expected);

                mutationSent = true;
            });

            return {};
        });
        // A server error from the lookup or the comparison read comes before anything was written: the mark was not sent, so it is a plain
        // host error to try again, not an unconfirmed write the reviewer should go and check.
        const outcome = !mutationSent && written.status === "unconfirmed" ? ({ status: "host_error" } as const) : written;

        ctx.log.event("source_control.set_viewed", { status: outcome.status, viewed: args.viewed });

        return outcome;
    });

/** Replies to a review thread. Posted at once: the host's review call has no place for a reply. */
export const replyToReviewThread = authAction
    .use(rateLimit("sourceControl/write"))
    .input({ ...vRef, body: v.string().max(MAX_LENGTH.long), commentId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.object({ commentId: v.string(), status: v.literal("ok") }), vWriteFailed))
    .action(async ({ args, ctx }) => {
        requireText(args.body);

        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);
        const token = await readToken();
        const outcome = await writeToHost(driver, token, async (request) => {
            const reply = await driver.replyToThread(request, args, args.commentId, args.body);

            return { commentId: reply.id };
        });

        ctx.log.event("source_control.reply", { status: outcome.status });

        return outcome;
    });

export const setReviewThreadResolved = authAction
    .use(rateLimit("sourceControl/write"))
    // The pull request the thread is on: it names the host. Optional, since an earlier client did not send it; its host is the connector's.
    .input({ ...vRefOptional, resolved: v.boolean(), threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(vOk, vWriteFailed))
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);
        const token = await readToken();
        const outcome = await writeToHost(driver, token, async (request) => {
            await driver.setThreadResolved(request, { number: args.number ?? 0, repository: args.repository ?? "" }, args.threadId, args.resolved);

            return {};
        });

        ctx.log.event("source_control.resolve_thread", { resolved: args.resolved, status: outcome.status });

        return outcome;
    });

/**
 * Posts an approval of the version the reviewer saw, with no text and no comment, in one host call. It neither reads its verdict from the
 * review draft nor writes to it, so it can take nothing along that was not meant to go: with a review under way it is refused
 * (`review_started`), and a comment saved while it is on its way stays in the draft.
 */
export const approvePullRequest = authAction
    .use(rateLimit("sourceControl/write"))
    // `confirmedBy` as in `submitReview`: a post that waited and resumes under another sign-in is refused.
    .input({ ...vRef, confirmedBy: v.string().max(MAX_LENGTH.id), expected: vExpectedComparison })
    .output(
        v.union(
            v.object({ reviewUrl: v.union(v.string(), v.null()), status: v.literal("ok") }),
            v.object({ status: v.literal("review_started") }),
            vWriteFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        if (args.confirmedBy !== userId) {
            ctx.log.event("source_control.approve", { status: "account_changed" });

            return { reason: "You were signed in to another account when you confirmed this approval. Nothing was posted.", status: "rejected" as const };
        }

        const { driver, readToken } = await openHost(ctx, userId, args.repository);

        requireCapability(driver, "review.verdictApprove");

        if (await ctx.runQuery(internal.source_control.review_internal.hasReviewUnderWay, { number: args.number, repository: args.repository, userId })) {
            ctx.log.event("source_control.approve", { status: "review_started" });

            return { status: "review_started" as const };
        }

        const token = await readToken();
        const startedAt = Date.now();
        let postSent = false;
        const written = await writeToHost(driver, token, async (request) => {
            // A retry after a token renewal starts afresh.
            postSent = false;
            // As in `submitReview`: the host's call names only the commit, so a retarget is caught here, right before it.
            await requireComparison(driver, request, args, args.expected);
            postSent = true;

            return {
                review: await driver.submitReview(request, args, {
                    body: "",
                    comments: [],
                    commitId: args.expected.headSha,
                    startBy: startedAt + SUBMIT_POST_BY_MS,
                    verdict: "approve",
                }),
            };
        });

        ctx.log.event("source_control.approve", { status: written.status });

        if (written.status === "ok") {
            // The host has the approval: a draft that stays behind is only an "approve" still chosen in the panel, and fails nothing.
            await ctx
                .runMutation(internal.source_control.review_internal.dropBareApproval, { number: args.number, repository: args.repository, userId })
                .catch((error: unknown) => {
                    ctx.log.event("source_control.approve_draft_kept", { message: error instanceof Error ? error.message : "unknown" });
                });

            return { reviewUrl: written.review.url, status: "ok" as const };
        }

        // A server error from the comparison read comes before anything was sent: a plain host error, not an approval to go and check.
        return !postSent && written.status === "unconfirmed" ? { status: "host_error" as const } : written;
    });

/**
 * Posts the draft as ONE review. The draft is claimed first (so a second device cannot post
 * it twice) and cleared only once the host confirmed the review: a refusal, a host that
 * cannot be reached and an answer that never came all keep it.
 */
export const submitReview = authAction
    .use(rateLimit("sourceControl/write"))
    // The comparison the reviewer confirmed: required, so a post queued by an earlier client without it is refused before any claim.
    // `confirmedBy` is the account that confirmed it: a post that waited (paused offline) and resumes under another sign-in is refused, since
    // the draft is picked by whoever authenticates the call.
    .input({ ...vRef, confirmedBy: v.string().max(MAX_LENGTH.id), expected: vExpectedComparison })
    .output(
        v.union(
            v.object({ reviewUrl: v.union(v.string(), v.null()), status: v.literal("ok") }),
            v.object({ status: v.union(v.literal("in_progress"), v.literal("needs_text"), v.literal("needs_verdict"), v.literal("no_draft")) }),
            vWriteFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        // Before any claim or host call: another account's draft is never claimed for this confirmation.
        if (args.confirmedBy !== userId) {
            ctx.log.event("source_control.submit_review", { status: "account_changed" });

            return { reason: "You were signed in to another account when you confirmed this review. Nothing was posted.", status: "rejected" as const };
        }

        const address = { number: args.number, repository: args.repository, userId };
        const { driver, readToken } = await openHost(ctx, userId, args.repository);
        const token = await readToken();
        // Whether the post got as far as the host's review call: only a failure from then on may have been taken by the host.
        let postSent = false;
        // Taken before the claim, so it is never later than the lease the claim writes.
        const claimStartedAt = Date.now();
        const assertWithinLease = (): void => {
            if (Date.now() - claimStartedAt > SUBMIT_POST_BY_MS) {
                throw new HostApiError("The submission took too long to start", 504);
            }
        };
        const outcome = await submitDraft({
            claim: async () => await ctx.runMutation(internal.source_control.review_internal.claimDraftForSubmit, address),
            finish: async (revision, sent, lease) => {
                // The host has the review; a draft left behind is for the lease to hold, but ops should see it.
                await ctx
                    .runMutation(internal.source_control.review_internal.finishDraftSubmit, { ...address, lease, revision, sent })
                    .catch((error: unknown) => {
                        ctx.log.event("source_control.submit_review_finish_failed", { message: error instanceof Error ? error.message : "unknown" });

                        throw error;
                    });
            },
            post: async (submission) => {
                const written = await writeToHost(driver, token, async (request) => {
                    // Each attempt starts afresh: a retry after a token renewal must not inherit the first attempt's "sent".
                    postSent = false;

                    // The claim's lease is SUBMIT_LEASE_MS: past the cutoff another tab may claim and post the same draft, so no post starts then.
                    // Refused as a gateway timeout, which nothing was sent for (a host error below), and the claim is released.
                    assertWithinLease();

                    // The host's review call names only the commit its comments sit on, so a retarget with the same head is caught here, right
                    // before the call, and the draft is kept. Still a read followed by a write: a retarget in between is not caught host-side.
                    await requireComparison(driver, request, args, args.expected);

                    // The comparison read may itself have been slow.
                    assertWithinLease();

                    postSent = true;

                    // A review with no inline comments has no line to pin it to an earlier commit: it is posted on the head just verified, not
                    // on the one the draft happened to be stored at. One with comments stays on the commit its coordinates were written against.
                    const onHead = submission.comments.length === 0 ? { ...submission, commitId: args.expected.headSha } : submission;

                    // The last time a host that takes the review in parts may start one: past it the draft may be another submit's.
                    return { review: await driver.submitReview(request, args, { ...onHead, startBy: claimStartedAt + SUBMIT_POST_BY_MS }) };
                });

                // A server error from the comparison read comes before anything was sent: a plain host error, not a review to go and check.
                return !postSent && written.status === "unconfirmed" ? ({ status: "host_error" } as const) : written;
            },
            release: async (lease, posted) => {
                await ctx.runMutation(internal.source_control.review_internal.releaseDraftSubmit, {
                    ...address,
                    lease,
                    ...(posted !== undefined && { posted }),
                });
            },
        });

        ctx.log.event("source_control.submit_review", { status: outcome.status });

        return outcome;
    });
