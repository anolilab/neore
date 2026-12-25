import type { LunoraClient, ReturnOf, Unsubscribe } from "@lunora/client";
import { isRateLimitedError } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { DiffSide, PullComparison, PullRequestRef, ReviewVerdict } from "@neore/backend/source-control/types";
import { isPreHostRefusal } from "@neore/client-runtime";

import type { HostClient } from "./ask-host";
import { sendToHost } from "./send-to-host";

/** The review being written: one per account and pull request, kept on the server, so the web shows the same one. */
export type ReviewDraft = NonNullable<ReturnOf<typeof api.source_control.review_drafts.getReviewDraft>>;

export type DraftComment = ReviewDraft["comments"][number];

export type DraftClient = Pick<LunoraClient, "mutation" | "query" | "subscribe">;

/** Where a comment goes, with the commit whose lines it counts. `commentId` names the one it replaces. */
export interface CommentPlace {
    commentId?: string;
    commitId: string;
    line: number;
    path: string;
    side: DiffSide;
    startLine: number | null;
}

/** What came of an edit; one that went through names the draft's revision since, when it still has one. */
export interface DraftEdit {
    revision?: number;
    status: DraftOutcome;
}

export type DraftOutcome = "account_changed" | "changed" | "failed" | "head_moved" | "not_found" | "ok" | "rate_limited" | "submitting" | "too_many" | "unconfirmed";

/** Live: the draft, `null` when there is none. A change made on the web arrives here as it is made. */
export const watchDraft = (
    client: DraftClient,
    address: PullRequestRef,
    onDraft: (draft: ReviewDraft | null) => void,
    onError: (message: string) => void,
): Unsubscribe =>
    client.subscribe(
        api.source_control.review_drafts.getReviewDraft,
        address,
        // The client passes no value while it reloads its queries for a new sign-in: the last answer stands until the next.
        (draft: ReviewDraft | null | undefined) => {
            if (draft !== undefined) {
                onDraft(draft);
            }
        },
        { onError: (error) => onError(error.message) },
    );

/** The draft as the server has it now, asked for directly: a live query may still be behind after a lost connection. Rejects with no answer. */
export const readDraft = async (client: DraftClient, address: PullRequestRef): Promise<ReviewDraft | null> =>
    await client.query(api.source_control.review_drafts.getReviewDraft, address);

/** Runs one edit of the draft and answers with an outcome, never by throwing. An answer that never came may have been a save. */
const editDraft = async (edit: () => Promise<DraftEdit>): Promise<DraftEdit> => {
    try {
        return await edit();
    } catch (error) {
        if (isRateLimitedError(error)) {
            return { status: "rate_limited" };
        }

        return { status: isPreHostRefusal(error) ? "failed" : "unconfirmed" };
    }
};

export const saveComment = async (client: DraftClient, address: PullRequestRef, place: CommentPlace, body: string): Promise<DraftEdit> =>
    await editDraft(
        async () => await client.mutation(api.source_control.review_drafts.saveDraftComment, { ...address, ...place, body }, { onlineOnly: true }),
    );

export const deleteComment = async (client: DraftClient, address: PullRequestRef, commentId: string): Promise<DraftEdit> =>
    await editDraft(async () => await client.mutation(api.source_control.review_drafts.deleteDraftComment, { ...address, commentId }, { onlineOnly: true }));

/** The summary, and the verdict when one is named: left out, the server keeps the stored one. */
export const saveReview = async (
    client: DraftClient,
    address: PullRequestRef,
    review: { body: string; commitId: string; verdict?: ReviewVerdict },
): Promise<DraftEdit> =>
    await editDraft(async () => await client.mutation(api.source_control.review_drafts.setDraftReview, { ...address, ...review }, { onlineOnly: true }));

/** Deletes the draft as it was when the person confirmed it: one edited or started again since is left alone. */
export const discardReview = async (client: DraftClient, address: PullRequestRef, confirmed: ReviewDraft, userId: string): Promise<DraftEdit> =>
    await editDraft(
        async () =>
            await client.mutation(
                api.source_control.review_drafts.discardReviewDraft,
                {
                    ...address,
                    commentIds: confirmed.comments.map((comment) => comment.id),
                    confirmedBy: userId,
                    draftId: confirmed.id,
                    revision: confirmed.revision,
                },
                { onlineOnly: true },
            ),
    );

/** Posts the stored draft as one review, held to the comparison on screen and to the account that confirmed it. */
export const submitReview = async (client: HostClient, address: PullRequestRef, expected: PullComparison, userId: string) =>
    await sendToHost(
        async (signal) =>
            await client.action(api.source_control.review_functions.submitReview, { ...address, confirmedBy: userId, expected }, { signal }),
    );

export type SubmitAnswer = Awaited<ReturnType<typeof submitReview>>;
