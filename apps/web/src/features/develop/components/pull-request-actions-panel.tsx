"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";
import { Switch } from "@neore/ui/components/switch";
import { useId, useRef, useState } from "react";

import type { Held } from "../lib/held-state";
import { useMakeRoomFor } from "../lib/part-room";
import type { Feedback } from "../lib/pull-request-action-feedback";
import { attempt, useActionFeedback } from "../lib/pull-request-action-feedback";
import type { PullRequestAddress } from "../lib/use-develop";
import type { PullRequestActions } from "../lib/use-pull-request-actions";
import { usePullRequestActions } from "../lib/use-pull-request-actions";
import type { EditDraft, Expected } from "./pull-request-edit-action";
import EditPullRequestAction from "./pull-request-edit-action";
import LabelsPullRequestAction from "./pull-request-labels-action";
import RevertPullRequestAction from "./pull-request-revert-action";

/** Whether the maintainers of the repository may push to the fork's branch, as the host has it, and the switch to change it. */
const MaintainerEdits = ({
    actions,
    allowed,
    busy,
    hostLabel,
    onFeedback,
}: {
    actions: PullRequestActions;
    allowed: boolean;
    busy: boolean;
    hostLabel: string;
    onFeedback: (feedback: Feedback | null) => void;
}) => {
    const { t } = useLingui();
    const id = useId();
    const { settled } = useActionFeedback(hostLabel);

    return (
        <div className="flex items-center gap-2 text-sm">
            <Switch
                checked={allowed}
                disabled={busy}
                id={id}
                onCheckedChange={async (next: boolean) => {
                    onFeedback(null);

                    const result = await attempt(actions.maintainerEdits.mutateAsync(next));

                    onFeedback(
                        settled(result, {
                            kind: "success",
                            text: next ? t`Maintainers may push to this branch now.` : t`Maintainers may no longer push to this branch.`,
                        }),
                    );
                }}
            />
            <label htmlFor={id}>{t`Let maintainers push to this branch`}</label>
        </div>
    );
};

/** Whether the panel has anything to offer for a pull request in this state on this host: the door to it is shown only then. */
export const hasPullRequestActions = (
    capabilities: HostCapabilityReportInput,
    pull: { maintainerEdits?: boolean; state: "closed" | "merged" | "open" },
): boolean => {
    const isOpen = pull.state === "open";

    return (
        isHostCapabilityAvailable(capabilities, "pullRequest.edit") ||
        isHostCapabilityAvailable(capabilities, "labels.edit") ||
        (isHostCapabilityAvailable(capabilities, "reviewers.request") && isOpen) ||
        (isHostCapabilityAvailable(capabilities, "pullRequest.maintainerEdits") && isOpen && pull.maintainerEdits !== undefined) ||
        (isHostCapabilityAvailable(capabilities, "pullRequest.revert") && pull.state === "merged")
    );
};

/**
 * The writes a person can make to a pull request: edit it, change its labels and reviewers, let maintainers push to a fork's branch,
 * revert a merged one. Each is shown only where the capability report declares it, and each asks first: the forms confirm with their own button, the revert with a
 * dialog that names what it opens.
 */
const PullRequestActionsPanel = ({
    host,
    pull,
}: {
    host: { capabilities: HostCapabilityReportInput; label: string; maxReviewers: number; noun: string };
    pull: {
        address: PullRequestAddress;
        body: string;
        /** The host cut the description short: saving it would write the cut text back, so it stays as it is. */
        bodyTruncated: boolean;
        /** The title and description edit in progress, held by the page so a denial that replaces the page does not lose the typed text. */
        editing?: Held<EditDraft | null>;
        /** The head, base branch and base commit the page shows; an edit is held to them on the host. */
        expected?: Expected;
        labels: string[];
        /** Whether maintainers may push to the branch; left out for a branch of the repository itself. */
        maintainerEdits?: boolean;
        reviewers: string[];
        /** The page is the last one the host confirmed and a refresh of it is refused, failed or under way: the edit waits for a current one. */
        stale?: boolean;
        state: "closed" | "merged" | "open";
        title: string;
    };
}) => {
    const { t } = useLingui();
    const titleId = useId();
    const actions = usePullRequestActions(pull.address);
    const [feedback, setFeedback] = useState<Feedback | null>(null);
    const statusRef = useRef<HTMLDivElement>(null);

    const canEdit = isHostCapabilityAvailable(host.capabilities, "pullRequest.edit");
    const isOpen = pull.state === "open";
    const canLabel = isHostCapabilityAvailable(host.capabilities, "labels.edit");
    const canReview = isHostCapabilityAvailable(host.capabilities, "reviewers.request") && isOpen;
    const canLetIn = isHostCapabilityAvailable(host.capabilities, "pullRequest.maintainerEdits") && isOpen && pull.maintainerEdits !== undefined;
    const canRevert = isHostCapabilityAvailable(host.capabilities, "pullRequest.revert") && pull.state === "merged";

    const busy = actions.edit.isPending || actions.labelsAndReviewers.isPending || actions.maintainerEdits.isPending || actions.revert.isPending;

    useMakeRoomFor(busy || feedback !== null);

    // A refetch may change the state or the capabilities under a write: the panel stays while one runs or its answer shows.
    if (!canEdit && !canLabel && !canReview && !canLetIn && !canRevert && !busy && feedback === null) {
        return null;
    }

    let errorTitle = t`Not changed`;

    if (feedback?.kind === "error" && feedback.unconfirmed) {
        errorTitle = t`Not confirmed`;
    } else if (feedback?.kind === "error" && feedback.partly === true) {
        errorTitle = t`Not all of it was changed`;
    }

    return (
        <section aria-labelledby={titleId} className="surface-raised space-y-3 rounded-xl p-4">
            <h3 className="text-sm font-semibold" id={titleId}>
                {`${host.noun.charAt(0).toUpperCase()}${host.noun.slice(1)}`}
            </h3>
            <div className="flex flex-wrap items-center gap-2">
                {canEdit && (
                    <EditPullRequestAction
                        actions={actions}
                        body={pull.body}
                        bodyTruncated={pull.bodyTruncated}
                        busy={busy}
                        editing={pull.editing}
                        expected={pull.expected}
                        hostLabel={host.label}
                        onFeedback={setFeedback}
                        requestNoun={host.noun}
                        stale={pull.stale}
                        title={pull.title}
                    />
                )}
                {(canLabel || canReview) && (
                    <LabelsPullRequestAction
                        actions={actions}
                        busy={busy}
                        canLabel={canLabel}
                        canReview={canReview}
                        current={{ labels: pull.labels, reviewers: pull.reviewers }}
                        hostLabel={host.label}
                        maxReviewers={host.maxReviewers}
                        onFeedback={setFeedback}
                        repository={pull.address.repository}
                        requestNoun={host.noun}
                    />
                )}
                {canRevert && (
                    <RevertPullRequestAction
                        actions={actions}
                        busy={busy}
                        hostLabel={host.label}
                        onFeedback={setFeedback}
                        onSubmitted={() => statusRef.current?.focus()}
                        requestNoun={host.noun}
                    />
                )}
            </div>
            {canLetIn && (
                <MaintainerEdits actions={actions} allowed={pull.maintainerEdits === true} busy={busy} hostLabel={host.label} onFeedback={setFeedback} />
            )}
            <div
                aria-live="polite"
                className="focus-visible:ring-ring rounded-sm outline-none focus-visible:ring-2"
                ref={statusRef}
                role="status"
                tabIndex={-1}
            >
                {busy && <p className="text-muted-foreground text-sm">{t`Working on ${host.label}…`}</p>}
                {!busy && feedback?.kind === "success" && (
                    <p className="text-sm">
                        {feedback.text}
                        {feedback.href !== undefined && (
                            <>
                                {" "}
                                <a
                                    aria-label={t`Open the revert ${host.noun} on ${host.label}`}
                                    className="underline"
                                    href={feedback.href}
                                    rel="noreferrer"
                                    target="_blank"
                                >
                                    {t`Open`}
                                </a>
                            </>
                        )}
                    </p>
                )}
            </div>
            {!busy && feedback?.kind === "error" && (
                <Alert role="alert" variant="destructive">
                    <AlertTitle>{errorTitle}</AlertTitle>
                    <AlertDescription>{feedback.text}</AlertDescription>
                </Alert>
            )}
        </section>
    );
};

export default PullRequestActionsPanel;
