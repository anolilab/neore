"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { MergeMethod, MergeState } from "@neore/backend/source-control/types";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { useEffect, useId, useRef, useState } from "react";

import { methodToUse } from "../lib/merge";
import type { PullRequestAddress } from "../lib/use-develop";
import { useChecksAndMergeActions, useMergeStatus } from "../lib/use-merge";
import { useReviewMessages } from "../lib/use-review-messages";
import FailureNotice from "./failure-notice";
import StackMerge from "./stack-merge";

type Pending = "auto" | "autoOff" | "merge";

type Feedback = { kind: "error"; text: string } | { kind: "success"; text: string };

/**
 * Merge, and merge-when-ready, for an open change. Both ask first, name the method and the commit
 * being merged, and are shown only where the capability report declares them. The host decides
 * whether its rules allow it; when it refuses, its reason is what is shown here.
 */
const MergePanel = ({
    address,
    baseBranch,
    baseSha,
    capabilities,
    headSha,
    hostLabel,
    requestNoun,
    stale = false,
}: {
    address: PullRequestAddress;
    /** The base branch and commit the page names: the merge is held to them, so a retarget with the same head is refused. */
    baseBranch: string;
    baseSha: string;
    capabilities: HostCapabilityReportInput;
    headSha: string;
    hostLabel: string;
    requestNoun: string;
    /** The pull request on screen is the last one the host confirmed, and a refresh was refused: it may have been retargeted since, so nothing merges from it. */
    stale?: boolean;
}) => {
    const { t } = useLingui();
    const titleId = useId();
    const messages = useReviewMessages(hostLabel);
    const canMerge = isHostCapabilityAvailable(capabilities, "merge.now");
    const canAutoMerge = isHostCapabilityAvailable(capabilities, "merge.auto");
    const status = useMergeStatus(address, canMerge || canAutoMerge);
    const actions = useChecksAndMergeActions(address);
    const [chosen, setChosen] = useState<MergeMethod | null>(null);
    const [pending, setPending] = useState<Pending | null>(null);
    const [feedback, setFeedback] = useState<Feedback | null>(null);

    const panel = useRef<HTMLElement>(null);
    const hadConfirmation = useRef(false);

    // A refresh that starts while a confirmation is open closes it and disables the button that opened it: focus goes to the panel.
    useEffect(() => {
        if (stale && hadConfirmation.current) {
            panel.current?.focus();
        }

        hadConfirmation.current = pending !== null && pending !== "autoOff";
    }, [pending, stale]);

    // A confirmation that was open when the page went stale is closed, and is not opened again by a later refresh: it is asked for anew.
    // This runs before the early returns below, so a refused or pending status read cannot leave it open for a later refresh.
    if (stale && pending !== null && pending !== "autoOff") {
        setPending(null);
    }

    if ((!canMerge && !canAutoMerge) || status.isPending) {
        return null;
    }

    if (status.isError) {
        return <FailureNotice label={hostLabel} status="host_error" />;
    }

    if (status.data.status !== "ok") {
        return <FailureNotice label={hostLabel} status={status.data.status} />;
    }

    const { autoMergeAllowed, autoMergeEnabled, methods, state } = status.data;
    // A pull request of a stack lands every open one below it: it merges as the listed stack, never alone and never by auto-merge.
    const stack = status.data.stack ?? null;
    const canMergeStack = isHostCapabilityAvailable(capabilities, "merge.stack");
    const allowedMethod = methodToUse(methods, chosen);
    const autoMergeActive = canAutoMerge && autoMergeEnabled;

    if (allowedMethod === null && !autoMergeActive) {
        // The repository's settings come back only to some accounts: say so rather than show no merge at all.
        return <p className="text-muted-foreground text-sm">{t`${hostLabel} does not show which ways of merging this repository allows to your account.`}</p>;
    }

    // Turning auto-merge off names no method the host reads, so a panel with none allowed still offers it.
    const method = allowedMethod ?? "merge";
    const methodLabels: Record<MergeMethod, string> = { merge: t`Merge commit`, rebase: t`Rebase and merge`, squash: t`Squash and merge` };
    const stateHints: Record<MergeState, string> = {
        behind: t`This branch is behind its base branch.`,
        blocked: t`${hostLabel} has rules this ${requestNoun} does not meet yet. You can still try: ${hostLabel} will say what is missing.`,
        clean: t`${hostLabel} says this is ready to merge.`,
        conflicting: t`This branch has conflicts with its base branch.`,
        draft: t`This ${requestNoun} is still a draft.`,
        unknown: "",
        unstable: t`Checks that are not required are failing.`,
    };
    const working = actions.merge.isPending || actions.autoMerge.isPending;
    const busy = working || stale;

    const run = async () => {
        const action = pending;

        setPending(null);
        setFeedback(null);

        // The page may have gone stale after the dialog opened (a refresh was refused): what it would merge is not confirmed.
        // Turning auto-merge off is allowed on a stale page: it only stops a merge, whatever the base is now.
        if (stale && action !== "autoOff") {
            setFeedback({ kind: "error", text: t`This page may be out of date, so nothing was merged. Reload it and try again.` });

            return;
        }

        // The comparison this confirmation was given for: the host checks it when the write runs, which may be after a reconnect.
        const expected = { baseBranch, baseSha, headSha };

        if (action === "merge") {
            const outcome = await actions.merge.mutateAsync({ expected, headSha, method }).catch(() => undefined);

            if (outcome === undefined) {
                setFeedback({ kind: "error", text: t`Could not confirm that this was merged. Check on ${hostLabel} before you try again.` });
            } else if (outcome.status === "ok") {
                setFeedback({ kind: "success", text: t`Merged on ${hostLabel}.` });
            } else {
                setFeedback({ kind: "error", text: messages.write(outcome) });
            }

            return;
        }

        const enabled = action === "auto";
        const outcome = await actions.autoMerge.mutateAsync({ enabled, expected, headSha, method }).catch(() => undefined);

        if (outcome === undefined) {
            setFeedback({ kind: "error", text: t`Could not confirm the change to auto-merge. Check on ${hostLabel} before you try again.` });
        } else if (outcome.status === "ok") {
            setFeedback({ kind: "success", text: enabled ? t`Auto-merge is on.` : t`Auto-merge is off.` });
        } else {
            setFeedback({ kind: "error", text: messages.write(outcome) });
        }
    };

    const dialogs: Record<Pending, { confirm: string; description: string; title: string }> = {
        auto: {
            confirm: t`Merge when ready`,
            description: t`${hostLabel} will merge this ${requestNoun} with “${methodLabels[method]}” once its rules are met. It is turned on for the commit ${headSha.slice(0, 7)}: if the branch has changed since you opened this page, ${hostLabel} refuses. You can turn this off until then.`,
            title: t`Merge when ready?`,
        },
        autoOff: {
            confirm: t`Turn off`,
            description: t`This ${requestNoun} will no longer merge by itself.`,
            title: t`Turn off auto-merge?`,
        },
        merge: {
            confirm: t`Merge`,
            description: t`This merges the commit ${headSha.slice(0, 7)} into the base branch with “${methodLabels[method]}” on ${hostLabel}. If the branch has changed since you opened this page, ${hostLabel} refuses.`,
            title: t`Merge this ${requestNoun}?`,
        },
    };
    const dialog = pending === null ? null : dialogs[pending];

    return (
        <section aria-labelledby={titleId} className="surface-raised space-y-3 rounded-xl p-4" ref={panel} tabIndex={-1}>
            <h3 className="text-[15px] font-semibold" id={titleId}>
                {t`Merge`}
            </h3>
            {stateHints[state] !== "" && <p className="text-muted-foreground text-xs">{stateHints[state]}</p>}
            {stale && (
                <p className="text-muted-foreground text-xs" role="status">
                    {t`Merging waits for the latest state of this ${requestNoun}.`}
                </p>
            )}
            {allowedMethod === null && (
                <p className="text-muted-foreground text-xs">{t`${hostLabel} does not show which ways of merging this repository allows to your account.`}</p>
            )}
            {methods.length > 1 && (
                <RadioGroup
                    aria-label={t`How to merge`}
                    className="flex flex-wrap gap-4"
                    disabled={busy}
                    onValueChange={(value) => setChosen(value as MergeMethod)}
                    value={method}
                >
                    {methods.map((candidate) => (
                        <div className="flex items-center gap-2 text-sm" key={candidate}>
                            <RadioGroupItem id={`${titleId}-${candidate}`} value={candidate} />
                            <label htmlFor={`${titleId}-${candidate}`}>{methodLabels[candidate]}</label>
                        </div>
                    ))}
                </RadioGroup>
            )}
            {stack !== null && stack !== "unreadable" && allowedMethod !== null && canMergeStack && (
                <StackMerge
                    address={address}
                    busy={working}
                    headSha={headSha}
                    hostLabel={hostLabel}
                    method={method}
                    methodLabel={methodLabels[method]}
                    requestNoun={requestNoun}
                    stack={stack}
                    stale={stale}
                />
            )}
            {stack !== null && (stack === "unreadable" || !canMergeStack) && (
                <p className="text-muted-foreground text-xs">{t`This ${requestNoun} is in a stack, which cannot be merged from here. Merge it on ${hostLabel}.`}</p>
            )}
            {stack !== null && canAutoMerge && !autoMergeEnabled && (
                <p className="text-muted-foreground text-xs">{t`Auto-merge is not available for a ${requestNoun} in a stack.`}</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
                {stack === null && canMerge && allowedMethod !== null && (
                    // Focusable while disabled, as the other panels' buttons are: a refresh that starts under a keyboard user does not drop focus to the document.
                    <Button disabled={busy} focusableWhenDisabled onClick={() => setPending("merge")}>
                        {actions.merge.isPending ? t`Merging…` : methodLabels[method]}
                    </Button>
                )}
                {stack === null && canAutoMerge && allowedMethod !== null && autoMergeAllowed && !autoMergeEnabled && (
                    <Button disabled={busy} focusableWhenDisabled onClick={() => setPending("auto")} variant="outline">
                        {t`Merge when ready`}
                    </Button>
                )}
                {canAutoMerge && autoMergeEnabled && (
                    <Button disabled={working} onClick={() => setPending("autoOff")} variant="outline">
                        {t`Turn off auto-merge`}
                    </Button>
                )}
            </div>
            {canAutoMerge && autoMergeEnabled && (
                <p className="text-muted-foreground text-xs">{t`Auto-merge is on: it merges once ${hostLabel}'s rules are met.`}</p>
            )}
            <div aria-live="polite" role="status">
                {feedback?.kind === "success" && <p className="text-sm">{feedback.text}</p>}
            </div>
            {feedback?.kind === "error" && (
                <Alert role="alert" variant="destructive">
                    <AlertTitle>{t`Not merged`}</AlertTitle>
                    <AlertDescription>{feedback.text}</AlertDescription>
                </Alert>
            )}
            <ConfirmDialog
                confirmLabel={dialog?.confirm}
                confirmShortcut="mod-enter"
                description={dialog?.description}
                onConfirm={run}
                onOpenChange={(open) => {
                    if (!open) {
                        setPending(null);
                    }
                }}
                open={dialog !== null}
                title={dialog?.title ?? ""}
            />
        </section>
    );
};

export default MergePanel;
