"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import { VERDICT_CAPABILITIES } from "@neore/client-runtime";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { CheckIcon } from "@phosphor-icons/react";
import { useState } from "react";

import { hasQueuedSaves, reviewQueueKey } from "../lib/review-saves";
import type { PullRequestAddress } from "../lib/use-develop";
import { useDevelopGrant, useDevelopUser } from "../lib/use-develop";
import { useReviewActions, useReviewDraft, useReviewStanding } from "../lib/use-review";
import { useReviewMessages } from "../lib/use-review-messages";

/**
 * Approves a change from its header in two clicks: the first asks, the second posts an approval of the version on screen. Offered to a
 * person who did not write the change and has not approved this version yet, once the host has said both. A review already started is
 * never sent by it: the button then leads to the review panel, where its comments and summary are, and the server refuses an approval that
 * would go past one this page has not heard of yet (`approvePullRequest`).
 *
 * Mounted anew for each version of the change (`key`), so a first click never confirms a version that came after it.
 */
const ApproveAction = ({
    address,
    authorLogin,
    baseBranch,
    baseSha,
    capabilities,
    className,
    hasTypedSummary,
    headSha,
    hostLabel,
    onFinishReview,
    stale,
}: {
    address: PullRequestAddress;
    authorLogin: string;
    baseBranch: string;
    baseSha: string;
    capabilities: HostCapabilityReportInput;
    className?: string;
    /** A summary is being typed in the review panel and may not be saved yet. */
    hasTypedSummary: boolean;
    headSha: string;
    hostLabel: string;
    /** Where a review already started goes on: the button that leads there, or, when `undefined`, none (the page has its own). */
    onFinishReview: (() => void) | undefined;
    /** The page is not confirmed current: nothing is posted from it. */
    stale: boolean;
}) => {
    const { t } = useLingui();
    const canApprove = isHostCapabilityAvailable(capabilities, VERDICT_CAPABILITIES.approve) && isHostCapabilityAvailable(capabilities, "review.read");
    const standing = useReviewStanding(address, headSha, canApprove);
    const draft = useReviewDraft(canApprove ? address : undefined);
    const { approve: post } = useReviewActions(address);
    const messages = useReviewMessages(hostLabel);
    const userId = useDevelopUser();
    const grant = useDevelopGrant(userId);
    const [confirming, setConfirming] = useState(false);
    const [approving, setApproving] = useState(false);
    const [feedback, setFeedback] = useState<string | null>(null);
    const viewer = !standing.isError && standing.data?.status === "ok" ? standing.data.viewer : null;

    // `undefined` while the draft loads: whether a review was started is not known yet, so nothing is offered.
    if (
        !canApprove ||
        viewer === null ||
        viewer.verdict === "unknown" ||
        draft.data === undefined ||
        viewer.login.toLowerCase() === authorLogin.toLowerCase()
    ) {
        return null;
    }

    if (viewer.verdict === "approved") {
        return (
            <Badge className={cn("gap-1", className ?? "ml-auto")} variant="secondary">
                <CheckIcon aria-hidden className="size-3" />
                {t`Approved by you`}
            </Badge>
        );
    }

    const stored = draft.data;
    const started =
        hasTypedSummary ||
        (stored !== null && (stored.comments.length > 0 || stored.body.trim() !== "" || (stored.verdict !== null && stored.verdict !== "approve")));

    const approve = async () => {
        setConfirming(false);
        setFeedback(null);

        // A save from the review panel is on its way: what it stores is a review started there.
        if (userId === undefined || stale || hasQueuedSaves(reviewQueueKey(userId, address))) {
            setFeedback(t`Nothing was posted. Try again in a moment.`);

            return;
        }

        setApproving(true);

        try {
            const outcome = await post.mutateAsync({ confirmedBy: userId, expected: { baseBranch, baseSha, headSha }, grant });

            switch (outcome.status) {
                case "account_changed":
                case "grant_ended": {
                    setFeedback(t`Your sign-in changed before the approval was sent. Nothing was posted.`);

                    break;
                }
                case "ok": {
                    break;
                }
                case "review_started": {
                    setFeedback(t`You have a review of this change under way. Finish or discard it first. Nothing was posted.`);

                    break;
                }
                default: {
                    setFeedback(messages.write(outcome));
                }
            }
        } catch {
            // The action may have run to the host before the answer was lost.
            setFeedback(t`Could not confirm that the approval was posted. Check on ${hostLabel} before you try again.`);
        }

        setApproving(false);
    };

    const idleLabel = confirming ? t`Confirm approval` : t`Approve`;
    const label = approving ? t`Approving…` : idleLabel;

    return (
        <div className={cn("flex flex-wrap items-center gap-2", className ?? "ml-auto justify-end")}>
            {feedback !== null && (
                <p className="text-destructive text-xs" role="alert">
                    {feedback}
                </p>
            )}
            {started ? (
                onFinishReview !== undefined && (
                    <Button onClick={onFinishReview} size="sm" variant="outline">
                        {t`Finish review`}
                    </Button>
                )
            ) : (
                <Button
                    disabled={approving || stale || stored?.submitting === true}
                    focusableWhenDisabled
                    onBlur={() => setConfirming(false)}
                    onClick={(event) => {
                        if (!confirming) {
                            setConfirming(true);
                        } else if (event.detail <= 1) {
                            // The second press of a double-click confirms nothing: the question was not read yet. A key press has no count.
                            void approve();
                        }
                    }}
                    size="sm"
                    variant="outline"
                >
                    <CheckIcon aria-hidden className="size-4" />
                    {/* The label changes under the focus: said aloud, or the second press would be a guess. */}
                    <span aria-live="polite">{label}</span>
                </Button>
            )}
        </div>
    );
};

export default ApproveAction;
