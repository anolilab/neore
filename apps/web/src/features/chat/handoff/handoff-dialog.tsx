"use client";

/**
 * "Continue on another computer": pick an agent on another computer, see exactly which files would be pushed, confirm, and follow the chat there.
 *
 * - Nothing is pushed before the click on "Push and continue", which names the token of the list on screen. The list is copied into component state and the
 *   query is dropped from the cache and cleared in the backend at once, as a move's is (`../move/move-dialog.tsx`); once confirmed only counts remain.
 * - A target whose folder is another repository cannot take the files, and one that refuses them can still take the chat: "Continue without the files" is
 *   the ordinary switch, which leaves the work where it is.
 * - How a confirmed handoff goes is read from its row, by this dialog's own request id. Closing the dialog stops nothing.
 */

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { useUnlockProof } from "@neore/client-runtime";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { CaretRightIcon, CircleNotchIcon } from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC, ReactNode, RefObject } from "react";
import { useEffect, useRef, useState } from "react";

import { getLocalizedError } from "@/features/auth/lib/utilities";
import { switchRefusalText } from "@/features/chat/host/switch-refusal";
import { worktreeReasonText } from "@/features/chat/host/worktree-reasons";
import FileList from "@/features/chat/move/file-list";
import { moreOf, splitRows, sumOf } from "@/features/chat/move/move-plan";
import { useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";

import useHandoffCopy from "./handoff-copy";
import type { HandoffReason, HandoffRow, HandoffTarget, ShownHandoffPlan } from "./handoff-plan";
import { canAskAgain, handoffPlanOf, handoffReasonOf, handoffStageOf, handoffTargetsOf } from "./handoff-plan";

/** How many files the list names before "Show all". */
const FIRST_FILES = 8;

const Files: FC<{ label: string; rows: ReadonlyArray<HandoffRow> }> = ({ label, rows }) => {
    const copy = useHandoffCopy();

    return (
        <FileList
            changeText={copy.change}
            files={rows.map(({ change, fate, path, why }) => {
                return { change, fate, path, reason: copy.why(why) };
            })}
            label={label}
        />
    );
};

const Working: FC<{ children: string; hint?: string; onClose: () => void }> = ({ children, hint, onClose }) => {
    const { t } = useLingui();

    return (
        <>
            <DialogPanel className="space-y-2">
                <p aria-live="polite" className="flex items-start gap-2 text-sm" role="status">
                    <CircleNotchIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 animate-spin motion-reduce:animate-none" />
                    {children}
                </p>
                {hint !== undefined && <p className="text-muted-foreground text-sm">{hint}</p>}
            </DialogPanel>
            <DialogFooter>
                <Button onClick={onClose} type="button" variant="outline">
                    {t`Close`}
                </Button>
            </DialogFooter>
        </>
    );
};

const Told: FC<{ actions?: ReactNode; alert?: boolean; children: ReactNode; onClose: () => void }> = ({ actions, alert = false, children, onClose }) => {
    const { t } = useLingui();

    return (
        <>
            <DialogPanel>
                <div className="space-y-2 text-sm" role={alert ? "alert" : "status"}>
                    {children}
                </div>
            </DialogPanel>
            <DialogFooter>
                <Button onClick={onClose} type="button" variant="outline">
                    {t`Close`}
                </Button>
                {actions}
            </DialogFooter>
        </>
    );
};

interface PlanProps {
    computer: string;
    onClose: () => void;
    onConfirm: () => void;
    plan: ShownHandoffPlan;
    withoutFiles: ReactNode;
}

/** What the person decides on: what a push means, what stays and why, then every file that goes. */
const PlanList: FC<PlanProps> = ({ computer, onClose, onConfirm, plan, withoutFiles }) => {
    const { t } = useLingui();
    const copy = useHandoffCopy();
    const [showAll, setShowAll] = useState(false);
    const { copied, stays } = splitRows(plan.rows);
    const ignored = stays.filter((row) => row.why === "ignored");
    const matters = stays.filter((row) => row.why !== "ignored");
    const files = sumOf(plan.totals.copied);
    const { commits, unnamed } = plan;
    const unlistedStays = moreOf(sumOf(plan.totals.stays), stays.length, unnamed) + unnamed;
    const visible = showAll ? copied : copied.slice(0, FIRST_FILES);
    const named = copied.length;
    const carried = copy.carried(files, commits);
    const isEmpty = files === 0 && commits === 0;

    return (
        <>
            <DialogPanel className="ph-no-capture space-y-4">
                {isEmpty ? (
                    <p className="text-sm">{copy.reason("nothing_to_carry")}</p>
                ) : (
                    <>
                        <p className="text-sm">{t`${carried} will be pushed to a new branch on your repository's remote, with your own git sign-in, and checked out on ${computer}.`}</p>
                        <ul aria-label={t`What to know before you push`} className="list-disc space-y-1 ps-5 text-sm">
                            <li>{t`Everyone who can read the repository can read the branch. It stays until you delete it.`}</li>
                            <li>{t`No git hooks run, so your own checks and secret scanners do not see this push.`}</li>
                            <li>{t`The branch can start builds, previews or notifications on the remote.`}</li>
                            <li>{t`Files that look like they hold a secret stay here, but the check can miss one. Look through the list.`}</li>
                            <li>{t`The folder on this computer stays as it is.`}</li>
                            <li>{t`From then on, the agent's requests can be allowed only on ${computer}, not from the web or the phone.`}</li>
                        </ul>
                    </>
                )}
                {(matters.length > 0 || unlistedStays > 0) && (
                    <div>
                        <p className="mb-1 text-sm font-medium">{copy.staysHeading(matters.length + unlistedStays)}</p>
                        <Files label={t`Items that stay on this computer`} rows={matters} />
                        {unlistedStays > 0 && <p className="text-muted-foreground py-1.5 text-sm">{copy.more(unlistedStays)}</p>}
                    </div>
                )}
                {files > 0 && (
                    <div>
                        <p className="mb-1 text-sm font-medium">{t`Files that are pushed`}</p>
                        <Files label={t`Files that are pushed`} rows={visible} />
                        {(showAll || named <= FIRST_FILES) && moreOf(files, named) > 0 && (
                            <p className="text-muted-foreground py-1.5 text-sm">{copy.more(moreOf(files, named))}</p>
                        )}
                        {!showAll && named > FIRST_FILES && (
                            <Button
                                onClick={() => {
                                    setShowAll(true);
                                }}
                                size="sm"
                                type="button"
                                variant="ghost"
                            >
                                {t`Show all ${named}`}
                            </Button>
                        )}
                    </div>
                )}
                {ignored.length > 0 && (
                    <Collapsible>
                        <CollapsibleTrigger className="group text-muted-foreground hover:text-foreground flex w-full items-center gap-1.5 text-start text-sm">
                            <CaretRightIcon
                                aria-hidden="true"
                                className="size-4 shrink-0 transition-transform group-data-[panel-open]:rotate-90 rtl:-scale-x-100"
                            />
                            {copy.ignoredHeading(ignored.length)}
                        </CollapsibleTrigger>
                        <CollapsibleContent>
                            <Files label={t`Ignored items that stay on this computer`} rows={ignored} />
                        </CollapsibleContent>
                    </Collapsible>
                )}
            </DialogPanel>
            <DialogFooter>
                <Button onClick={onClose} type="button" variant="outline">
                    {t`Cancel`}
                </Button>
                {withoutFiles}
                {!isEmpty && (
                    <Button onClick={onConfirm} type="button">
                        {t`Push and continue`}
                    </Button>
                )}
            </DialogFooter>
        </>
    );
};

const targetIds = (target: HandoffTarget) => {
    return { agentKey: target.agentKey, folderId: target.folderId, hostId: target.deviceId as Id<"devices"> };
};

interface TargetProps {
    onClose: () => void;
    onRetry: () => void;
    target: HandoffTarget;
    threadId: string;
}

/** The files' part for one target: the list, the confirmation, and how it goes. A new attempt remounts it, so it gets a new list and a new request id. */
const TargetBody: FC<TargetProps> = ({ onClose, onRetry, target, threadId }) => {
    const { i18n, t } = useLingui();
    const copy = useHandoffCopy();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const unlockProof = useUnlockProof(threadId);
    const id = threadId as Id<"threads">;
    const { computer, sameRepository } = target;
    const [requestId] = useState(() => crypto.randomUUID());
    const [clickId] = useState(() => crypto.randomUUID());
    const requested = useRef(false);
    const confirmed = useRef(false);
    const forgotten = useRef(false);
    const [planCallId, setPlanCallId] = useState<string | undefined>();
    const [plan, setPlan] = useState<ShownHandoffPlan | undefined>();
    const [taken, setTaken] = useState(false);
    const [sent, setSent] = useState(false);
    const [refusal, setRefusal] = useState<HandoffReason | undefined>(sameRepository ? undefined : "different_repository");
    const [failure, setFailure] = useState<string | undefined>();
    const onError = (error: Error) => {
        setFailure(switchRefusalText(error, i18n) ?? getLocalizedError({ error, t }));
    };

    const { mutate: requestPlan } = useMutation({
        ...useLunoraActionOptions(api.acp.handoff.planHandoffWork),
        onError,
        onSuccess: (result) => {
            if ("callId" in result) {
                setPlanCallId(result.callId);

                return;
            }

            setRefusal(handoffReasonOf(result.reason));
        },
    });
    // An action is never queued for a reconnect, and offline it fails at once: a push the person did not see go out must not run later.
    const { mutate: applyWork } = useMutation({
        ...useLunoraActionOptions(api.acp.handoff.applyHandoffWork),
        networkMode: "always",
        onError: (error) => {
            setSent(false);
            onError(error);
        },
        onSuccess: (result) => {
            if ("started" in result) {
                return;
            }

            setSent(false);
            setRefusal(handoffReasonOf(result.reason));
        },
    });
    const { mutate: acknowledge } = useMutation(crpc.acp.handoff.acknowledgeHandoffPlan.mutationOptions());
    const switching = useMutation({ ...useLunoraActionOptions(api.chat.agent_switch.switchThreadAgent), onError, onSuccess: onClose });

    useEffect(() => {
        if (requested.current || !sameRepository) {
            return;
        }

        requested.current = true;
        requestPlan({ target: targetIds(target), threadId: id });
    }, [id, requestPlan, sameRepository, target]);

    const planRead = useQuery(
        crpc.acp.handoff.getHandoffPlan.queryOptions(planCallId !== undefined && !taken ? { callId: planCallId, threadId: id } : skipToken),
    );
    const outcome = handoffPlanOf(planRead.data);

    // The list is taken into state the moment it arrives, and the query's own copy is dropped and cleared in the backend right after.
    useEffect(() => {
        if (taken || outcome.kind !== "list") {
            return;
        }

        setTaken(true);
        setPlan(outcome.plan);
    }, [outcome, taken]);

    // Also when the dialog closes on a list that was never shown.
    useEffect(() => {
        if (planCallId === undefined) {
            return undefined;
        }

        const forget = () => {
            if (forgotten.current) {
                return;
            }

            forgotten.current = true;
            queryClient.removeQueries({ queryKey: crpc.acp.handoff.getHandoffPlan.queryKey({ callId: planCallId, threadId: id }) });
            acknowledge({ callId: planCallId, threadId: id });
        };

        if (taken) {
            forget();
        }

        return forget;
        // eslint-disable-next-line react-hooks/exhaustive-deps -- one list per call id: `forget` is rebuilt each render and reads only stable values (the query client, `crpc`, the mutation's `mutate`, the thread id)
    }, [planCallId, taken]);

    const workRead = useQuery(crpc.acp.handoff.getHandoffWork.queryOptions(sent ? { threadId: id } : skipToken));
    const sessionRead = useQuery(crpc.acp.functions.getHostSession.queryOptions(sent ? { threadId: id } : skipToken));

    const withoutFiles = (
        <Button
            disabled={switching.isPending}
            onClick={() => {
                switching.mutate({ clientId: clickId, target: { ...targetIds(target), kind: "host" }, threadId: id, ...(unlockProof && { unlockProof }) });
            }}
            type="button"
            variant="outline"
        >
            {t`Continue without the files`}
        </Button>
    );
    const again = (label: string) => (
        <Button onClick={onRetry} type="button">
            {label}
        </Button>
    );

    if (failure !== undefined) {
        return (
            <Told actions={again(t`Try again`)} alert onClose={onClose}>
                <p>{failure}</p>
            </Told>
        );
    }

    const refused = (reason: HandoffReason, label: string) => (
        <Told
            actions={
                <>
                    {withoutFiles}
                    {canAskAgain(reason) && again(label)}
                </>
            }
            alert
            onClose={onClose}
        >
            <p>{copy.reason(reason)}</p>
        </Told>
    );

    if (refusal !== undefined) {
        return refused(refusal, refusal === "changed_since" ? t`Read the list again` : t`Try again`);
    }

    if (sent) {
        const stage = handoffStageOf(workRead.data, sessionRead.data, { deviceId: target.deviceId, requestId });
        const hint = t`You can close this. Closing it does not stop it.`;

        switch (stage.kind) {
            case "done": {
                return (
                    <Told onClose={onClose}>
                        <p>{t`This chat now runs on ${computer}, in a worktree with your files. The branch stays on the remote until you delete it, from the chat's header.`}</p>
                    </Told>
                );
            }
            case "failed": {
                return (
                    <Told actions={canAskAgain(stage.reason) ? again(t`Try again`) : undefined} alert onClose={onClose}>
                        <p>{copy.reason(stage.reason)}</p>
                        {stage.saved === "yes" && <p>{t`Your files are on a branch on the remote all the same. You can delete it from the chat's header.`}</p>}
                        {stage.saved === "maybe" && <p>{t`Your files may be on a branch on the remote. You can delete it from the chat's header.`}</p>}
                    </Told>
                );
            }
            case "starting": {
                return (
                    <Working hint={hint} onClose={onClose}>{t`Your files are saved. Waiting for the agent on ${computer} to fetch them and start…`}</Working>
                );
            }
            case "unopened": {
                return (
                    <Told alert onClose={onClose}>
                        <p>{t`The agent on ${computer} did not start. Your files are safe on the branch, and your next message tries again.`}</p>
                        {sessionRead.data?.worktree?.state === "failed" && <p>{worktreeReasonText(i18n, sessionRead.data.worktree.reason)}</p>}
                    </Told>
                );
            }
            default: {
                return <Working hint={hint} onClose={onClose}>{t`Saving your files to the remote…`}</Working>;
            }
        }
    }

    if (plan) {
        return (
            <PlanList
                computer={computer}
                onClose={onClose}
                onConfirm={() => {
                    if (confirmed.current) {
                        return;
                    }

                    confirmed.current = true;
                    setSent(true);
                    applyWork({ requestId, target: targetIds(target), threadId: id, token: plan.token });
                    // The paths are not needed any more.
                    setPlan(undefined);
                }}
                plan={plan}
                withoutFiles={withoutFiles}
            />
        );
    }

    if (outcome.kind === "failed") {
        return refused(outcome.reason, t`Try again`);
    }

    if (planRead.isError || outcome.kind === "cleared") {
        return (
            <Told actions={again(t`Read the list again`)} alert onClose={onClose}>
                <p>{t`The list is not available any more. Read it again.`}</p>
            </Told>
        );
    }

    return <Working onClose={onClose}>{t`Reading the folder on your computer…`}</Working>;
};

const targetKeyOf = (target: HandoffTarget): string => `${target.deviceId}:${target.agentKey}:${target.folderId}`;

/** The agents of the person's other computers, those with the same repository first and marked. */
const TargetList: FC<{ onPick: (target: HandoffTarget) => void; targets: ReadonlyArray<HandoffTarget> }> = ({ onPick, targets }) => {
    const { t } = useLingui();

    if (targets.length === 0) {
        return <p className="text-muted-foreground text-sm">{t`None of your other computers is online with an agent. Open Neore on one, then try again.`}</p>;
    }

    return (
        <ul aria-label={t`Agents on your other computers`} className="space-y-2">
            {targets.map((target) => {
                const { agentLabel, computer, folderLabel, sameRepository } = target;

                return (
                    <li key={targetKeyOf(target)}>
                        <Button
                            className="h-auto min-h-11 w-full justify-between gap-3 whitespace-normal"
                            onClick={() => onPick(target)}
                            type="button"
                            variant="outline"
                        >
                            <span className="min-w-0 text-start break-words">{t`${agentLabel} in ${folderLabel} on ${computer}`}</span>
                            {sameRepository ? (
                                <Badge className="shrink-0" variant="secondary">{t`Same repository`}</Badge>
                            ) : (
                                <span className="text-muted-foreground shrink-0 text-xs">{t`Without the files`}</span>
                            )}
                        </Button>
                    </li>
                );
            })}
        </ul>
    );
};

interface HandoffDialogProps {
    /** Where focus goes when the dialog closes: a ref object, as the phone's drawer takes nothing else. */
    finalFocus?: RefObject<HTMLElement | null>;
    /** A target the person already picked elsewhere (the usage-limit offer): the dialog opens on its files. */
    initialTarget?: HandoffTarget;
    onOpenChange: (open: boolean) => void;
    open: boolean;
    threadId: string;
}

const HandoffBody: FC<{ initialTarget: HandoffTarget | undefined; onClose: () => void; threadId: string }> = ({ initialTarget, onClose, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const [now] = useState(() => Date.now());
    const [target, setTarget] = useState(initialTarget);
    const [attempt, setAttempt] = useState(0);
    const { data: devices } = useQuery(crpc.devices.functions.listDevices.queryOptions(target === undefined ? {} : skipToken));
    const { data: session } = useQuery(crpc.acp.functions.getHostSession.queryOptions(target === undefined ? { threadId } : skipToken));

    if (target !== undefined) {
        return <TargetBody key={attempt} onClose={onClose} onRetry={() => setAttempt((current) => current + 1)} target={target} threadId={threadId} />;
    }

    if (devices === undefined || session === undefined) {
        return <Working onClose={onClose}>{t`Looking for your other computers…`}</Working>;
    }

    return (
        <>
            <DialogPanel>
                <TargetList onPick={setTarget} targets={handoffTargetsOf(devices, session, now)} />
            </DialogPanel>
            <DialogFooter>
                <Button onClick={onClose} type="button" variant="outline">
                    {t`Cancel`}
                </Button>
            </DialogFooter>
        </>
    );
};

const HandoffDialog: FC<HandoffDialogProps> = ({ finalFocus, initialTarget, onOpenChange, open, threadId }) => {
    const { t } = useLingui();

    return (
        <Dialog onOpenChange={onOpenChange} open={open}>
            <DialogContent finalFocus={finalFocus}>
                <DialogHeader>
                    <DialogTitle>{t`Continue on another computer`}</DialogTitle>
                    <DialogDescription>{t`This chat goes on with an agent on another computer of yours, in a git worktree of its own with the work you have in progress.`}</DialogDescription>
                </DialogHeader>
                {open && <HandoffBody initialTarget={initialTarget} onClose={() => onOpenChange(false)} threadId={threadId} />}
            </DialogContent>
        </Dialog>
    );
};

export default HandoffDialog;
