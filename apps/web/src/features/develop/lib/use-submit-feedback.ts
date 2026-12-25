"use client";

import { useLingui } from "@lingui/react/macro";

import { safeExternalUrl } from "./format";
import type { useReviewActions } from "./use-review";
import { useReviewMessages } from "./use-review-messages";

export type ReviewFeedback =
    | { kind: "error"; text: string; unconfirmed?: boolean }
    | { kind: "info"; text: string }
    | { kind: "success"; url: string | undefined };

type SubmitOutcome = Awaited<ReturnType<ReturnType<typeof useReviewActions>["submit"]["mutateAsync"]>>;

/** What to tell the reviewer once a review was sent, or was not: the same words in the review panel and beside the approve button. */
export const useSubmitFeedback = (hostLabel: string): { lost: ReviewFeedback; of: (outcome: SubmitOutcome) => ReviewFeedback | undefined } => {
    const { t } = useLingui();
    const messages = useReviewMessages(hostLabel);

    const of = (outcome: SubmitOutcome): ReviewFeedback | undefined => {
        switch (outcome.status) {
            case "account_changed": {
                return {
                    kind: "error",
                    text: `${t`You were signed in to another account when you confirmed this review. Nothing was posted.`} ${t`Your review is kept.`}`,
                };
            }
            case "grant_ended": {
                return {
                    kind: "error",
                    text: `${t`Your connection ended before this review was posted. Nothing was posted.`} ${t`Your review is kept.`}`,
                };
            }
            case "in_progress": {
                return { kind: "info", text: t`This review is already being submitted, maybe from another device.` };
            }
            case "needs_text": {
                return { kind: "error", text: t`Write a summary, or add a comment, before you submit this review.` };
            }
            case "needs_verdict": {
                return { kind: "error", text: t`Choose how you review this before you submit it.` };
            }
            case "no_draft": {
                return { kind: "info", text: t`There is nothing to submit.` };
            }
            case "ok": {
                return { kind: "success", url: safeExternalUrl(outcome.reviewUrl) };
            }
            case "panel_closed": {
                // The panel is gone: nothing is shown, and the review stays a draft.
                return undefined;
            }
            case "unconfirmed": {
                // A review the host kept as pending blocks another one until it is submitted or deleted there.
                return {
                    kind: "error",
                    unconfirmed: true,
                    text: `${messages.write(outcome)} ${t`If it kept the review as pending, submit or delete it there first.`} ${t`Your review is kept.`}`,
                };
            }
            default: {
                return { kind: "error", text: `${messages.write(outcome)} ${t`Your review is kept.`}` };
            }
        }
    };

    return {
        // The action may have run to the host before the answer was lost: say so rather than invite a second review.
        lost: {
            kind: "error",
            unconfirmed: true,
            text: t`Could not confirm that the review was submitted. Check on ${hostLabel} before you try again. Your review is kept here.`,
        },
        of,
    };
};
