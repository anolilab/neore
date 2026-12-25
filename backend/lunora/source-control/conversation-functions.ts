/**
 * Develop mode, the conversation of a pull request as a whole (the comments on no line of the diff), changing one's own
 * comments, there or in a review thread, and letting the runs a host holds back start.
 *
 * Every procedure is an ACTION, as in `review-functions.ts`, and every write is something the person just asked for. A capability
 * the host's driver does not declare is refused before any token is read. Comment text is the host's, untrusted.
 */
import { LunoraError, v } from "lunorash/server";

import { authAction, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { requireCapability } from "./capability-gate";
import { MEDIA_TICKET_TTL_MS, signMediaTicket } from "./media-ticket";
import { openHost } from "./open-host";
import { HostApiError } from "./origin-fetch";
import { readFromHost } from "./read-host";
import { COMMENT_CHANGED_REASON, PULL_REQUEST_BODY_MAX_CHARS } from "./types";
import { vFailed, vThreadComment, vWriteFailed } from "./validators";
import { writeToHost } from "./write-host";

const vRef = {
    number: v.number(),
    repository: v.string().max(MAX_LENGTH.short),
};

const vDiscussion = v.object({
    canReply: v.boolean(),
    canResolve: v.boolean(),
    canUnresolve: v.boolean(),
    comments: v.array(vThreadComment),
    id: v.string(),
    isResolvable: v.boolean(),
    isResolved: v.boolean(),
});

/** An optional member of the driver, once its capability said it is there. */
const offered = <T>(member: T | undefined): T => {
    if (member === undefined) {
        throw new LunoraError("BAD_REQUEST", "This host does not offer that");
    }

    return member;
};

const requireText = (text: string): void => {
    if (text.trim() === "") {
        throw new LunoraError("BAD_REQUEST", "A comment needs some text");
    }
};

/** The comments on the pull request as a whole, oldest first, a page at a time. */
export const getDiscussions = authAction
    .use(rateLimit("sourceControl/read"))
    .input({ ...vRef, after: v.optional(v.string().max(MAX_LENGTH.cursor)) })
    .output(
        v.union(
            v.object({
                discussions: v.array(vDiscussion),
                endCursor: v.union(v.string(), v.null()),
                hasMore: v.boolean(),
                status: v.literal("ok"),
                systemNotes: v.optional(v.number()),
            }),
            vFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "pullRequest.conversation");

        const listDiscussions = offered(driver.listDiscussions);

        const outcome = await readFromHost(driver, await readToken(), async (request) => {
            const page = await listDiscussions(request, args, args.after ?? null);

            return {
                discussions: page.items,
                endCursor: page.endCursor,
                hasMore: page.hasMore,
                ...(page.systemNotes !== undefined && { systemNotes: page.systemNotes }),
            };
        });

        ctx.log.event("source_control.get_discussions", { status: outcome.status });

        return outcome;
    });

/**
 * A ticket that loads the images and videos uploaded with this pull request (`media.ts`): an `<img>` sends no sign-in of its own. It
 * holds for an hour and for this pull request alone; the host still decides, on every load, what the caller's own token may read.
 */
export const getMediaTicket = authAction
    .use(rateLimit("sourceControl/read"))
    .input(vRef)
    .output(v.union(v.object({ expiresAt: v.number(), ticket: v.string() }), v.null()))
    .action(async ({ args, ctx }) => {
        const { driver } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "pullRequest.media");

        const expiresAt = Date.now() + MEDIA_TICKET_TTL_MS;
        const ticket = await signMediaTicket({ expiresAt, number: args.number, repository: args.repository, userId: ctx.user.userId });

        return ticket === undefined ? null : { expiresAt, ticket };
    });

/** Adds a comment to the pull request as a whole. */
export const postPullRequestComment = authAction
    .use(rateLimit("sourceControl/write"))
    .input({ ...vRef, body: v.string().max(PULL_REQUEST_BODY_MAX_CHARS) })
    .output(v.union(v.object({ commentId: v.string(), status: v.literal("ok") }), vWriteFailed))
    .action(async ({ args, ctx }) => {
        requireText(args.body);

        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "pullRequest.conversation");

        const postComment = offered(driver.postComment);

        const outcome = await writeToHost(driver, await readToken(), async (request) => {
            const { id } = await postComment(request, args, args.body);

            return { commentId: id };
        });

        ctx.log.event("source_control.post_comment", { status: outcome.status });

        return outcome;
    });

/**
 * Rewrites one of the caller's own comments. `original` is the text they started from: a comment that has changed on the host since
 * answers `changed` and nothing is written. The driver also checks whose comment it is, since a maintainer's token could rewrite anyone's.
 */
export const editPullRequestComment = authAction
    .use(rateLimit("sourceControl/write"))
    .input({
        ...vRef,
        body: v.string().max(PULL_REQUEST_BODY_MAX_CHARS),
        commentId: v.string().max(MAX_LENGTH.id),
        original: v.string().max(MAX_LENGTH.text),
    })
    .output(v.union(v.object({ status: v.union(v.literal("ok"), v.literal("changed")) }), vWriteFailed))
    .action(async ({ args, ctx }) => {
        requireText(args.body);

        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "review.editComments");

        const editComment = offered(driver.editComment);

        const outcome = await writeToHost(driver, await readToken(), async (request) => {
            await editComment(request, args, args.commentId, { body: args.body, bodyAtRead: args.original });

            return {};
        });
        const changed = outcome.status === "rejected" && outcome.reason === COMMENT_CHANGED_REASON;

        ctx.log.event("source_control.edit_comment", { status: changed ? "changed" : outcome.status });

        return changed ? { status: "changed" as const } : outcome;
    });

/** The runs of the head commit that wait for someone to let them start. */
export const getRunsAwaitingApproval = authAction
    .use(rateLimit("sourceControl/read"))
    .input({ ...vRef, headSha: v.string().min(1).max(MAX_LENGTH.short) })
    .output(
        v.union(
            v.object({ runs: v.array(v.object({ id: v.string(), name: v.string(), url: v.union(v.string(), v.null()) })), status: v.literal("ok") }),
            vFailed,
        ),
    )
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "checks.approveRuns");

        const listRunsAwaitingApproval = offered(driver.listRunsAwaitingApproval);

        const outcome = await readFromHost(driver, await readToken(), async (request) => {
            return { runs: await listRunsAwaitingApproval(request, args, args.headSha) };
        });

        ctx.log.event("source_control.get_runs_awaiting_approval", { count: outcome.status === "ok" ? outcome.runs.length : 0, status: outcome.status });

        return outcome;
    });

/**
 * Lets one held run start. It runs the change's own code with the repository's runners, so it is held to the commit the person
 * looked at: the head is read, and the run has to be one the host still holds for that head.
 */
export const approveRun = authAction
    .use(rateLimit("sourceControl/write"))
    .input({ ...vRef, headSha: v.string().min(1).max(MAX_LENGTH.short), runId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.object({ status: v.literal("ok") }), vWriteFailed))
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.repository);

        requireCapability(driver, "checks.approveRuns");

        const approve = offered(driver.approveRun);
        const listRunsAwaitingApproval = offered(driver.listRunsAwaitingApproval);

        const outcome = await writeToHost(driver, await readToken(), async (request) => {
            const [{ headSha }, held] = await Promise.all([driver.readComparison(request, args), listRunsAwaitingApproval(request, args, args.headSha)]);

            if (headSha !== args.headSha) {
                throw new HostApiError("The pull request has a newer commit", 409, false, {
                    detail: "A newer commit was pushed since you opened this. Look at it before you let its checks run.",
                });
            }

            if (held.every((run) => run.id !== args.runId)) {
                throw new HostApiError("That run is not waiting for approval", 404);
            }

            await approve(request, args, args.runId);

            return {};
        });

        ctx.log.event("source_control.approve_run", { status: outcome.status });

        return outcome;
    });
