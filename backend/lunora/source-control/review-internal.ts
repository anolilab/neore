/**
 * The three steps a submit takes on the draft row, as internal mutations the
 * submit action calls (`submit-review.ts` fixes their order): claim, then finish
 * once the host confirmed the review, or release when it did not.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import { MAX_LENGTH } from "../lib/validators";
import { isSubmitting, withoutSent } from "./draft-logic";
import { settlePostedComments } from "./findings-internal";
import { draftFor } from "./review-drafts";
import { vDraftComment, vReviewVerdict } from "./validators";

const address = { number: v.number(), repository: v.string().max(MAX_LENGTH.short), userId: v.string().max(MAX_LENGTH.id) };

/** Whether a draft holds more than the word "approve": something an approval on its own must neither go past nor throw away. */
const holdsReview = (draft: Doc<"reviewDrafts">, now: number): boolean =>
    draft.comments.length > 0 || draft.body.trim() !== "" || (draft.verdict !== null && draft.verdict !== "approve") || isSubmitting(draft, now);

/**
 * Whether the person has a review of this pull request under way: comments, a summary, or a verdict that is no approval. One being
 * posted right now counts as well. An approval sent on its own must not go past any of these.
 */
export const hasReviewUnderWay = internalQuery
    .input(address)
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const draft = await draftFor(ctx, args.userId, args.repository, args.number);

        return draft !== null && holdsReview(draft, ctx.now);
    });

/** An approval was posted on its own: a draft that says "approve" and nothing else has had its say, and goes, so it is not posted a second time. */
export const dropBareApproval = internalMutation
    .input(address)
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const draft = await draftFor(ctx, args.userId, args.repository, args.number);

        if (draft !== null && !holdsReview(draft, ctx.now)) {
            await ctx.db.delete("reviewDrafts", draft._id);
        }

        return null;
    });

/** Takes the draft for one submit. A claim whose lease ran out is taken over: its submitter died. */
export const claimDraftForSubmit = internalMutation
    .input(address)
    .output(
        v.union(
            v.object({
                draft: v.object({
                    body: v.string(),
                    comments: v.array(vDraftComment),
                    commitId: v.string(),
                    revision: v.number(),
                    verdict: v.union(vReviewVerdict, v.null()),
                }),
                lease: v.number(),
                status: v.literal("claimed"),
            }),
            v.object({ status: v.union(v.literal("in_progress"), v.literal("no_draft")) }),
        ),
    )
    .mutation(async ({ args, ctx }) => {
        const draft = await draftFor(ctx, args.userId, args.repository, args.number);

        if (draft === null) {
            return { status: "no_draft" as const };
        }

        const { now } = ctx;

        if (isSubmitting(draft, now)) {
            return { status: "in_progress" as const };
        }

        await ctx.db.patch("reviewDrafts", draft._id, { submittingAt: now });

        return {
            draft: { body: draft.body, comments: draft.comments, commitId: draft.commitId, revision: draft.revision, verdict: draft.verdict },
            lease: now,
            status: "claimed" as const,
        };
    });

/**
 * The host confirmed the review. A draft nobody touched since the claim goes; one that
 * was edited anyway (a lease that ran out) keeps only the comments the host did not receive.
 * A row another submit has claimed since (`lease` no longer matches) is that submit's: untouched.
 */
export const finishDraftSubmit = internalMutation
    .input({
        ...address,
        lease: v.number(),
        revision: v.number(),
        sent: v.object({
            body: v.string().max(MAX_LENGTH.long),
            comments: v.array(v.object({ body: v.string().max(MAX_LENGTH.long), id: v.string().max(MAX_LENGTH.id) })),
            verdict: v.union(v.literal("approve"), v.literal("comment"), v.literal("request_changes")),
        }),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        // The host has these comments, whoever holds the draft now: the findings they came from stand posted.
        await settlePostedComments(
            ctx,
            { number: args.number, repository: args.repository, userId: args.userId },
            args.sent.comments.map((comment) => comment.id),
        );

        const draft = await draftFor(ctx, args.userId, args.repository, args.number);

        if (draft === null || draft.submittingAt !== args.lease) {
            return null;
        }

        if (draft.revision === args.revision) {
            await ctx.db.delete("reviewDrafts", draft._id);

            return null;
        }

        // The summary and verdict went out with the review too, unless they were changed since: a submit that
        // finishes after its lease ran out must not erase what the person wrote meanwhile.
        await ctx.db.patch("reviewDrafts", draft._id, {
            body: draft.body === args.sent.body ? "" : draft.body,
            comments: withoutSent(draft.comments, args.sent.comments),
            submittingAt: 0,
            verdict: draft.verdict === args.sent.verdict ? null : draft.verdict,
        });

        return null;
    });

/**
 * The host did not take the review: the draft stays as it was and can be submitted again. A host that took part of it holds the
 * comments in `posted`, so those leave the draft whoever holds it by now: kept, they would be posted again. Only this claim's own
 * lease is given back.
 */
export const releaseDraftSubmit = internalMutation
    .input({
        ...address,
        lease: v.number(),
        posted: v.optional(v.array(v.object({ body: v.string().max(MAX_LENGTH.long), id: v.string().max(MAX_LENGTH.id) }))),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        // A host that took part of the review holds those comments: their findings stand posted, though the draft is gone or changed.
        await settlePostedComments(
            ctx,
            { number: args.number, repository: args.repository, userId: args.userId },
            (args.posted ?? []).map((comment) => comment.id),
        );

        const draft = await draftFor(ctx, args.userId, args.repository, args.number);

        if (draft === null) {
            return null;
        }

        const comments = withoutSent(draft.comments, args.posted ?? []);

        await ctx.db.patch("reviewDrafts", draft._id, {
            ...(draft.submittingAt === args.lease && { submittingAt: 0 }),
            // A new revision, so a submit that took the draft meanwhile clears only what it sent itself.
            ...(comments.length < draft.comments.length && { comments, revision: draft.revision + 1, updatedAt: ctx.now }),
        });

        return null;
    });
