"use client";

import { useLingui } from "@lingui/react/macro";
import type { StackChange, StackPlanProblem } from "@neore/backend/source-control/stack-merge";
import { STACK_MERGE_MAX, stackLanding } from "@neore/backend/source-control/stack-merge";
import type { MergeMethod, PullRequestStack } from "@neore/backend/source-control/types";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { useEffect, useId, useState } from "react";

import { shortSha } from "../lib/format";
import { useMakeRoomFor } from "../lib/part-room";
import type { PullRequestAddress } from "../lib/use-develop";
import type { ConfirmedStackInput } from "../lib/use-merge";
import { useStackMergeActions } from "../lib/use-merge";
import { useReviewMessages } from "../lib/use-review-messages";

/** When the panel reads a background merge again on its own, after it started: a few spaced reads, then only the person's button. */
const STATUS_READ_DELAYS_MS = [3000, 10_000, 30_000];

type Feedback = { kind: "error"; text: string } | { kind: "info"; text: string } | { kind: "success"; text: string };

/** A merge the host runs in the background: its id, and the pull requests it was confirmed for (each read again once it merged). */
interface Tracked {
    pullRequests: ConfirmedStackInput["pullRequests"];
    uuid: string;
}

/**
 * Merging a pull request of a stack: it lands every open pull request below it too, so the panel lists them all (each with its head
 * commit) and the person confirms that list. The server merges only exactly that list, and refuses when the stack has changed. The host
 * merges in the background: the panel says pending, queued or failed as the host does, and merged only once the host says so.
 */
const StackMerge = ({
    address,
    busy,
    headSha,
    hostLabel,
    method,
    methodLabel,
    requestNoun,
    stack,
    stale,
}: {
    address: PullRequestAddress;
    /** Another write of the panel is running. */
    busy: boolean;
    /** The head commit the page shows: the stack's listing must agree with it. */
    headSha: string;
    hostLabel: string;
    method: MergeMethod;
    methodLabel: string;
    requestNoun: string;
    stack: PullRequestStack;
    stale: boolean;
}) => {
    const { t } = useLingui();
    const listId = useId();
    const messages = useReviewMessages(hostLabel);
    const actions = useStackMergeActions(address);
    const [confirming, setConfirming] = useState(false);
    const [feedback, setFeedback] = useState<Feedback | null>(null);

    useMakeRoomFor(feedback !== null);
    const [tracked, setTracked] = useState<Tracked | null>(null);
    const [autoReads, setAutoReads] = useState(0);

    const plan = stackLanding(stack, address.number);
    const landing = plan.status === "ok" ? plan.landing : [];
    const top = landing.at(-1);
    // The merge status and the page's header were read apart: a stack that names another head waits for the page to catch up.
    const agrees = top !== undefined && top.headSha === headSha;
    const working = actions.merge.isPending || actions.result.isPending;
    const disabled = busy || stale || working || tracked !== null || !agrees;

    const problems: Record<StackPlanProblem, string> = {
        closed_below: t`A ${requestNoun} below this one in its stack is closed, so the stack cannot be merged from here.`,
        draft: t`A ${requestNoun} that would be merged with this one is still a draft. Mark it ready on ${hostLabel} first.`,
        not_member: t`${hostLabel} does not list this ${requestNoun} in its stack, so it cannot be merged from here.`,
        not_open: t`This ${requestNoun} is not open.`,
        too_many: t`Merging this would land more than ${String(STACK_MERGE_MAX)} at once. Merge a lower one first.`,
    };
    const changed = t`The stack has changed since you opened this page, so nothing was merged. Look at the list again.`;
    const changes: Record<StackChange, string> = {
        ...problems,
        base_moved: t`The base branch has moved on since you opened this page, so nothing was merged. Look at the list again.`,
        head_moved: t`A ${requestNoun} in the stack has new commits since you opened this page, so nothing was merged. Look at the list again.`,
        membership: changed,
        not_stacked: changed,
    };
    const unconfirmed = t`Could not confirm whether these were merged. Check on ${hostLabel} before you try again.`;
    const shortList = (pullRequests: ConfirmedStackInput["pullRequests"]) =>
        pullRequests.map((entry) => `#${String(entry.number)} (${shortSha(entry.headSha)})`).join(", ");

    /** What the person is told for where a background merge stands; `true` while it is still pending. */
    const show = (outcome: { reason?: string | null; status: string }, pullRequests: ConfirmedStackInput["pullRequests"]): boolean => {
        switch (outcome.status) {
            case "enqueued": {
                setFeedback({
                    kind: "info",
                    text: t`${hostLabel} added these to its merge queue. They are not merged yet: the queue merges them once its checks pass.`,
                });

                return false;
            }
            case "failed": {
                setFeedback({
                    kind: "error",
                    text: outcome.reason ? t`${hostLabel} could not merge these: ${outcome.reason}` : t`${hostLabel} could not merge these.`,
                });

                return false;
            }
            case "merged": {
                setFeedback({ kind: "success", text: t`Merged on ${hostLabel}: ${shortList(pullRequests)}.` });

                return false;
            }
            case "not_found": {
                setFeedback({ kind: "error", text: t`${hostLabel} no longer has the result of this merge. Check the ${requestNoun} on ${hostLabel}.` });

                return false;
            }
            case "pending": {
                setFeedback({ kind: "info", text: t`${hostLabel} is merging these in the background. They are not merged yet.` });

                return true;
            }
            default: {
                setFeedback({ kind: "error", text: messages.write(outcome) });

                return false;
            }
        }
    };

    const readAgain = async (current: Tracked) => {
        const outcome = await actions.result.mutateAsync(current).catch(() => undefined);

        // A read that did not come back says nothing about the merge: it stays pending, and the button reads again.
        if (outcome === undefined) {
            setFeedback({ kind: "info", text: t`Could not read where this merge stands. Check again, or look on ${hostLabel}.` });

            return;
        }

        if (!show(outcome, current.pullRequests)) {
            setTracked(null);
        }
    };

    // A few spaced reads after the host took the merge, then only the person's button: never an open-ended poll.
    useEffect(() => {
        const delay = STATUS_READ_DELAYS_MS[autoReads];

        if (tracked === null || delay === undefined) {
            return undefined;
        }

        const timer = setTimeout(() => {
            setAutoReads((count) => count + 1);
            readAgain(tracked).catch(() => undefined);
        }, delay);

        return () => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `readAgain` is rebuilt each render and only calls the merge-result mutation and setters; the schedule follows the tracked merge and the count
    }, [tracked, autoReads]);

    if (plan.status === "refused") {
        return <p className="text-muted-foreground text-sm">{problems[plan.problem]}</p>;
    }

    const expected: ConfirmedStackInput = {
        baseBranch: stack.baseBranch,
        baseSha: stack.baseSha,
        pullRequests: landing.map((member) => {
            return { headSha: member.headSha, number: member.number };
        }),
        stackNumber: stack.number,
    };

    // The bottom of a stack lands alone: worded for one, not "all 1".
    const mergeLabel = landing.length === 1 ? t`Merge it` : t`Merge all ${String(landing.length)}`;
    const description =
        landing.length === 1
            ? t`This merges the ${requestNoun} into ${stack.baseBranch} with “${methodLabel}” on ${hostLabel}: ${shortList(expected.pullRequests)}. If it, or the base branch, has changed since you opened this page, nothing is merged.`
            : t`This merges ${String(landing.length)} ${requestNoun}s into ${stack.baseBranch} with “${methodLabel}” on ${hostLabel}, from the bottom up: ${shortList(expected.pullRequests)}. If any of them, or the base branch, has changed since you opened this page, nothing is merged.`;

    const run = async () => {
        setConfirming(false);
        setFeedback(null);

        if (stale) {
            setFeedback({ kind: "error", text: t`This page may be out of date, so nothing was merged. Reload it and try again.` });

            return;
        }

        const outcome = await actions.merge.mutateAsync({ expected, method }).catch(() => undefined);

        if (outcome === undefined || outcome.status === "unconfirmed") {
            setFeedback({ kind: "error", text: unconfirmed });

            return;
        }

        if (outcome.status === "stack_changed") {
            setFeedback({ kind: "error", text: changes[outcome.change] });

            return;
        }

        if (show(outcome, expected.pullRequests) && outcome.status === "pending") {
            setAutoReads(0);
            setTracked({ pullRequests: expected.pullRequests, uuid: outcome.uuid });
        }
    };

    return (
        <div className="space-y-2">
            <p className="text-sm" id={listId}>
                {t`This ${requestNoun} is in a stack. Merging it also merges every open ${requestNoun} below it. All of these land, from the bottom up:`}
            </p>
            <ol aria-labelledby={listId} className="list-decimal space-y-1 pl-5 text-sm">
                {landing.map((member) => (
                    <li key={member.number}>
                        <span className="font-medium">#{member.number}</span> {member.title}{" "}
                        <span className="text-muted-foreground font-mono text-xs">{shortSha(member.headSha)}</span>
                        {member.number === address.number && <span className="text-muted-foreground text-xs"> {t`(this one)`}</span>}
                    </li>
                ))}
            </ol>
            {!agrees && <p className="text-muted-foreground text-xs">{t`Merging waits for the latest state of this ${requestNoun}.`}</p>}
            <div className="flex flex-wrap items-center gap-2">
                {/* Focusable while disabled, as the panel's other buttons are. */}
                <Button disabled={disabled} focusableWhenDisabled onClick={() => setConfirming(true)}>
                    {actions.merge.isPending ? t`Merging…` : mergeLabel}
                </Button>
                {tracked !== null && (
                    <Button disabled={actions.result.isPending} onClick={async () => await readAgain(tracked)} variant="outline">
                        {t`Check again`}
                    </Button>
                )}
            </div>
            <div aria-live="polite" role="status">
                {feedback !== null && feedback.kind !== "error" && <p className="text-sm">{feedback.text}</p>}
            </div>
            {feedback?.kind === "error" && (
                <Alert role="alert" variant="destructive">
                    <AlertTitle>{t`Not merged`}</AlertTitle>
                    <AlertDescription>{feedback.text}</AlertDescription>
                </Alert>
            )}
            <ConfirmDialog
                className="ph-no-capture"
                confirmLabel={mergeLabel}
                confirmShortcut="mod-enter"
                description={description}
                onConfirm={run}
                onOpenChange={(open) => {
                    if (!open) {
                        setConfirming(false);
                    }
                }}
                open={confirming && !stale}
                title={t`Merge this stack?`}
            />
        </div>
    );
};

export default StackMerge;
