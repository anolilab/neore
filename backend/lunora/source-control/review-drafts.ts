/**
 * Develop mode: the review a user is writing, kept on the server (`reviewDrafts`) so
 * it survives a reload and follows them to another device. Nothing here calls the
 * host: a draft is only ours until the user submits it (`review-functions.ts`).
 *
 * Every row is the caller's own, stamped from `ctx.user`. The host the draft is for
 * comes from the driver, never from the client, so a draft cannot be filed under an
 * origin the user was not reviewing on.
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { filedRepoOf, hostOriginOf } from "./host-drivers";
import type { DraftComment } from "./draft-logic";
import { commitFor, draftBytes, isSubmitting, MAX_DRAFT_BYTES, MAX_DRAFT_COMMENTS } from "./draft-logic";
import { vDraftComment, vReviewVerdict } from "./validators";

const COMMIT_ID = /^[0-9a-f]{40,64}$/u;

const vDraft = v.object({
    body: v.string(),
    comments: v.array(vDraftComment),
    commitId: v.string(),
    // The stored draft's own id: a draft thrown away and started again has a new one, though its revision starts over.
    id: v.string(),
    revision: v.number(),
    submitting: v.boolean(),
    updatedAt: v.number(),
    verdict: v.union(vReviewVerdict, v.null()),
});

const vEdit = v.union(
    v.object({ commentId: v.union(v.string(), v.null()), revision: v.number(), status: v.literal("ok") }),
    v.object({ status: v.union(v.literal("head_moved"), v.literal("not_found"), v.literal("submitting"), v.literal("too_many")) }),
);

export const draftFor = async (ctx: QueryCtx | MutationCtx, userId: string, repo: string, number: number): Promise<Doc<"reviewDrafts"> | null> =>
    await ctx.db
        .query("reviewDrafts")
        .withIndex("by_user_and_pull", (q) =>
            q.eq("userId", userId).eq("hostOrigin", hostOriginOf(repo)).eq("repository", filedRepoOf(repo)).eq("number", number),
        )
        .first();

const requireAddress = (number: number): void => {
    if (!Number.isSafeInteger(number) || number < 1) {
        throw new LunoraError("BAD_REQUEST", "Not a pull request number");
    }
};

const requireCommit = (commitId: string): void => {
    if (!COMMIT_ID.test(commitId)) {
        throw new LunoraError("BAD_REQUEST", "Not a commit id");
    }
};

/** A comment's lines: whole, positive, and a range that ends on its last line. */
const requireLines = (line: number, startLine: number | null): void => {
    if (!Number.isSafeInteger(line) || line < 1 || (startLine !== null && (!Number.isSafeInteger(startLine) || startLine < 1 || startLine >= line))) {
        throw new LunoraError("BAD_REQUEST", "Not a line of the diff");
    }
};

/** A draft with nothing in it is not kept. */
const isEmpty = (draft: Pick<Doc<"reviewDrafts">, "body" | "comments" | "verdict">): boolean =>
    draft.comments.length === 0 && draft.body.trim() === "" && draft.verdict === null;

const toDraft = (draft: Doc<"reviewDrafts">, now: number) => {
    return {
        body: draft.body,
        comments: draft.comments,
        commitId: draft.commitId,
        id: draft._id,
        revision: draft.revision,
        submitting: isSubmitting(draft, now),
        updatedAt: draft.updatedAt,
        verdict: draft.verdict,
    };
};

/** The draft for one pull request, live: a second device sees it as it is edited. */
export const getReviewDraft = authQuery
    .input({ number: v.number(), repository: v.string().max(MAX_LENGTH.short) })
    .output(v.union(v.from(vDraft), v.null()))
    .query(async ({ args, ctx }) => {
        const draft = await draftFor(ctx, ctx.user.userId, args.repository, args.number);

        // `submitting` is a snapshot at this run's start; every edit checks the lease again.
        return draft === null ? null : toDraft(draft, ctx.now);
    });

export interface DraftCommentInput {
    body: string;
    commentId?: string;
    commitId: string;
    line: number;
    number: number;
    path: string;
    repository: string;
    side: "new" | "old";
    startLine: number | null;
}

/**
 * Adds a line comment to the user's draft, or replaces one when `commentId` names it. The one write path
 * into a draft: the Files tab and an applied guide proposal both end here, so both obey the same checks.
 */
export const saveDraftCommentFor = async (ctx: MutationCtx, userId: string, args: DraftCommentInput): Promise<Infer<typeof vEdit>> => {
    requireAddress(args.number);
    requireCommit(args.commitId);
    requireLines(args.line, args.startLine);

    if (args.body.trim() === "" || args.path === "") {
        throw new LunoraError("BAD_REQUEST", "A comment needs a file and some text");
    }

    const { now } = ctx;
    const draft = await draftFor(ctx, userId, args.repository, args.number);

    if (draft !== null && isSubmitting(draft, now)) {
        return { status: "submitting" as const };
    }

    const commitId = commitFor(draft, args.commitId);

    if (commitId === "head_moved") {
        return { status: "head_moved" as const };
    }

    const existing = args.commentId === undefined ? undefined : draft?.comments.find((comment) => comment.id === args.commentId);

    if (args.commentId !== undefined && existing === undefined) {
        return { status: "not_found" as const };
    }

    if (existing === undefined && (draft?.comments.length ?? 0) >= MAX_DRAFT_COMMENTS) {
        return { status: "too_many" as const };
    }

    const comment: DraftComment = {
        body: args.body,
        createdAt: existing?.createdAt ?? now,
        id: existing?.id ?? crypto.randomUUID(),
        line: args.line,
        path: args.path,
        side: args.side,
        startLine: args.startLine,
    };
    const comments =
        existing === undefined
            ? [...(draft?.comments ?? []), comment]
            : (draft?.comments ?? []).map((candidate) => (candidate.id === comment.id ? comment : candidate));

    if (draftBytes({ body: draft?.body ?? "", comments }) > MAX_DRAFT_BYTES) {
        return { status: "too_many" as const };
    }

    if (draft === null) {
        await ctx.db.insert("reviewDrafts", {
            body: "",
            comments,
            commitId,
            createdAt: now,
            hostOrigin: hostOriginOf(args.repository),
            number: args.number,
            repository: filedRepoOf(args.repository),
            revision: 1,
            submittingAt: 0,
            updatedAt: now,
            userId,
            verdict: null,
        });

        return { commentId: comment.id, revision: 1, status: "ok" as const };
    }

    const revision = draft.revision + 1;

    await ctx.db.patch("reviewDrafts", draft._id, {
        comments,
        commitId,
        revision,
        updatedAt: now,
    });

    return { commentId: comment.id, revision, status: "ok" as const };
};

/** Adds a line comment, or replaces one when `commentId` names it. */
export const saveDraftComment = authMutation
    .use(rateLimit("sourceControl/draft"))
    .input({
        body: v.string().max(MAX_LENGTH.long),
        commentId: v.optional(v.string().max(MAX_LENGTH.id)),
        commitId: v.string().max(MAX_LENGTH.short),
        line: v.number(),
        number: v.number(),
        path: v.string().max(MAX_LENGTH.key),
        repository: v.string().max(MAX_LENGTH.short),
        side: v.union(v.literal("new"), v.literal("old")),
        startLine: v.union(v.number(), v.null()),
    })
    .output(v.from(vEdit))
    .mutation(async ({ args, ctx }) => {
        const result = await saveDraftCommentFor(ctx, ctx.user.userId, args);

        ctx.log.event("source_control.save_draft_comment", { edited: args.commentId !== undefined, multiLine: args.startLine !== null, status: result.status });

        return result;
    });

/** Takes one comment out of a person's draft; a draft with nothing left in it goes. */
export const deleteDraftCommentFor = async (
    ctx: MutationCtx,
    userId: string,
    args: { commentId: string; number: number; repository: string },
): Promise<Infer<typeof vEdit>> => {
    requireAddress(args.number);

    const { now } = ctx;
    const draft = await draftFor(ctx, userId, args.repository, args.number);

    if (draft === null || draft.comments.every((comment) => comment.id !== args.commentId)) {
        return { status: "not_found" as const };
    }

    if (isSubmitting(draft, now)) {
        return { status: "submitting" as const };
    }

    const comments = draft.comments.filter((comment) => comment.id !== args.commentId);
    const draftCleared = isEmpty({ ...draft, comments });

    if (draftCleared) {
        await ctx.db.delete("reviewDrafts", draft._id);
    } else {
        await ctx.db.patch("reviewDrafts", draft._id, { comments, revision: draft.revision + 1, updatedAt: now });
    }

    ctx.log.event("source_control.delete_draft_comment", { draftCleared, remainingComments: comments.length });

    return { commentId: null, revision: draft.revision + 1, status: "ok" as const };
};

export const deleteDraftComment = authMutation
    .use(rateLimit("sourceControl/draft"))
    .input({ commentId: v.string().max(MAX_LENGTH.id), number: v.number(), repository: v.string().max(MAX_LENGTH.short) })
    .output(v.from(vEdit))
    .mutation(async ({ args, ctx }) => await deleteDraftCommentFor(ctx, ctx.user.userId, args));

/**
 * The review's summary and verdict. `verdict: null` takes the verdict back; leaving it out keeps the stored one. Neither points at a line, so a new
 * head never refuses them: the draft keeps the commit its comments were written against.
 */
export const setDraftReview = authMutation
    .use(rateLimit("sourceControl/draft"))
    .input({
        body: v.string().max(MAX_LENGTH.long),
        commitId: v.string().max(MAX_LENGTH.short),
        number: v.number(),
        repository: v.string().max(MAX_LENGTH.short),
        verdict: v.optional(v.union(vReviewVerdict, v.null())),
    })
    .output(v.from(vEdit))
    .mutation(async ({ args, ctx }) => {
        requireAddress(args.number);
        requireCommit(args.commitId);

        const { now } = ctx;
        const draft = await draftFor(ctx, ctx.user.userId, args.repository, args.number);

        if (draft !== null && isSubmitting(draft, now)) {
            return { status: "submitting" as const };
        }

        if (draftBytes({ body: args.body, comments: draft?.comments ?? [] }) > MAX_DRAFT_BYTES) {
            return { status: "too_many" as const };
        }

        // No verdict named: the stored one stays (a summary save must not put back a verdict that was changed meanwhile). Commits are not ordered
        // here, so a comment-free approval on another commit is not told apart as older (a push) or newer (a tab that lags the head just approved
        // it): the approval is kept and so is its commit, and it never attaches to a commit it was not given on. A tab on a newer head shows it
        // as an earlier approval until the reviewer chooses Approve again; a verdict named explicitly, `null` included, follows the head.
        const approvalOnOtherCommit =
            args.verdict === undefined && draft?.verdict === "approve" && draft.comments.length === 0 && draft.commitId !== args.commitId;
        const verdict = args.verdict === undefined ? (draft?.verdict ?? null) : args.verdict;

        if (draft === null) {
            if (isEmpty({ body: args.body, comments: [], verdict })) {
                ctx.log.event("source_control.set_draft_review", { outcome: "unchanged", verdict });

                return { commentId: null, revision: 0, status: "ok" as const };
            }

            await ctx.db.insert("reviewDrafts", {
                body: args.body,
                comments: [],
                commitId: args.commitId,
                createdAt: now,
                hostOrigin: hostOriginOf(args.repository),
                number: args.number,
                repository: filedRepoOf(args.repository),
                revision: 1,
                submittingAt: 0,
                updatedAt: now,
                userId: ctx.user.userId,
                verdict,
            });

            ctx.log.event("source_control.set_draft_review", { outcome: "created", verdict });

            return { commentId: null, revision: 1, status: "ok" as const };
        }

        if (isEmpty({ body: args.body, comments: draft.comments, verdict })) {
            await ctx.db.delete("reviewDrafts", draft._id);

            ctx.log.event("source_control.set_draft_review", { outcome: "cleared", verdict });

            return { commentId: null, revision: draft.revision + 1, status: "ok" as const };
        }

        // A draft with no comments follows the head, so a verdict set earlier goes out on the commit the reviewer now sees.
        const commitId = approvalOnOtherCommit ? draft.commitId : commitFor(draft, args.commitId);

        await ctx.db.patch("reviewDrafts", draft._id, {
            body: args.body,
            commitId: commitId === "head_moved" ? draft.commitId : commitId,
            revision: draft.revision + 1,
            updatedAt: now,
            verdict,
        });

        ctx.log.event("source_control.set_draft_review", { headMoved: commitId === "head_moved", outcome: "updated", verdict });

        return { commentId: null, revision: draft.revision + 1, status: "ok" as const };
    });

/**
 * Throws the whole draft away. Refused while a submit holds it. `confirmedBy` is the account that confirmed the discard: the draft is picked by
 * whoever authenticates the call, so one that resumes under another sign-in deletes nothing.
 */
export const discardReviewDraft = authMutation
    .use(rateLimit("sourceControl/draft"))
    // `commentIds` is the comments the reviewer saw when they confirmed: a comment saved after that (the save is not held behind the discard)
    // is not among them, and the discard then deletes nothing. Absent, the discard takes the whole draft, as it did before. `revision` is the
    // draft's revision when confirmed: every edit (a comment's text, the summary, the verdict) moves it, so an edit made since refuses the discard.
    // `draftId` is the draft's id then: a draft another tab threw away and started again restarts its revision, but not its id, so a replacement is not deleted.
    // A draft holds at most `MAX_DRAFT_COMMENTS` comments, so a longer list is not a list of its comments.
    .input({
        commentIds: v.optional(v.array(v.string().max(MAX_LENGTH.id)).check((ids) => ids.length <= MAX_DRAFT_COMMENTS, { message: "Too many comments" })),
        confirmedBy: v.string().max(MAX_LENGTH.id),
        draftId: v.optional(v.string().max(MAX_LENGTH.id)),
        number: v.number(),
        repository: v.string().max(MAX_LENGTH.short),
        revision: v.optional(v.number()),
    })
    .output(
        v.union(
            v.object({ status: v.literal("ok") }),
            v.object({ status: v.union(v.literal("submitting"), v.literal("account_changed"), v.literal("changed")) }),
        ),
    )
    .mutation(async ({ args, ctx }) => {
        requireAddress(args.number);

        if (args.confirmedBy !== ctx.user.userId) {
            ctx.log.event("source_control.discard_review_draft", { status: "account_changed" });

            return { status: "account_changed" as const };
        }

        const draft = await draftFor(ctx, ctx.user.userId, args.repository, args.number);

        if (draft !== null && isSubmitting(draft, ctx.now)) {
            return { status: "submitting" as const };
        }

        const confirmed = args.commentIds === undefined ? undefined : new Set(args.commentIds);

        if (
            draft !== null &&
            ((confirmed !== undefined && draft.comments.some((comment) => !confirmed.has(comment.id))) ||
                (args.revision !== undefined && draft.revision !== args.revision) ||
                (args.draftId !== undefined && draft._id !== args.draftId))
        ) {
            return { status: "changed" as const };
        }

        if (draft !== null) {
            await ctx.db.delete("reviewDrafts", draft._id);
        }

        ctx.log.event("source_control.discard_review_draft", { discarded: draft !== null });

        return { status: "ok" as const };
    });
