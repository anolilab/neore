"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Label } from "@neore/ui/components/label";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { Textarea } from "@neore/ui/components/textarea";
import { ArrowCounterClockwiseIcon, ChatCircleIcon, CheckIcon, XIcon } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useId, useState } from "react";
import { toast } from "sonner";

import { formatScheduledMoment } from "@/features/chat/thread/follow-up-schedule";
import { useCRPC } from "@/lib/lunora/crpc";

import { useScheduleLabel } from "../hooks/use-schedule-label";
import { useSkipReasons } from "../hooks/use-skip-reasons";
import { useWaitLabel } from "../hooks/use-wait-label";
import type { BoardTask } from "../lib/task-board";
import { isRepeating, limitsAnything, NOTE_MAX, reviewReason, shownStatusOf, shownStatusOfRun } from "../lib/task-board";
import TaskCheckFirst from "./task-check-first";
import { RunChanges, TaskComputerDetails } from "./task-computer";
import TaskRunNotice from "./task-run-notice";
import TaskSchedulePaused from "./task-schedule-paused";
import TaskScopeSummary from "./task-scope-summary";
import TaskSkippedSlot from "./task-skipped-slot";
import { TaskStatusBadge, useTaskStatusLabels } from "./task-status";
import TaskUnavailableTools from "./task-unavailable-tools";

interface TaskDetailDialogProps {
    onClose: () => void;
    task: BoardTask | null;
}

const RUNS_SHOWN = 20;

const LazyCodingAgentRunView = lazy(() => import("@/features/coding-agents/components/coding-agent-run-view"));

/** The latest coding-agent run of a task assigned to one: its live log, diff and PR controls. */
const CodingAgentRunPanel = ({ task }: { task: BoardTask }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const headingId = useId();
    const { data: run } = useQuery(crpc.coding_agents.functions.getLatestRunForTask.queryOptions({ taskId: task._id }));

    return (
        <section aria-labelledby={headingId} className="space-y-2">
            <h3 className="text-sm font-medium" id={headingId}>
                {t`Latest coding agent run`}
            </h3>
            {run ? (
                <Suspense fallback={null}>
                    <LazyCodingAgentRunView className="my-0 max-w-none" run={run} />
                </Suspense>
            ) : (
                <p className="text-muted-foreground text-xs">{t`No coding agent run yet.`}</p>
            )}
        </section>
    );
};

const RUN_BADGE_VARIANT = {
    cancelled: "outline",
    error: "destructive",
    failed: "destructive",
    finished: "outline",
    passed: "secondary",
    running: "outline",
    skipped: "outline",
} as const;

const ReviewPanel = ({ task }: { task: BoardTask }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const noteId = useId();
    const [note, setNote] = useState("");
    const review = useMutation(crpc.tasks.functions.reviewTask.mutationOptions());
    // The same query `RunHistory` renders, so this shares its cache entry.
    const { data: runs } = useQuery(crpc.tasks.functions.getTaskRuns.queryOptions({ limit: RUNS_SHOWN, taskId: task._id }));

    const decide = (decision: "approve" | "reject" | "retry") => {
        review.mutate(
            { decision, note: decision === "retry" && note.trim() ? note.trim() : undefined, taskId: task._id },
            {
                onError: (error) => toast.error(error.message || t`Failed to submit the review`),
                onSuccess: () => {
                    setNote("");
                    const messages = { approve: t`Task approved`, reject: t`Task rejected`, retry: t`Task queued for another run` };

                    toast.success(messages[decision]);
                },
            },
        );
    };

    return (
        <section aria-labelledby={`${noteId}-heading`} className="border-warning/40 bg-warning/5 space-y-3 rounded-lg border p-3">
            <h3 className="text-sm font-medium" id={`${noteId}-heading`}>
                {t`Your review`}
            </h3>
            <p className="text-muted-foreground text-xs">
                {reviewReason(runs) === "unverified"
                    ? t`Verification could not run, so nobody has checked this result. Review the answer yourself: approve it as is, reject it, or send it back with a note.`
                    : t`The verifier did not pass this result after the allowed repair rounds. Approve it as is, reject it, or send it back with a note.`}
            </p>
            <div className="space-y-2">
                <Label htmlFor={noteId}>{t`Note for the next run (optional)`}</Label>
                <Textarea id={noteId} maxLength={NOTE_MAX} onChange={(event) => setNote(event.target.value)} value={note} />
            </div>
            <div className="flex flex-wrap gap-2">
                <Button disabled={review.isPending} onClick={() => decide("approve")} size="sm">
                    <CheckIcon aria-hidden />
                    {t`Approve`}
                </Button>
                <Button disabled={review.isPending} onClick={() => decide("retry")} size="sm" variant="outline">
                    <ArrowCounterClockwiseIcon aria-hidden />
                    {note.trim() ? t`Retry with note` : t`Retry`}
                </Button>
                <Button disabled={review.isPending} onClick={() => decide("reject")} size="sm" variant="destructive">
                    <XIcon aria-hidden />
                    {t`Reject`}
                </Button>
            </div>
        </section>
    );
};

const RunHistory = ({ task }: { task: BoardTask }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const headingId = useId();
    const skipReasons = useSkipReasons();
    const statusLabels = useTaskStatusLabels();
    const { data: runs, isLoading } = useQuery(crpc.tasks.functions.getTaskRuns.queryOptions({ limit: RUNS_SHOWN, taskId: task._id }));

    const originLabels = {
        dependency: t`started when its dependencies finished`,
        manual: t`started manually`,
        repair: t`repair round`,
        retry: t`retried after review`,
        schedule: t`started on schedule`,
    } as const;

    const runStatusLabels = {
        cancelled: t`Cancelled`,
        error: t`Error`,
        failed: t`Did not pass`,
        finished: statusLabels.finished,
        passed: t`Passed`,
        running: t`Running`,
        skipped: t`Skipped`,
    } as const;

    return (
        <section aria-labelledby={headingId} className="space-y-2">
            <h3 className="text-sm font-medium" id={headingId}>
                {t`Run history`}
            </h3>
            {isLoading && <p className="text-muted-foreground text-xs">{t`Loading runs…`}</p>}
            {!isLoading && (!runs || runs.length === 0) && <p className="text-muted-foreground text-xs">{t`This task has not run yet.`}</p>}
            {runs && runs.length > 0 && (
                <ol className="space-y-2">
                    {runs.map((run) => {
                        const started = i18n.date(new Date(run.startedAt), { dateStyle: "medium", timeStyle: "short" });
                        const attempt = run.round === 0 ? t`Attempt` : t`Repair ${run.round}`;
                        // A slot that passed was no attempt.
                        const label = run.skipped ? undefined : attempt;
                        const shown = shownStatusOfRun(run);
                        const counts = run.computer?.counts;

                        return (
                            <li className="border-border space-y-2 rounded-md border p-3 text-xs" key={run._id}>
                                <div className="flex flex-wrap items-center gap-2">
                                    {label !== undefined && <span className="font-medium">{label}</span>}
                                    {shown === undefined ? (
                                        <Badge variant={RUN_BADGE_VARIANT[run.status]}>{runStatusLabels[run.status]}</Badge>
                                    ) : (
                                        <TaskStatusBadge status={shown} />
                                    )}
                                    <span className="text-muted-foreground">
                                        <time dateTime={new Date(run.startedAt).toISOString()}>{started}</time>
                                        {run.skipped === null && ` · ${originLabels[run.origin]}`}
                                    </span>
                                    {run.threadId && (
                                        <Link
                                            className="text-primary-text ml-auto inline-flex items-center gap-1 hover:underline"
                                            params={{ threadId: run.threadId }}
                                            to="/chat/$threadId"
                                        >
                                            {t`Open run chat`}
                                            <ChatCircleIcon aria-hidden className="size-3" />
                                        </Link>
                                    )}
                                </div>
                                {run.skipped && (
                                    <p className="text-muted-foreground">
                                        {skipReasons[run.skipped.reason]}
                                        {run.skipped.count > 1 && (
                                            <>
                                                {" · "}
                                                <Plural one="# time in a row" other="# times in a row" value={run.skipped.count} />
                                            </>
                                        )}
                                    </p>
                                )}
                                {run.error && <p className={run.status === "cancelled" ? "text-muted-foreground" : "text-destructive"}>{run.error}</p>}
                                {counts && (shown === "finished" || counts.changed > 0) && <RunChanges counts={counts} />}
                                {run.unavailableTools && <TaskUnavailableTools {...run.unavailableTools} />}
                                {run.verdict && (
                                    <div className="space-y-1">
                                        <p className="font-medium">{run.verdict.pass ? t`Verifier: passed` : t`Verifier: not passed`}</p>
                                        <ul className="text-muted-foreground list-disc space-y-0.5 pl-4">
                                            {run.verdict.reasons.map((reason) => (
                                                <li key={reason}>{reason}</li>
                                            ))}
                                        </ul>
                                        {run.verdict.repairInstructions && (
                                            <p>
                                                <span className="font-medium">{t`Repair instructions:`}</span> {run.verdict.repairInstructions}
                                            </p>
                                        )}
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ol>
            )}
        </section>
    );
};

/** How long a task waits after each run, and when it starts next: known once its run is over, and nothing is left to decide. */
const TaskWaitAfterRun = ({ minutes, task }: { minutes: number; task: BoardTask }) => {
    const { i18n, t } = useLingui();
    const waitLabel = useWaitLabel();
    const next = task.nextRunAt === null ? undefined : i18n.date(new Date(task.nextRunAt), { dateStyle: "medium", timeStyle: "short" });
    const pending: Partial<Record<BoardTask["status"], string>> = {
        blocked: t`The next run starts when the tasks it waits on are done.`,
        needs_review: t`The wait starts when you decide on the result.`,
        queued: t`The wait starts when this run ends.`,
        running: t`The wait starts when this run ends.`,
    };
    const status = next === undefined ? pending[task.status] : t`Next run: ${next}`;

    return (
        <div>
            <dt className="text-xs font-medium">{t`Schedule`}</dt>
            <dd className="text-muted-foreground">
                {waitLabel(minutes)}
                {status && <span className="block">{status}</span>}
            </dd>
        </div>
    );
};

/** When a recurring task runs, in the zone its schedule is read in. */
const TaskSchedule = ({ cronExpression, task }: { cronExpression: string; task: BoardTask }) => {
    const { i18n, t } = useLingui();
    const scheduleLabel = useScheduleLabel();
    const moment = task.nextRunAt === null ? "" : formatScheduledMoment(task.nextRunAt, i18n.locale, task.timezone ?? "UTC");

    return (
        <div>
            <dt className="text-xs font-medium">{t`Schedule`}</dt>
            <dd className="text-muted-foreground">
                {scheduleLabel(cronExpression, task.timezone ?? undefined)}
                {task.timezoneMode === "follow" && ` · ${t`follows your time zone`}`}
                {task.nextRunAt !== null && <span className="block">{t`Next run: ${moment}`}</span>}
            </dd>
        </div>
    );
};

const TaskDetailDialog = ({ onClose, task }: TaskDetailDialogProps) => {
    const { t } = useLingui();
    // A task that is free again keeps why its last run was stopped, or why it could not start at all.
    const hasFailed = task?.status !== "todo";
    const freeLabel = task?.lastEnd?.how === "stopped" ? t`Last run` : t`Did not start`;

    return (
        <Dialog onOpenChange={(nextOpen) => !nextOpen && onClose()} open={task !== null}>
            {task && (
                <DialogContent className="max-w-2xl">
                    <DialogHeader>
                        <DialogTitle>{task.title}</DialogTitle>
                        <DialogDescription>{t`Task details, your review and the run history.`}</DialogDescription>
                        <div>
                            <TaskStatusBadge status={shownStatusOf(task)} />
                        </div>
                    </DialogHeader>
                    <DialogPanel className="max-h-[70vh] min-h-0 flex-1 overflow-y-auto">
                        <div className="space-y-5 text-sm">
                            {task.schedulePausedReason && (
                                <TaskSchedulePaused byPerson={task.schedulePausedByPerson} reason={task.schedulePausedReason} taskId={task._id} />
                            )}
                            {task.status === "needs_review" && <ReviewPanel task={task} />}

                            <dl className="space-y-3">
                                {task.computerAgent && <TaskComputerDetails agent={task.computerAgent} run={task.computerRun} />}
                                {task.codingAgent && (
                                    <div>
                                        <dt className="text-xs font-medium">{t`Assigned to`}</dt>
                                        <dd className="text-muted-foreground">
                                            {task.codingAgent.agent === "codex" ? "OpenAI Codex" : "Claude Code"}
                                            {" · "}
                                            <span className="font-mono">{task.codingAgent.repoUrl}</span>
                                            {task.codingAgent.branch ? ` (${task.codingAgent.branch})` : ""}
                                        </dd>
                                    </div>
                                )}
                                <div>
                                    <dt className="text-xs font-medium">{t`Instructions`}</dt>
                                    <dd className="text-muted-foreground whitespace-pre-wrap">{task.instructions}</dd>
                                </div>
                                {task.cronExpression && <TaskSchedule cronExpression={task.cronExpression} task={task} />}
                                {task.waitAfterRunMinutes ? <TaskWaitAfterRun minutes={task.waitAfterRunMinutes} task={task} /> : null}
                                <TaskCheckFirst task={task} />
                                {limitsAnything(task.scope) && <TaskScopeSummary scope={task.scope} />}
                                {task.successCriteria && (
                                    <div>
                                        <dt className="text-xs font-medium">{t`Success criteria`}</dt>
                                        <dd className="text-muted-foreground whitespace-pre-wrap">{task.successCriteria}</dd>
                                    </div>
                                )}
                                {task.reviewNote && (
                                    <div>
                                        <dt className="text-xs font-medium">{t`Reviewer note`}</dt>
                                        <dd className="text-muted-foreground whitespace-pre-wrap">{task.reviewNote}</dd>
                                    </div>
                                )}
                                {task.resultSummary && (
                                    <div>
                                        <dt className="text-xs font-medium">{t`Latest result`}</dt>
                                        <dd className="text-muted-foreground whitespace-pre-wrap">{task.resultSummary}</dd>
                                    </div>
                                )}
                                {task.lastError && (
                                    <div>
                                        <dt className="text-xs font-medium">{hasFailed ? t`Last error` : freeLabel}</dt>
                                        <dd className={hasFailed ? "text-destructive" : "text-muted-foreground"}>{task.lastError}</dd>
                                    </div>
                                )}
                                {task.lastRunNotice && <TaskRunNotice notice={task.lastRunNotice} />}
                                {isRepeating(task) && task.lastSkippedAt !== null && task.lastSkipReason && (
                                    <TaskSkippedSlot at={task.lastSkippedAt} note={task.lastSkipNote} reason={task.lastSkipReason} />
                                )}
                            </dl>

                            {task.codingAgent && <CodingAgentRunPanel task={task} />}

                            <RunHistory task={task} />
                        </div>
                    </DialogPanel>
                </DialogContent>
            )}
        </Dialog>
    );
};

export default TaskDetailDialog;
