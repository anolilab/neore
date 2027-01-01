"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPopup, DialogTitle } from "@neore/ui/components/dialog";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { useState } from "react";

import { useShownLogin } from "@/features/hiding/lib/use-shown-login";

import type { LabelsAndReviewers } from "../lib/labels-reviewers";
import { changeBetween, isEmptyChange } from "../lib/labels-reviewers";
import type { Feedback } from "../lib/pull-request-action-feedback";
import { attempt, useActionFeedback, useSingleFlight } from "../lib/pull-request-action-feedback";
import { useIssueFilterOptions } from "../lib/use-issues";
import type { PullRequestActions } from "../lib/use-pull-request-actions";
import ChipsCombobox from "./chips-combobox";

const NAME_MAX_CHARS = 255;
const BLANK = /\s/u;

const isLabel = (value: string): boolean => value.length <= NAME_MAX_CHARS;
/** The server knows what a login of the host looks like, and says so when it refuses one. */
const isLogin = (value: string): boolean => value.length <= NAME_MAX_CHARS && !BLANK.test(value) && !value.startsWith("@");

/** The reason the server gave when it refused the request itself (a login it does not accept), if it named one. */
const serverReason = (thrown: unknown): string | undefined => {
    const { code, data, message } = (typeof thrown === "object" && thrown !== null ? thrown : {}) as {
        code?: unknown;
        data?: { code?: unknown };
        message?: unknown;
    };

    return (code === "BAD_REQUEST" || data?.code === "BAD_REQUEST") && typeof message === "string" && message !== "" ? message : undefined;
};

/**
 * Changing a pull request's labels and reviewers together: its button, and the dialog that holds the new lists until the host answers.
 * One save sends everything that differs. A refusal keeps the dialog open with its reason; an unconfirmed answer or a change the host
 * took closes it, and what the host did not take is named.
 */
const LabelsPullRequestAction = ({
    actions,
    busy,
    canLabel,
    canReview,
    current,
    hostLabel,
    maxReviewers,
    onFeedback,
    repository,
    requestNoun,
}: {
    actions: PullRequestActions;
    busy: boolean;
    canLabel: boolean;
    canReview: boolean;
    current: LabelsAndReviewers;
    hostLabel: string;
    /** How many reviewers the host takes in one request; the server enforces the same bound. */
    maxReviewers: number;
    onFeedback: (feedback: Feedback | null) => void;
    repository: string;
    requestNoun: string;
}) => {
    const { t } = useLingui();
    const { settled } = useActionFeedback(hostLabel);
    const singleFlight = useSingleFlight();
    const shownLogin = useShownLogin();
    // What the lists were when the dialog opened, and what they are to be.
    const [edit, setEdit] = useState<{ from: LabelsAndReviewers; to: LabelsAndReviewers } | null>(null);
    // A refused change keeps the dialog open with its reason, so the lists are still there to correct.
    const [refusal, setRefusal] = useState<string | null>(null);
    const [wantsOptions, setWantsOptions] = useState(false);
    const options = useIssueFilterOptions(repository, wantsOptions).data;

    const change = edit === null ? null : changeBetween(edit.from, edit.to);
    const tooMany = (change?.addReviewers.length ?? 0) > maxReviewers;
    const { isPending } = actions.labelsAndReviewers;
    let title = t`Labels and reviewers`;

    if (!canReview) {
        title = t`Labels`;
    } else if (!canLabel) {
        title = t`Reviewers`;
    }

    const submit = async () => {
        if (change === null || tooMany || isEmptyChange(change)) {
            return;
        }

        onFeedback(null);
        setRefusal(null);

        const result = await attempt(actions.labelsAndReviewers.mutateAsync(change));
        const reason = "thrown" in result ? serverReason(result.thrown) : undefined;
        const answer = "outcome" in result && result.outcome.status === "ok" ? result.outcome : undefined;
        let next: Feedback;

        if (reason !== undefined) {
            next = { kind: "error", text: reason, unconfirmed: false };
        } else if (answer !== undefined && answer.notApplied.length > 0) {
            const names = answer.notApplied.map((name) => shownLogin(name)).join(", ");

            next = {
                kind: "error",
                partly: true,
                text:
                    answer.refusal === undefined
                        ? t`${hostLabel} did not take these: ${names}. What you see now is what it has.`
                        : t`${hostLabel} did not take these: ${names}. It says: ${answer.refusal}`,
                unconfirmed: false,
            };
        } else {
            next = settled(result, { kind: "success", text: t`Saved on ${hostLabel}.` });
        }

        // The dialog may have been closed while the request was pending: what happened is said on the panel too.
        onFeedback(next);

        // A refusal changed nothing: the dialog stays open with its reason and the lists. Anything else closes it.
        if (next.kind === "error" && !next.unconfirmed && next.partly !== true) {
            setRefusal(next.text);

            return;
        }

        setEdit(null);
    };

    // A second click must not send a second request: each is guarded on its click.
    const save = singleFlight("labels", submit);
    const put = (to: Partial<LabelsAndReviewers>) => {
        setEdit((open) => (open === null ? null : { ...open, to: { ...open.to, ...to } }));
    };

    return (
        <>
            <Button
                disabled={busy}
                onClick={() => {
                    setEdit({ from: current, to: current });
                    setRefusal(null);
                    // The lists the fields offer: read as the dialog opens, so they are there when a field does.
                    setWantsOptions(true);
                }}
                variant="outline"
            >
                {title}
            </Button>
            <Dialog onOpenChange={(open) => !open && setEdit(null)} open={edit !== null}>
                <DialogPopup>
                    <DialogHeader>
                        <DialogTitle>{title}</DialogTitle>
                        <DialogDescription>{t`Everything you change here is saved on this ${requestNoun} at once.`}</DialogDescription>
                    </DialogHeader>
                    <div aria-busy={isPending} className="space-y-4 px-6 pb-6">
                        {canLabel && (
                            <div className="space-y-1">
                                <p aria-hidden className="text-sm font-medium">
                                    {t`Labels`}
                                </p>
                                <ChipsCombobox
                                    accepts={isLabel}
                                    colors={new Map(options?.labels.map((label) => [label.name, label.color]))}
                                    disabled={isPending}
                                    emptyText={t`Type a label's exact name.`}
                                    label={t`Labels`}
                                    onChange={(labels) => put({ labels })}
                                    onOpen={() => setWantsOptions(true)}
                                    options={options?.labels.map((label) => label.name) ?? []}
                                    value={edit?.to.labels ?? []}
                                />
                            </div>
                        )}
                        {canReview && (
                            <div className="space-y-1">
                                <p aria-hidden className="text-sm font-medium">
                                    {t`Reviewers`}
                                </p>
                                <ChipsCombobox
                                    accepts={isLogin}
                                    describe={shownLogin}
                                    disabled={isPending}
                                    emptyText={t`Type the login of the person to ask, without an @.`}
                                    label={t`Reviewers`}
                                    onChange={(reviewers) => put({ reviewers })}
                                    onOpen={() => setWantsOptions(true)}
                                    options={options?.people ?? []}
                                    value={edit?.to.reviewers ?? []}
                                />
                                {tooMany && (
                                    <p className="text-destructive text-xs" role="alert">
                                        {t({
                                            message: plural(maxReviewers, {
                                                one: "Request at most # reviewer at a time.",
                                                other: "Request at most # reviewers at a time.",
                                            }),
                                        })}
                                    </p>
                                )}
                            </div>
                        )}
                    </div>
                    {refusal !== null && (
                        <Alert className="mx-6" role="alert" variant="destructive">
                            <AlertTitle>{t`Not changed`}</AlertTitle>
                            <AlertDescription>{refusal}</AlertDescription>
                        </Alert>
                    )}
                    <DialogFooter>
                        <DialogClose render={<Button variant="outline" />}>{t`Cancel`}</DialogClose>
                        <DialogAction disabled={change === null || isEmptyChange(change) || tooMany || isPending} focusableWhenDisabled onClick={save}>
                            {isPending ? t`Saving…` : t`Save`}
                        </DialogAction>
                    </DialogFooter>
                </DialogPopup>
            </Dialog>
        </>
    );
};

export default LabelsPullRequestAction;
