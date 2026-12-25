"use client";

/**
 * "Move to its own worktree" on a coding thread: the dialog that lists the files that go along, and asks the computer to make the worktree.
 *
 * - The plan (`planHostMove`) is read with `getMovePlan` and cleared with `acknowledgeMovePlan` once the list is on screen. The list is copied
 *   into component state and the query is dropped from the cache, so no path stays in the cache, storage, a URL or analytics. Once Move is
 *   pressed even the state's paths are dropped: only counts remain.
 * - Move is one call per list: `requestId` is made once per list, so two quick clicks are one move. "Try again" starts a new attempt (a new
 *   plan, a new list, a new id). The call is never queued for a later reconnect (`onlineOnly`): a move the person did not see go out must not run later.
 * - After the call is accepted, how the move stands is read from the session (`moveStageOf`): the marker while it lasts, then the session itself
 *   (a worktree, and past `starting`). A finished move, and a failure the session itself reported, are kept once seen; "nothing happened" is
 *   only what the grace says, and a later read still corrects it. The grace is judged on a one-shot read (a live read answers from the socket's
 *   last push), and starts again when a tab that slept or a connection that dropped comes back. Closing the dialog does not stop the move;
 *   opening it while a move runs shows its progress.
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRightIcon, Loader2Icon } from "lucide-react";
import type { FC, RefObject } from "react";
import { useEffect, useRef, useState } from "react";

import { getLocalizedError } from "@/features/auth/lib/utilities";
import { useCRPC } from "@/lib/lunora/crpc";

import useMoveCopy from "./move-copy";
import type { MoveReason, MoveRow, MoveStage, ShownMovePlan } from "./move-plan";
import { canTryAgain, isMoving, moreOf, moveStageOf, planOutcomeOf, reasonOf, sessionFactsOf, splitPath, splitRows, sumOf } from "./move-plan";

/** How many changes the list names before "Show all". */
const FIRST_CHANGES = 8;

/** How long the session may trail an accepted move before "nothing happened" is said (the live read can be a moment behind). */
const MOVE_GRACE_MS = 6000;

/** A timer that fires this much later than due means the tab slept: the read is stale, so the grace starts again. */
const SLEPT_AFTER_MS = 2000;

const RowItem: FC<{ row: MoveRow }> = ({ row }) => {
    const copy = useMoveCopy();
    const { dir, name } = splitPath(row.path);
    const why = copy.why(row.why);

    return (
        <li className="flex items-baseline gap-3 py-1.5">
            <span className="text-muted-foreground w-16 shrink-0 text-xs">{copy.change(row.change)}</span>
            <div className="min-w-0 flex-1">
                <span className="block font-mono text-sm break-all" dir="ltr">
                    <span className="text-muted-foreground">{dir}</span>
                    <span className="font-medium">{name}</span>
                </span>
                {why !== undefined && <span className="text-muted-foreground block text-xs">{why}</span>}
            </div>
        </li>
    );
};

const FileList: FC<{ label: string; rows: MoveRow[] }> = ({ label, rows }) => (
    <ul aria-label={label} className="divide-border divide-y">
        {rows.map((row) => (
            <RowItem key={`${row.fate}:${row.path}`} row={row} />
        ))}
    </ul>
);

const MoreLine: FC<{ count: number }> = ({ count }) => {
    const copy = useMoveCopy();

    return count > 0 ? <p className="text-muted-foreground py-1.5 text-sm">{copy.more(count)}</p> : null;
};

interface ListProps {
    onClose: () => void;
    onMove: () => void;
    remoteAllowEnds: boolean;
    shown: ShownMovePlan;
}

/** The list a person decides on: what happens first, what stays and matters, the changes, then the ignored items closed. */
const PlanList: FC<ListProps> = ({ onClose, onMove, remoteAllowEnds, shown }) => {
    const { t } = useLingui();
    const copy = useMoveCopy();
    const [showAll, setShowAll] = useState(false);
    const { copied, stays } = splitRows(shown.rows);
    const ignored = stays.filter((row) => row.why === "ignored");
    // Everything else that stays may matter: a credential, a hidden edit, a submodule, a nested repository, a link or a pipe.
    const matters = stays.filter((row) => row.why !== "ignored");
    const total = sumOf(shown.totals.copied);
    // The headings count what is listed (and the names that cannot be shown); the rest has its own line, as it cannot be told apart.
    const unlisted = moreOf(sumOf(shown.totals.stays), stays.length, shown.unnamed);
    const mattersCount = matters.length + shown.unnamed;
    const visible = showAll ? copied : copied.slice(0, FIRST_CHANGES);
    // What "Show all" reveals: the changes named. A computer that names fewer than the total says so under them.
    const changes = copied.length;

    return (
        <>
            <DialogPanel className="ph-no-capture space-y-4">
                <ul aria-label={t`What happens when this chat moves`} className="list-disc space-y-1 ps-5 text-sm">
                    <li>{t`The agent starts a new session with a summary of this chat.`}</li>
                    {remoteAllowEnds && <li>{t`From then on, its requests can be allowed only on your computer, not from the web or the phone.`}</li>}
                    {shown.terminals > 0 && <li>{copy.runningCommands(shown.terminals)}</li>}
                    {shown.hooks && <li>{t`File-event hooks stay off in the worktree until you approve them in the desktop app on your computer.`}</li>}
                </ul>
                {mattersCount > 0 && (
                    <div>
                        <p className="mb-1 text-sm font-medium">{copy.staysHeading(mattersCount)}</p>
                        <FileList label={t`Items that stay in the project folder`} rows={matters} />
                        {shown.unnamed > 0 && <p className="text-muted-foreground py-1.5 text-sm">{copy.unnamed(shown.unnamed)}</p>}
                    </div>
                )}
                {unlisted > 0 && <p className="text-muted-foreground text-sm">{copy.unlisted(unlisted)}</p>}
                {total === 0 ? (
                    <p className="text-sm">{t`The worktree starts from your last commit.`}</p>
                ) : (
                    <div>
                        <p className="text-sm font-medium">{copy.changesHeading(total)}</p>
                        <p className="text-muted-foreground mb-1 text-sm">{t`Your project folder stays as it is.`}</p>
                        <FileList label={t`Changes carried over to the worktree`} rows={visible} />
                        {(showAll || copied.length <= FIRST_CHANGES) && <MoreLine count={moreOf(total, copied.length)} />}
                        {!showAll && copied.length > FIRST_CHANGES && (
                            <Button
                                onClick={() => {
                                    setShowAll(true);
                                }}
                                size="sm"
                                type="button"
                                variant="ghost"
                            >
                                {t`Show all ${changes}`}
                            </Button>
                        )}
                    </div>
                )}
                {ignored.length > 0 && (
                    <Collapsible>
                        <CollapsibleTrigger className="group text-muted-foreground hover:text-foreground flex w-full items-center gap-1.5 text-start text-sm">
                            <ChevronRightIcon
                                aria-hidden="true"
                                className="size-4 shrink-0 transition-transform group-data-[panel-open]:rotate-90 rtl:-scale-x-100"
                            />
                            {copy.ignoredHeading(ignored.length)}
                        </CollapsibleTrigger>
                        <CollapsibleContent>
                            <FileList label={t`Ignored items that stay in the project folder`} rows={ignored} />
                        </CollapsibleContent>
                    </Collapsible>
                )}
            </DialogPanel>
            <DialogFooter>
                <Button onClick={onClose} type="button" variant="outline">
                    {t`Cancel`}
                </Button>
                <DialogAction onClick={onMove} type="button">
                    {t`Move`}
                </DialogAction>
            </DialogFooter>
        </>
    );
};

interface BodyProps {
    onClose: () => void;
    onRetry: () => void;
    remoteAllowEnds: boolean;
    threadId: string;
}

/** Why a refusal was given, and by which call: a plan refused with `moving` while no move runs means an earlier list is still open. */
interface Refusal {
    during: "apply" | "plan";
    reason: MoveReason;
}

/** A refusal in words: the plan's `moving` with no move running means an earlier list of this chat is still open. */
const refusalText = (copy: ReturnType<typeof useMoveCopy>, reason: MoveReason, during: Refusal["during"], movingNow: boolean): string =>
    reason === "moving" && during === "plan" && !movingNow ? copy.planStillOpen : copy.reason(reason);

const MoveBody: FC<BodyProps> = ({ onClose, onRetry, remoteAllowEnds: remoteAllowEndsAtOpen, threadId }) => {
    const { t } = useLingui();
    const copy = useMoveCopy();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const typedThreadId = threadId as Id<"threads">;
    const requested = useRef(false);
    const acknowledged = useRef(false);
    const applyGuard = useRef(false);
    // One request id per list: two clicks on Move are one move. A new attempt remounts this body, so it gets a new id.
    const [requestId] = useState(() => crypto.randomUUID());
    // What the answer said when the list was read: it does not change under the person while they decide.
    const [remoteAllowEnds] = useState(remoteAllowEndsAtOpen);
    const [planCallId, setPlanCallId] = useState<string | undefined>();
    const [shown, setShown] = useState<ShownMovePlan | undefined>();
    const [taken, setTaken] = useState(false);
    const [copiedCount, setCopiedCount] = useState(0);
    const [sent, setSent] = useState(false);
    const [started, setStarted] = useState(false);
    // A move that was already under way when the dialog opened: its progress is shown, no list is asked for.
    const [watching, setWatching] = useState(false);
    const [failedAtApply, setFailedAtApply] = useState(false);
    const [sawActive, setSawActive] = useState(false);
    const [graceOver, setGraceOver] = useState(false);
    const [resumes, setResumes] = useState(0);
    const [latched, setLatched] = useState<MoveStage | undefined>();
    const [refusal, setRefusal] = useState<Refusal | undefined>();
    const [failure, setFailure] = useState<string | undefined>();

    const sessionRead = useQuery(crpc.acp.functions.getHostSession.queryOptions({ threadId: typedThreadId }));
    const facts = sessionFactsOf(sessionRead.data);
    // A one-shot read of the same session for a verdict: the live read above answers from the socket's last push, which a dropped socket leaves stale.
    // The answer lands in the same cache entry, so what the dialog shows follows it.
    const readSessionNow = () =>
        queryClient.fetchQuery({ ...crpc.acp.functions.getHostSession.queryOptions({ threadId: typedThreadId }, { live: false }), staleTime: 0 });

    // The callbacks are the mutations' own, not `mutate`'s: those do not run once this component has unmounted.
    const { mutate: requestPlan } = useMutation({
        ...crpc.acp.move.planHostMove.mutationOptions(),
        onError: (error) => {
            setFailure(getLocalizedError({ error, t }));
        },
        onSuccess: (result) => {
            if ("callId" in result) {
                setPlanCallId(result.callId);

                return;
            }

            setRefusal({ during: "plan", reason: reasonOf(result.reason) });
        },
    });
    // Never queued for a reconnect: a move the person did not see go out must not run later. `networkMode: "always"` keeps TanStack from pausing it first.
    const { mutate: applyMove } = useMutation({
        ...crpc.acp.move.applyHostMove.mutationOptions(undefined, { onlineOnly: true }),
        networkMode: "always",
        onError: (error) => {
            applyGuard.current = false;
            setSent(false);
            setFailure(getLocalizedError({ error, t }));
        },
        onSuccess: (result) => {
            if ("started" in result) {
                setStarted(true);

                return;
            }

            setRefusal({ during: "apply", reason: reasonOf(result.reason) });
        },
    });
    const { mutate: acknowledgePlan } = useMutation(crpc.acp.move.acknowledgeMovePlan.mutationOptions());

    // The plan is asked for once the session has been read: a move already under way is shown instead.
    const sessionSettled = sessionRead.isSuccess || sessionRead.isError;
    const movingNow = isMoving(facts?.move);

    useEffect(() => {
        if (requested.current || !sessionSettled) {
            return;
        }

        requested.current = true;

        if (movingNow) {
            setWatching(true);

            return;
        }

        requestPlan({ threadId: typedThreadId });
    }, [movingNow, requestPlan, sessionSettled, typedThreadId]);

    const planRead = useQuery(
        crpc.acp.move.getMovePlan.queryOptions(planCallId !== undefined && !taken ? { callId: planCallId, threadId: typedThreadId } : skipToken),
    );
    const planOutcome = planOutcomeOf(planRead.data);

    // The list is taken into state the moment it arrives; the query's own copy is dropped right after (below).
    useEffect(() => {
        if (taken || planOutcome.kind !== "list") {
            return;
        }

        setTaken(true);
        setShown(planOutcome.plan);
    }, [planOutcome, taken]);

    useEffect(() => {
        if (!taken || planCallId === undefined || acknowledged.current) {
            return;
        }

        acknowledged.current = true;
        acknowledgePlan({ callId: planCallId, threadId: typedThreadId });
        queryClient.removeQueries({ queryKey: crpc.acp.move.getMovePlan.queryKey({ callId: planCallId, threadId: typedThreadId }) });
    }, [acknowledgePlan, crpc, planCallId, queryClient, taken, typedThreadId]);

    // Closed after the plan was asked for: the list is cleared even if it was never shown, and no read of it is kept. A dialog closed before the
    // call answered holds no id yet and clears nothing here; the backend blanks such a list itself after ten minutes.
    const ids = useRef<string | undefined>(undefined);

    useEffect(() => {
        ids.current = planCallId;
    }, [planCallId]);

    useEffect(
        () => () => {
            const planned = ids.current;

            if (planned === undefined) {
                return;
            }

            queryClient.removeQueries({ queryKey: crpc.acp.move.getMovePlan.queryKey({ callId: planned, threadId: typedThreadId }) });

            if (!acknowledged.current) {
                acknowledged.current = true;
                acknowledgePlan({ callId: planned, threadId: typedThreadId });
            }
        },
        // The cleanup reads the latest id through the ref; it runs once, on unmount.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [],
    );

    const inProgress = started || watching;
    // The call is on its way (set with the click, so no frame shows the list read again): the copying state, with nothing to cancel.
    const applying = sent && !started && failure === undefined && refusal === undefined;

    // A call that failed without an answer may still have started the move: when the session shows it, its progress is what is told.
    useEffect(() => {
        if (failure !== undefined && movingNow && !inProgress) {
            setWatching(true);
        }
    }, [failure, inProgress, movingNow]);

    // A failure marker left by an earlier move is not this move's, until this one has been seen working.
    useEffect(() => {
        if (inProgress && movingNow) {
            setSawActive(true);
        }
    }, [inProgress, movingNow]);

    // The session may trail an accepted call: "nothing happened" is said only after a grace, and the session is read again first. A timer that
    // fires late means the tab slept (its read is stale), and a returning tab or connection starts the grace again with a fresh read.
    useEffect(() => {
        const due = Date.now() + MOVE_GRACE_MS;
        const timer = started
            ? setTimeout(() => {
                  if (Date.now() - due > SLEPT_AFTER_MS) {
                      setResumes((count) => count + 1);

                      return;
                  }

                  // A read that failed says nothing either way: the verdict is made on what the session last showed.
                  void readSessionNow()
                      .catch(() => undefined)
                      .then(() => setGraceOver(true));
              }, MOVE_GRACE_MS)
            : undefined;

        return () => {
            clearTimeout(timer);
        };
        // `readSessionNow` is rebuilt each render and reads only stable values.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [resumes, started]);

    useEffect(() => {
        const resume = () => {
            if (!inProgress || document.visibilityState === "hidden") {
                return;
            }

            setGraceOver(false);
            setResumes((count) => count + 1);
            void readSessionNow().catch(() => undefined);
        };

        document.addEventListener("visibilitychange", resume);
        globalThis.addEventListener("online", resume);

        return () => {
            document.removeEventListener("visibilitychange", resume);
            globalThis.removeEventListener("online", resume);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [inProgress]);

    const stage = moveStageOf({ facts, graceOver: graceOver || watching, staleFailure: failedAtApply && !sawActive && !graceOver });

    // How it ended, once seen, stays: a marker cleared elsewhere, or a later end of the session, does not change what was told.
    useEffect(() => {
        if (inProgress && latched === undefined && (stage.kind === "done" || (stage.kind === "failed" && stage.final))) {
            setLatched(stage);
        }
    }, [inProgress, latched, stage]);

    const handleMove = () => {
        if (!shown || applyGuard.current) {
            return;
        }

        applyGuard.current = true;
        setSent(true);
        setCopiedCount(sumOf(shown.totals.copied));
        setFailedAtApply(facts?.move?.state === "failed");
        applyMove({ requestId, threadId: typedThreadId, token: shown.token });
        // The paths are not needed any more: only counts are read from here on.
        setShown(undefined);
    };

    const closeButton = (
        <Button onClick={onClose} type="button" variant="outline">
            {t`Close`}
        </Button>
    );

    const message = (text: string, action?: { label: string; onClick: () => void }) => (
        <>
            <DialogPanel>
                <p className="text-sm" role="alert">
                    {text}
                </p>
            </DialogPanel>
            <DialogFooter>
                {closeButton}
                {action !== undefined && (
                    <DialogAction onClick={action.onClick} type="button">
                        {action.label}
                    </DialogAction>
                )}
            </DialogFooter>
        </>
    );

    const copying = copiedCount > 0 ? copy.copying(copiedCount) : t`Making the new worktree…`;

    const working = (text: string) => (
        <>
            <DialogPanel className="space-y-2">
                <p aria-live="polite" className="flex items-start gap-2 text-sm" role="status">
                    <Loader2Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 animate-spin motion-reduce:animate-none" />
                    {text}
                </p>
                <p className="text-muted-foreground text-sm">{t`You can close this. Closing it does not stop the move.`}</p>
            </DialogPanel>
            <DialogFooter>{closeButton}</DialogFooter>
        </>
    );

    const retryAction = (reason: MoveReason) => {
        if (reason === "changed_since") {
            return { label: t`Read the list again`, onClick: onRetry };
        }

        return canTryAgain(reason) ? { label: t`Try again`, onClick: onRetry } : undefined;
    };

    if (inProgress) {
        const shownStage = latched ?? stage;

        if (shownStage.kind === "failed") {
            return message(copy.failedLine(shownStage.reason, shownStage.branch), retryAction(shownStage.reason));
        }

        if (shownStage.kind === "done") {
            return (
                <>
                    <DialogPanel>
                        <p className="text-sm" role="status">
                            {t`This chat now works in its own worktree.`}
                        </p>
                    </DialogPanel>
                    <DialogFooter>{closeButton}</DialogFooter>
                </>
            );
        }

        return working(shownStage.kind === "switching" ? t`The worktree is ready. Waiting for the agent to start in the worktree…` : copying);
    }

    // The call is on its way: the copying state, never "Reading…" (the list is already read, and nothing here could cancel the call).
    if (applying) {
        return working(copying);
    }

    if (failure !== undefined) {
        return message(failure, { label: t`Try again`, onClick: onRetry });
    }

    if (refusal !== undefined) {
        return message(refusalText(copy, refusal.reason, refusal.during, movingNow), retryAction(refusal.reason));
    }

    if (shown) {
        return <PlanList onClose={onClose} onMove={handleMove} remoteAllowEnds={remoteAllowEnds} shown={shown} />;
    }

    if (planRead.isError) {
        return message(t`The list is not available any more. Try again.`, { label: t`Try again`, onClick: onRetry });
    }

    if (planOutcome.kind === "failed") {
        return message(refusalText(copy, planOutcome.reason, "plan", movingNow), retryAction(planOutcome.reason));
    }

    if (planOutcome.kind === "cleared") {
        return message(t`The list is not available any more. Read it again.`, { label: t`Read the list again`, onClick: onRetry });
    }

    return (
        <>
            <DialogPanel>
                <p aria-live="polite" className="flex items-center gap-2 text-sm" role="status">
                    <Loader2Icon aria-hidden="true" className="size-4 shrink-0 animate-spin motion-reduce:animate-none" />
                    {t`Reading the folder on your computer…`}
                </p>
            </DialogPanel>
            <DialogFooter>
                <Button onClick={onClose} type="button" variant="outline">
                    {t`Cancel`}
                </Button>
            </DialogFooter>
        </>
    );
};

interface MoveDialogProps {
    /** Where focus goes when the dialog closes: a ref object, as the phone's drawer takes nothing else. */
    finalFocus?: RefObject<HTMLElement | null>;
    onOpenChange: (open: boolean) => void;
    open: boolean;
    /** Whether the move would newly end "Allow" from the web and the phone for this chat (`getMoveOption`). */
    remoteAllowEnds?: boolean;
    threadId: string;
}

const MoveDialog: FC<MoveDialogProps> = ({ finalFocus, onOpenChange, open, remoteAllowEnds = false, threadId }) => {
    const { t } = useLingui();
    // A new attempt remounts the body: a fresh plan, a fresh list, a fresh request id.
    const [attempt, setAttempt] = useState(0);

    return (
        <Dialog onOpenChange={onOpenChange} open={open}>
            <DialogContent finalFocus={finalFocus}>
                <DialogHeader>
                    <DialogTitle>{t`Move to its own worktree`}</DialogTitle>
                    <DialogDescription>{t`This chat continues in a separate git worktree of the same repository, on its own branch.`}</DialogDescription>
                </DialogHeader>
                {open && (
                    <MoveBody
                        key={attempt}
                        onClose={() => onOpenChange(false)}
                        onRetry={() => setAttempt((current) => current + 1)}
                        remoteAllowEnds={remoteAllowEnds}
                        threadId={threadId}
                    />
                )}
            </DialogContent>
        </Dialog>
    );
};

export default MoveDialog;
