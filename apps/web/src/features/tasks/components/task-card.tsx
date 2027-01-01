"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { CalendarDotsIcon, EyeIcon, GitBranchIcon, LightningIcon, PencilSimpleIcon, PlayIcon, SquareIcon, TrashIcon } from "@phosphor-icons/react";

import { TOUCH_TARGET } from "@/lib/touch-target";

import { useScheduleLabel } from "../hooks/use-schedule-label";
import { useWaitLabel } from "../hooks/use-wait-label";
import type { BoardTask } from "../lib/task-board";
import { isInFlight, shownStatusOf } from "../lib/task-board";
import { TaskComputerLines } from "./task-computer";
import TaskSchedulePaused from "./task-schedule-paused";
import { TaskStatusBadge } from "./task-status";

/** Statuses a task can be (re)started from with the Run button. */
const RUNNABLE: ReadonlySet<BoardTask["status"]> = new Set(["done", "failed", "todo"]);

interface TaskCardProps {
    /** Titles of the tasks this one waits on, for the "waits on" line. */
    dependencyTitles: string[];
    goalTitle?: string;
    isBusy: boolean;
    onCancel: () => void;
    onDelete: () => void;
    onEdit: () => void;
    onOpen: () => void;
    onRun: () => void;
    parentTitle?: string;
    /** Off in a column that says it already. One that differs from the column's is shown in any case. */
    showStatus?: boolean;
    skillName?: string;
    task: BoardTask;
}

const TaskCard = ({
    dependencyTitles,
    goalTitle,
    isBusy,
    onCancel,
    onDelete,
    onEdit,
    onOpen,
    onRun,
    parentTitle,
    showStatus = false,
    skillName,
    task,
}: TaskCardProps) => {
    const { t } = useLingui();
    const scheduleLabel = useScheduleLabel();
    const waitLabel = useWaitLabel();
    const inFlight = isInFlight(task.status);
    const canCancel = inFlight || task.status === "blocked";
    const canRun = RUNNABLE.has(task.status);
    const { title } = task;
    const shownStatus = shownStatusOf(task);

    return (
        <article aria-label={title} className="surface-raised space-y-2 rounded-lg p-3 text-sm">
            <div className="flex items-start justify-between gap-2">
                <h3 className="min-w-0 font-medium">
                    <button className="text-left break-words hover:underline focus-visible:underline" onClick={onOpen} type="button">
                        {title}
                    </button>
                </h3>
                {(showStatus || shownStatus !== task.status) && <TaskStatusBadge status={shownStatus} />}
            </div>

            <ul className="text-muted-foreground space-y-1 text-xs">
                {task.createdBy === "agent" && <li>{t`Set up by the assistant, with your approval`}</li>}
                {task.computerAgent && <TaskComputerLines agent={task.computerAgent} run={task.computerRun} />}
                {parentTitle && (
                    <li className="flex items-center gap-1">
                        <GitBranchIcon aria-hidden className="size-3" />
                        {t`Subtask of ${parentTitle}`}
                    </li>
                )}
                {goalTitle && <li>{t`Goal: ${goalTitle}`}</li>}
                {skillName && (
                    <li className="flex items-center gap-1">
                        <LightningIcon aria-hidden className="size-3" />
                        {t`Skill: ${skillName}`}
                    </li>
                )}
                {dependencyTitles.length > 0 && <li>{t`Waits on: ${dependencyTitles.join(", ")}`}</li>}
                {task.cronExpression && (
                    <li className="flex items-center gap-1">
                        <CalendarDotsIcon aria-hidden className="size-3" />
                        <span>
                            {scheduleLabel(task.cronExpression, task.timezone ?? undefined)}
                            {task.timezoneMode === "follow" && ` · ${t`follows your time zone`}`}
                        </span>
                    </li>
                )}
                {task.waitAfterRunMinutes ? (
                    <li className="flex items-center gap-1">
                        <CalendarDotsIcon aria-hidden className="size-3" />
                        {waitLabel(task.waitAfterRunMinutes)}
                    </li>
                ) : null}
                {task.attemptCount > 0 && <li>{t`Attempts: ${task.attemptCount}`}</li>}
            </ul>

            {task.schedulePausedReason && <TaskSchedulePaused byPerson={task.schedulePausedByPerson} reason={task.schedulePausedReason} taskId={task._id} />}
            {task.status === "failed" && task.lastError && task.lastError !== task.schedulePausedReason && (
                <p className="text-destructive line-clamp-2 text-xs">{task.lastError}</p>
            )}
            {task.status === "todo" && task.lastError && <p className="text-muted-foreground line-clamp-2 text-xs">{task.lastError}</p>}
            {(task.status === "done" || task.status === "needs_review") && task.resultSummary && (
                <p className="text-muted-foreground line-clamp-3 text-xs">{task.resultSummary}</p>
            )}

            <div className="flex flex-wrap items-center gap-1 pt-1">
                {task.status === "needs_review" && (
                    <Button onClick={onOpen} size="sm" variant="default">
                        <EyeIcon aria-hidden />
                        {t`Review`}
                    </Button>
                )}
                {canRun && (
                    <Button disabled={isBusy} onClick={onRun} size="sm" variant="outline">
                        <PlayIcon aria-hidden />
                        {task.status === "todo" ? t`Run` : t`Run again`}
                    </Button>
                )}
                {canCancel && (
                    <Button disabled={isBusy} onClick={onCancel} size="sm" variant="outline">
                        <SquareIcon aria-hidden />
                        {t`Cancel`}
                    </Button>
                )}
                <div className="ml-auto flex items-center gap-1">
                    <Button
                        aria-label={t`Edit ${title}`}
                        className={TOUCH_TARGET}
                        disabled={inFlight}
                        onClick={onEdit}
                        size="icon-sm"
                        title={t`Edit`}
                        variant="ghost"
                    >
                        <PencilSimpleIcon aria-hidden />
                    </Button>
                    <Button
                        aria-label={t`Delete ${title}`}
                        className={TOUCH_TARGET}
                        disabled={isBusy}
                        onClick={onDelete}
                        size="icon-sm"
                        title={t`Delete`}
                        variant="ghost"
                    >
                        <TrashIcon aria-hidden />
                    </Button>
                </div>
            </div>
        </article>
    );
};

export default TaskCard;
