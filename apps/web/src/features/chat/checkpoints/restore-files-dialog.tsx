"use client";

/**
 * "Restore files to before this turn" on a coding thread: the dialog that lists what would change, lets the person tick
 * what to put back, and puts it back (backend `acp/checkpoints.ts`).
 *
 * - The dry run (`planHostRestore`) is read with the query `getRestorePlan` and cleared by `acknowledgeRestorePlan` once the
 *   list is on screen. The list is copied into component state and the query is dropped from the cache: a live query
 *   would answer `cleared` after the acknowledgement, and no path stays in the cache or anywhere else.
 * - Rows that changed between turns (`edited`) or sit on disk in no recorded state (`conflict`) start unticked.
 * - What is applied goes by row index (`selectedIndexes`), never by path. The result is read by the apply call's own id.
 * - Files only: the dialog says so, and says once that the agent keeps its memory of the chat.
 * - A restore that was interrupted is finished on the computer, not here: the dry run answers with that phrase.
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useId, useRef, useState } from "react";

import { getLocalizedError } from "@/features/auth/lib/utilities";
import { useCRPC } from "@/lib/lunora/crpc";

import useRestoreCopy from "./restore-copy";
import type { PlanRow, ShownPlan, StartReason } from "./restore-plan";
import { applyOutcomeOf, initialSelection, planOutcomeOf, restoredFiles, selectedIndexes, toggled } from "./restore-plan";

interface BodyProps {
    messageId: string;
    onClose: () => void;
    onRetry: () => void;
    threadId: string;
}

const PlanRowItem: FC<{ checked: boolean; id: string; onToggle: () => void; row: PlanRow }> = ({ checked, id, onToggle, row }) => {
    const copy = useRestoreCopy();
    const flags = [row.edited ? copy.edited : undefined, row.conflict ? copy.conflict : undefined].filter((flag): flag is string => flag !== undefined);

    return (
        <li className="flex items-start gap-3 py-2">
            <Checkbox aria-describedby={`${id}-flags`} aria-labelledby={`${id}-path`} checked={checked} className="mt-1" onCheckedChange={onToggle} />
            <div className="min-w-0 flex-1">
                <span className="block font-mono text-sm break-all" dir="ltr" id={`${id}-path`}>
                    {row.path}
                </span>
                <span className="text-muted-foreground block text-xs" id={`${id}-flags`}>
                    {[copy.op(row.op), ...flags].join(" · ")}
                </span>
            </div>
        </li>
    );
};

const RestoreBody: FC<BodyProps> = ({ messageId, onClose, onRetry, threadId }) => {
    const { t } = useLingui();
    const copy = useRestoreCopy();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const baseId = useId();
    const typedThreadId = threadId as Id<"threads">;
    const requested = useRef(false);
    const acknowledged = useRef(false);
    const [planCallId, setPlanCallId] = useState<string | undefined>();
    const [applyCallId, setApplyCallId] = useState<string | undefined>();
    const [shown, setShown] = useState<ShownPlan | undefined>();
    const [selection, setSelection] = useState<ReadonlySet<number>>(new Set());
    const [taken, setTaken] = useState(false);
    const [refusal, setRefusal] = useState<StartReason | undefined>();
    const [failure, setFailure] = useState<string | undefined>();

    // The callbacks are the mutations' own, not `mutate`'s: those do not run once this component has unmounted.
    const { mutate: requestPlan } = useMutation({
        ...crpc.acp.checkpoints.planHostRestore.mutationOptions(),
        onError: (error) => {
            setFailure(getLocalizedError({ error, t }));
        },
        onSuccess: (result) => {
            if (result.sent && result.callId !== undefined) {
                setPlanCallId(result.callId);

                return;
            }

            setRefusal(result.reason ?? "invalid");
        },
    });
    const { isPending: applying, mutate: applyRestore } = useMutation({
        ...crpc.acp.checkpoints.applyHostRestore.mutationOptions(),
        onError: (error) => {
            setFailure(getLocalizedError({ error, t }));
        },
        onSuccess: (result) => {
            if (result.sent && result.callId !== undefined) {
                setApplyCallId(result.callId);

                return;
            }

            setRefusal(result.reason ?? "invalid");
        },
    });
    const { mutate: acknowledgePlan } = useMutation(crpc.acp.checkpoints.acknowledgeRestorePlan.mutationOptions());

    // The dry run starts when the dialog opens. A restore that was interrupted answers it with that phrase: it is finished on the computer.
    useEffect(() => {
        if (requested.current) {
            return;
        }

        requested.current = true;
        requestPlan({ messageId, threadId: typedThreadId });
    }, [messageId, requestPlan, typedThreadId]);

    const planRead = useQuery(
        crpc.acp.checkpoints.getRestorePlan.queryOptions(planCallId !== undefined && !taken ? { callId: planCallId, threadId: typedThreadId } : skipToken),
    );
    const planOutcome = planOutcomeOf(planRead.data);

    // The list is taken into state the moment it arrives; the query's own copy is dropped right after (below).
    useEffect(() => {
        if (taken || planOutcome.kind !== "list") {
            return;
        }

        setTaken(true);
        setShown(planOutcome.plan);
        setSelection(initialSelection(planOutcome.plan.rows));
    }, [planOutcome, taken]);

    // The list is on screen: clear it on the backend and out of this client's cache.
    useEffect(() => {
        if (!taken || planCallId === undefined || acknowledged.current) {
            return;
        }

        acknowledged.current = true;
        acknowledgePlan({ callId: planCallId, threadId: typedThreadId });
        queryClient.removeQueries({ queryKey: crpc.acp.checkpoints.getRestorePlan.queryKey({ callId: planCallId, threadId: typedThreadId }) });
    }, [acknowledgePlan, crpc, planCallId, queryClient, taken, typedThreadId]);

    // Closed before the list was shown: it is cleared all the same, and no read of either call is kept.
    const ids = useRef({ applyCallId, planCallId });

    useEffect(() => {
        ids.current = { applyCallId, planCallId };
    }, [applyCallId, planCallId]);

    useEffect(
        () => () => {
            const { applyCallId: applied, planCallId: planned } = ids.current;

            for (const callId of [planned, applied]) {
                if (callId !== undefined) {
                    queryClient.removeQueries({ queryKey: crpc.acp.checkpoints.getRestorePlan.queryKey({ callId, threadId: typedThreadId }) });
                }
            }

            if (planned !== undefined && !acknowledged.current) {
                acknowledged.current = true;
                acknowledgePlan({ callId: planned, threadId: typedThreadId });
            }
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps -- the cleanup runs once, on unmount, and reads the latest call ids through the ref; the query client, `crpc` and `mutate` are stable, and the dialog belongs to one message, so to one thread
        [],
    );

    const applyRead = useQuery(
        crpc.acp.checkpoints.getRestorePlan.queryOptions(applyCallId === undefined ? skipToken : { callId: applyCallId, threadId: typedThreadId }),
    );
    const applyOutcome = applyOutcomeOf(applyRead.data);

    const handleApply = () => {
        if (!shown || selection.size === 0) {
            return;
        }

        const rows = selectedIndexes(selection, shown.rows.length);

        // The paths are not needed any more: only the result is read from here on.
        applyRestore({ messageId, planToken: shown.token, selected: rows, threadId: typedThreadId });
        setShown(undefined);
    };

    const notices = (
        <div className="text-muted-foreground space-y-2 text-sm">
            <p>{copy.filesOnly}</p>
            <p>{copy.agentMemory}</p>
        </div>
    );

    const closeButton = (
        <Button onClick={onClose} type="button" variant="outline">
            {t`Close`}
        </Button>
    );

    const retryButton = (
        <Button onClick={onRetry} type="button">
            {t`Try again`}
        </Button>
    );

    const restoring = (
        <>
            <p aria-live="polite" className="text-sm" role="status">
                {t`Restoring files…`}
            </p>
            <DialogFooter>{closeButton}</DialogFooter>
        </>
    );

    const message = (text: string, canRetry: boolean) => (
        <>
            <p className="text-sm" role="alert">
                {text}
            </p>
            <DialogFooter>
                {closeButton}
                {canRetry && retryButton}
            </DialogFooter>
        </>
    );

    if (failure !== undefined) {
        return message(failure, true);
    }

    if (refusal !== undefined) {
        return message(copy.startReason(refusal), refusal !== "ended" && refusal !== "expired" && refusal !== "no_checkpoint" && refusal !== "not_recorded");
    }

    // The paths are gone once "Restore files" is pressed, and the call has no id until the backend has queued it.
    if (applying && applyCallId === undefined) {
        return restoring;
    }

    if (applyCallId !== undefined) {
        if (applyRead.isError) {
            return message(copy.resultUnavailable, false);
        }

        if (applyOutcome.kind === "running") {
            return restoring;
        }

        if (applyOutcome.kind === "unavailable") {
            return message(copy.resultUnavailable, false);
        }

        const worked = restoredFiles(applyOutcome.phrase);

        return (
            <>
                <p className="text-sm" role={worked ? "status" : "alert"}>
                    {copy.endPhrase(applyOutcome.phrase)}
                    {worked && applyOutcome.counts !== undefined && <span className="text-muted-foreground block">{copy.counts(applyOutcome.counts)}</span>}
                </p>
                {notices}
                <DialogFooter>
                    {closeButton}
                    {!worked && applyOutcome.phrase !== "interrupted" && retryButton}
                </DialogFooter>
            </>
        );
    }

    if (shown) {
        const total = shown.rows.length;

        return (
            <>
                {total === 0 ? (
                    <p className="text-sm">{t`No files would change.`}</p>
                ) : (
                    <>
                        <ul aria-label={t`Files that would change`} className="ph-no-capture divide-border max-h-[50vh] divide-y overflow-y-auto">
                            {shown.rows.map((row, index) => (
                                <PlanRowItem
                                    checked={selection.has(index)}
                                    id={`${baseId}-${String(index)}`}
                                    key={row.path}
                                    onToggle={() => setSelection((current) => toggled(current, index))}
                                    row={row}
                                />
                            ))}
                        </ul>
                        <p aria-live="polite" className="text-muted-foreground text-sm">
                            {t`${selection.size} of ${total} selected`}
                        </p>
                    </>
                )}
                {notices}
                <DialogFooter>
                    <Button onClick={onClose} type="button" variant="outline">
                        {t`Cancel`}
                    </Button>
                    <DialogAction disabled={selection.size === 0 || applying} onClick={handleApply} shortcut="mod-enter" type="button">
                        {t`Restore files`}
                    </DialogAction>
                </DialogFooter>
            </>
        );
    }

    if (planRead.isError) {
        return message(copy.listUnavailable, true);
    }

    if (planOutcome.kind === "too_many") {
        return message(copy.endPhrase("too_many"), false);
    }

    if (planOutcome.kind === "ended") {
        return message(copy.endPhrase(planOutcome.phrase), !["git_missing", "interrupted", "not_enabled"].includes(planOutcome.phrase));
    }

    if (planOutcome.kind === "unavailable") {
        return message(copy.listUnavailable, true);
    }

    return (
        <>
            <p aria-live="polite" className="text-sm" role="status">
                {t`Looking up what would change…`}
            </p>
            {notices}
            <DialogFooter>{closeButton}</DialogFooter>
        </>
    );
};

interface RestoreFilesDialogProps {
    messageId: string;
    onOpenChange: (open: boolean) => void;
    open: boolean;
    threadId: string;
}

const RestoreFilesDialog: FC<RestoreFilesDialogProps> = ({ messageId, onOpenChange, open, threadId }) => {
    const { t } = useLingui();
    // A new attempt remounts the body: a fresh dry run, a fresh list.
    const [attempt, setAttempt] = useState(0);

    return (
        <Dialog onOpenChange={onOpenChange} open={open}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>{t`Restore files to before this turn`}</DialogTitle>
                    <DialogDescription>{t`Choose which files to put back as they were before this message was sent.`}</DialogDescription>
                </DialogHeader>
                {open && (
                    <RestoreBody
                        key={attempt}
                        messageId={messageId}
                        onClose={() => onOpenChange(false)}
                        onRetry={() => setAttempt((current) => current + 1)}
                        threadId={threadId}
                    />
                )}
            </DialogContent>
        </Dialog>
    );
};

export default RestoreFilesDialog;
