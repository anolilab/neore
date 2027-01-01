"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { BranchDeletion, MergeMethod, MergeState } from "@neore/backend/source-control/types";
import { methodToUse } from "@neore/client-runtime";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { StatusMessage } from "@neore/ui/components/status-message";
import { Textarea } from "@neore/ui/components/textarea";
import cn from "@neore/ui/utils/cn";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { shortSha } from "../lib/format";
import { useMakeRoomFor } from "../lib/part-room";
import { TOUCH } from "../lib/touch";
import type { PullRequestAddress } from "../lib/use-develop";
import { useChecksAndMergeActions, useMergeStatus } from "../lib/use-merge";
import { useReviewMessages } from "../lib/use-review-messages";
import FailureNotice from "./failure-notice";
import StackMerge from "./stack-merge";

/** What the server takes. */
const COMMIT_TITLE_MAX_CHARS = 500;
const COMMIT_BODY_MAX_CHARS = 10_000;

type Pending = "auto" | "autoOff" | "merge";

type Feedback = { kind: "error"; text: string } | { kind: "success"; text: string };

interface MergeExtras {
    body: string;
    deletesBranch: boolean | null;
    title: string;
}

const NO_EXTRAS: MergeExtras = { body: "", deletesBranch: null, title: "" };

/** The repository deletes the branch of every merge: nothing to choose, whichever way it is merged. */
const GoesByItself = ({ branch }: { branch: string }) => {
    const { t } = useLingui();

    return <p className="ph-no-capture text-muted-foreground text-sm">{t`This repository deletes the branch ${branch} by itself once it is merged.`}</p>;
};

/** What a person can ask of a merge besides its method: that the branch goes with it, and how a squash commit is worded. */
const MergeOptions = ({
    branch,
    branchDeletion,
    extras,
    hostLabel,
    isMessageUnfinished,
    onChange,
    takesMessage,
}: {
    branch: string;
    branchDeletion: BranchDeletion;
    extras: MergeExtras;
    hostLabel: string;
    isMessageUnfinished: boolean;
    onChange: (extras: Partial<MergeExtras>) => void;
    takesMessage: boolean;
}) => {
    const { t } = useLingui();
    const id = useId();

    if (branchDeletion === "none" && !takesMessage) {
        return null;
    }

    return (
        // In a dialog, so outside the page that carries the mark: the branch and the commit's words stay out of analytics capture here.
        <div className="ph-no-capture space-y-4 text-sm">
            {branchDeletion === "always" && <GoesByItself branch={branch} />}
            {(branchDeletion === "offered" || branchDeletion === "chosen") && (
                <div className="flex items-center gap-2">
                    <Checkbox checked={extras.deletesBranch === true} id={`${id}-branch`} onCheckedChange={(checked) => onChange({ deletesBranch: checked })} />
                    <label className="wrap-anywhere" htmlFor={`${id}-branch`}>{t`Delete the branch ${branch} after the merge`}</label>
                </div>
            )}
            {takesMessage && (
                <div className="space-y-2">
                    <Label htmlFor={`${id}-title`}>{t`Commit title`}</Label>
                    <Input
                        aria-describedby={`${id}-hint`}
                        aria-invalid={isMessageUnfinished || undefined}
                        id={`${id}-title`}
                        maxLength={COMMIT_TITLE_MAX_CHARS}
                        onChange={(event) => onChange({ title: event.target.value })}
                        value={extras.title}
                    />
                    <Label htmlFor={`${id}-body`}>{t`Commit message`}</Label>
                    <Textarea
                        id={`${id}-body`}
                        maxLength={COMMIT_BODY_MAX_CHARS}
                        onChange={(event) => onChange({ body: event.target.value })}
                        spellCheck
                        value={extras.body}
                    />
                    <p className={cn("text-xs", isMessageUnfinished ? "text-destructive" : "text-muted-foreground")} id={`${id}-hint`} role="status">
                        {isMessageUnfinished ? t`A message needs a title.` : t`Leave both empty and ${hostLabel} words the commit.`}
                    </p>
                </div>
            )}
        </div>
    );
};

/**
 * Merge, and merge-when-ready, for an open change: the foot of the turn card. Both ask first, name the method and the commit
 * being merged, and are shown only where the capability report declares them. The host decides
 * whether its rules allow it; when it refuses, its reason is what is shown here.
 */
const MergePanel = ({
    address,
    baseBranch,
    baseSha,
    capabilities,
    headBranch,
    headSha,
    hostLabel,
    primary = null,
    requestNoun,
    stale: headerStale = false,
    actionSlot = null,
}: {
    /** Where the merge buttons stand when they are not in this panel: the card's action row. The panel keeps its state either way. */
    actionSlot?: HTMLElement | null;
    address: PullRequestAddress;
    /** The base branch and commit the page names: the merge is held to them, so a retarget with the same head is refused. */
    baseBranch: string;
    baseSha: string;
    capabilities: HostCapabilityReportInput;
    headBranch: string;
    headSha: string;
    hostLabel: string;
    /** Which of its buttons is the one filled button of the page, when merging is the next thing to do. */
    primary?: "merge" | "merge_when_ready" | null;
    requestNoun: string;
    /** The pull request on screen is the last one the host confirmed, and a refresh was refused: it may have been retargeted since, so nothing merges from it. */
    stale?: boolean;
}) => {
    const { t } = useLingui();
    const titleId = useId();
    const messages = useReviewMessages(hostLabel);
    const canMerge = isHostCapabilityAvailable(capabilities, "merge.now");
    const canAutoMerge = isHostCapabilityAvailable(capabilities, "merge.auto");
    const status = useMergeStatus(address, { baseBranch, baseSha, headSha }, canMerge || canAutoMerge);
    // After a push or a retarget the panel stays in its place with the earlier answer, and nothing merges until the host has given the new one.
    const stale = headerStale || status.isPlaceholderData;
    const actions = useChecksAndMergeActions(address);
    const [chosen, setChosen] = useState<MergeMethod | null>(null);
    const [pending, setPending] = useState<Pending | null>(null);
    const [feedback, setFeedback] = useState<Feedback | null>(null);
    // What goes with the next merge; `deletesBranch` is null until the person says, and what the host is set to counts until then.
    const [extras, setExtras] = useState<MergeExtras>(NO_EXTRAS);

    useMakeRoomFor(feedback !== null);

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
        // The card's own row says how the branch stands against its base.
        behind: "",
        blocked: t`${hostLabel} has rules this ${requestNoun} does not meet yet. You can still try: ${hostLabel} will say what is missing.`,
        clean: t`${hostLabel} says this is ready to merge.`,
        conflicting: "",
        draft: t`This ${requestNoun} is still a draft.`,
        unknown: "",
        unstable: t`Checks that are not required are failing.`,
    };
    const branchDeletion = isHostCapabilityAvailable(capabilities, "merge.deleteSourceBranch") ? (status.data.branchDeletion ?? "none") : "none";
    const deletesBranch = extras.deletesBranch ?? branchDeletion === "chosen";
    const takesMessage = method === "squash" && isHostCapabilityAvailable(capabilities, "merge.squashMessage");
    const commit = { body: extras.body.trim(), title: extras.title.trim() };
    const isMessageUnfinished = takesMessage && commit.title === "" && commit.body !== "";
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
            const outcome = await actions.merge
                .mutateAsync({
                    ...(takesMessage && commit.title !== "" && { commit }),
                    ...((branchDeletion === "offered" || branchDeletion === "chosen") && { deleteSourceBranch: deletesBranch }),
                    expected,
                    headSha,
                    method,
                })
                .catch(() => undefined);

            if (outcome === undefined) {
                setFeedback({ kind: "error", text: t`Could not confirm that this was merged. Check on ${hostLabel} before you try again.` });
            } else if (outcome.status === "ok") {
                const texts = {
                    deleted: t`Merged on ${hostLabel}, and the branch ${headBranch} is deleted.`,
                    kept: t`Merged on ${hostLabel}. The branch ${headBranch} could not be deleted: delete it there.`,
                };

                setExtras(NO_EXTRAS);
                setFeedback({ kind: "success", text: outcome.sourceBranch === undefined ? t`Merged on ${hostLabel}.` : texts[outcome.sourceBranch] });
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
            description: t`${hostLabel} will merge this ${requestNoun} with “${methodLabels[method]}” once its rules are met. It is turned on for the commit ${shortSha(headSha)}: if the branch has changed since you opened this page, ${hostLabel} refuses. You can turn this off until then.`,
            title: t`Merge when ready?`,
        },
        autoOff: {
            confirm: t`Turn off`,
            description: t`This ${requestNoun} will no longer merge by itself.`,
            title: t`Turn off auto-merge?`,
        },
        merge: {
            confirm: t`Merge`,
            description: t`This merges the commit ${shortSha(headSha)} into the base branch with “${methodLabels[method]}” on ${hostLabel}. If the branch has changed since you opened this page, ${hostLabel} refuses.`,
            title: t`Merge this ${requestNoun}?`,
        },
    };
    const dialog = pending === null ? null : dialogs[pending];
    // A merge the host would take now is the one next step: waiting for its rules stays with the other ways of merging. It is not dropped,
    // because a repository with a merge queue takes changes only that way.
    const autoWaits = state === "clean" && canMerge && actionSlot !== null && primary !== "merge_when_ready";
    const autoMergeOn = stack === null && canAutoMerge && allowedMethod !== null && autoMergeAllowed && !autoMergeEnabled && (
        <Button
            className={TOUCH}
            disabled={busy}
            focusableWhenDisabled
            onClick={() => setPending("auto")}
            variant={primary === "merge_when_ready" ? "default" : "outline"}
        >
            {t`Merge when ready`}
        </Button>
    );
    const buttons = (
        <div className="flex flex-wrap items-center gap-2">
            {stack === null && canMerge && allowedMethod !== null && (
                // Focusable while disabled, as the other panels' buttons are: a refresh that starts under a keyboard user does not drop focus to the document.
                <Button
                    className={TOUCH}
                    disabled={busy}
                    focusableWhenDisabled
                    onClick={() => setPending("merge")}
                    variant={primary === "merge" ? "default" : "outline"}
                >
                    {actions.merge.isPending ? t`Merging…` : methodLabels[method]}
                </Button>
            )}
            {!autoWaits && autoMergeOn}
            {canAutoMerge && autoMergeEnabled && (
                <Button className={TOUCH} disabled={working} onClick={() => setPending("autoOff")} variant="outline">
                    {t`Turn off auto-merge`}
                </Button>
            )}
        </div>
    );

    return (
        <section aria-labelledby={titleId} className="space-y-3" ref={panel} tabIndex={-1}>
            <h4 className="text-sm font-medium" id={titleId}>
                {t`Merge`}
            </h4>
            {stateHints[state] !== "" && <p className="text-muted-foreground text-xs">{stateHints[state]}</p>}
            <StatusMessage className="text-muted-foreground text-xs">{stale && t`Merging waits for the latest state of this ${requestNoun}.`}</StatusMessage>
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
            {autoWaits && autoMergeOn}
            {actionSlot === null ? buttons : createPortal(buttons, actionSlot)}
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
                confirmDisabled={pending === "merge" && isMessageUnfinished}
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
            >
                {pending === "auto" && branchDeletion === "always" && <GoesByItself branch={headBranch} />}
                {pending === "auto" && branchDeletion === "chosen" && (
                    <p className="ph-no-capture text-muted-foreground text-sm">{t`${hostLabel} is set to delete the branch ${headBranch} with this merge.`}</p>
                )}
                {pending === "merge" && (
                    <MergeOptions
                        branch={headBranch}
                        branchDeletion={branchDeletion}
                        extras={{ ...extras, deletesBranch }}
                        hostLabel={hostLabel}
                        isMessageUnfinished={isMessageUnfinished}
                        onChange={(next) =>
                            setExtras((current) => {
                                return { ...current, ...next };
                            })
                        }
                        takesMessage={takesMessage}
                    />
                )}
            </ConfirmDialog>
        </section>
    );
};

export default MergePanel;
