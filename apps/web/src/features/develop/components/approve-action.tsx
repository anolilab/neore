"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import { VERDICT_CAPABILITIES } from "@neore/client-runtime";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Check } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { hasQueuedSaves, queueSave, reviewQueueKey } from "../lib/review-saves";
import { isSessionUnder } from "../lib/session-live";
import type { PullRequestAddress } from "../lib/use-develop";
import { useDevelopGrant, useDevelopUser } from "../lib/use-develop";
import { useDraftMutations, useReviewActions, useReviewDraft, useReviewStanding } from "../lib/use-review";
import { useReviewMessages } from "../lib/use-review-messages";
import type { ReviewFeedback } from "../lib/use-submit-feedback";
import { useSubmitFeedback } from "../lib/use-submit-feedback";

/**
 * Approves a change from its header in two clicks: the first asks, the second posts an approval of the version on screen. Offered to a
 * person who did not write the change and has not approved this version yet, once the host has said both. A review already started is
 * never sent by it: the button then leads to the review panel, where its comments and summary are.
 *
 * Mounted anew for each version of the change (`key`), so a first click never confirms a version that came after it.
 */
const ApproveAction = ({
    address,
    authorLogin,
    baseBranch,
    baseSha,
    capabilities,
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
    /** A summary is being typed in the review panel and may not be saved yet. */
    hasTypedSummary: boolean;
    headSha: string;
    hostLabel: string;
    onFinishReview: () => void;
    /** The page is not confirmed current: nothing is posted from it. */
    stale: boolean;
}) => {
    const { t } = useLingui();
    const canApprove = isHostCapabilityAvailable(capabilities, VERDICT_CAPABILITIES.approve) && isHostCapabilityAvailable(capabilities, "review.read");
    const standing = useReviewStanding(address, headSha, canApprove);
    const draft = useReviewDraft(canApprove ? address : undefined);
    const { setReview } = useDraftMutations();
    const { submit } = useReviewActions(address);
    const messages = useReviewMessages(hostLabel);
    const submitFeedback = useSubmitFeedback(hostLabel);
    const userId = useDevelopUser();
    const grant = useDevelopGrant(userId);
    const [confirming, setConfirming] = useState(false);
    const [approving, setApproving] = useState(false);
    const [feedback, setFeedback] = useState<ReviewFeedback | null>(null);
    const mounted = useRef(true);
    const staleNow = useRef(stale);

    useLayoutEffect(() => {
        staleNow.current = stale;
    }, [stale]);

    useLayoutEffect(() => {
        mounted.current = true;

        return () => {
            mounted.current = false;
        };
    }, []);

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
            <Badge className="ml-auto gap-1" variant="secondary">
                <Check aria-hidden className="size-3" />
                {t`Approved by you`}
            </Badge>
        );
    }

    const stored = draft.data;
    const started =
        hasTypedSummary ||
        (stored !== null && (stored.comments.length > 0 || stored.body.trim() !== "" || (stored.verdict !== null && stored.verdict !== "approve")));

    const approve = async () => {
        const queueKey = reviewQueueKey(userId, address);

        setConfirming(false);
        setFeedback(null);

        // A save from the review panel is on its way: what it stores is a review started there.
        if (userId === undefined || stale || hasQueuedSaves(queueKey) || !navigator.onLine) {
            setFeedback({ kind: "error", text: messages.edit("failed") });

            return;
        }

        setApproving(true);

        try {
            const saved = await queueSave(queueKey, async () => {
                if (!isSessionUnder(userId, grant)) {
                    return false;
                }

                const outcome = await setReview.mutateAsync({ ...address, body: "", commitId: headSha, verdict: "approve" });

                if (outcome.status !== "ok") {
                    setFeedback({ kind: "error", text: messages.edit(outcome.status) });
                }

                return outcome.status === "ok";
            });

            if (!saved || !mounted.current) {
                return;
            }

            // The page was read again while the verdict was saved, and is not confirmed yet: the approval waits in the review panel.
            if (staleNow.current) {
                setFeedback({ kind: "error", text: messages.edit("failed") });

                return;
            }

            const outcome = await submit.mutateAsync({
                confirmedBy: userId,
                expected: { baseBranch, baseSha, headSha },
                grant,
                stillOpen: () => mounted.current,
            });

            setFeedback(submitFeedback.of(outcome) ?? null);
        } catch {
            setFeedback(submitFeedback.lost);
        } finally {
            setApproving(false);
        }
    };

    const idleLabel = confirming ? t`Confirm approval` : t`Approve`;
    const label = approving ? t`Approving…` : idleLabel;

    return (
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {feedback !== null && feedback.kind !== "success" && (
                <p className={feedback.kind === "error" ? "text-destructive text-xs" : "text-muted-foreground text-xs"} role="alert">
                    {feedback.text}
                </p>
            )}
            {started ? (
                <Button onClick={onFinishReview} size="sm" variant="outline">
                    {t`Finish review`}
                </Button>
            ) : (
                <Button
                    disabled={approving || stale || stored?.submitting === true}
                    focusableWhenDisabled
                    onBlur={() => setConfirming(false)}
                    onClick={() => {
                        if (confirming) {
                            void approve();
                        } else {
                            setConfirming(true);
                        }
                    }}
                    size="sm"
                    variant="outline"
                >
                    <Check aria-hidden className="size-4" />
                    {/* The label changes under the focus: said aloud, or the second press would be a guess. */}
                    <span aria-live="polite">{label}</span>
                </Button>
            )}
        </div>
    );
};

export default ApproveAction;
