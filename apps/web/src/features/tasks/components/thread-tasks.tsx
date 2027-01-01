"use client";

import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { ApiTypes } from "@neore/backend/api";
import { Button, buttonVariants } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { CalendarDotsIcon } from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";

import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useCRPC } from "@/lib/lunora/crpc";

import { isInFlight, shownStatusOf } from "../lib/task-board";
import { useTaskStatusLabels } from "./task-status";

type ThreadTask = ReturnOf<ApiTypes["tasks"]["functions"]["getThreadTasks"]>[number];

const ThreadTaskLine = ({ task, threadId }: { task: ThreadTask; threadId: string }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const statusLabels = useTaskStatusLabels();
    const { title } = task;
    // The live queries can be down; then this is what brings the new state in.
    const refresh = {
        onError: (error: Error) => toast.error(error.message || t`Failed to change the schedule`),
        onSettled: async () => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: crpc.tasks.functions.getThreadTasks.queryKey({ threadId }) }),
                queryClient.invalidateQueries({ queryKey: crpc.tasks.functions.getTaskBoard.queryKey({}) }),
            ]);
        },
    };
    const pause = useMutation(crpc.tasks.functions.pauseTaskSchedule.mutationOptions(refresh));
    const resume = useMutation(crpc.tasks.functions.resumeTaskSchedule.mutationOptions(refresh));

    const describe = (): string => {
        if (task.paused) {
            const paused = task.paused.byPerson ? t`Paused` : t`Paused after runs could not start or failed`;

            // The run under way goes on, and still writes into the chat.
            return isInFlight(task.status) ? `${paused} · ${statusLabels[task.status]}` : paused;
        }

        // No slot starts one that waits for a review or for other tasks, so no time is named for it.
        if (!task.repeats || task.status === "needs_review" || task.status === "blocked") {
            return statusLabels[shownStatusOf(task)];
        }

        if (task.nextRunAt !== null) {
            const next = i18n.date(new Date(task.nextRunAt), { dateStyle: "medium", timeStyle: "short" });

            return t`Next run: ${next}`;
        }

        // Without a time the schedule is either off, and nothing will start it, or counts from the end of the run under way.
        return task.canPause ? t`The next run follows this one` : t`Stopped`;
    };

    return (
        <li className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <CalendarDotsIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="text-foreground max-w-[40ch] min-w-0 truncate">{title}</span>
            <span>{describe()}</span>
            <span className="ms-auto flex items-center gap-1">
                {/* One button for both, so the keyboard stays on it when the label turns. */}
                {(task.paused || task.canPause) && (
                    <Button
                        aria-label={task.paused ? t`Resume the schedule of ${title}` : t`Pause the schedule of ${title}`}
                        disabled={pause.isPending || resume.isPending}
                        onClick={() => (task.paused ? resume : pause).mutate({ taskId: task._id })}
                        size="sm"
                        type="button"
                        variant="ghost"
                    >
                        {task.paused ? t`Resume` : t`Pause`}
                    </Button>
                )}
                <Link
                    aria-label={t`Open the task ${title}`}
                    className={buttonVariants({ size: "sm", variant: "ghost" })}
                    search={{ task: task._id }}
                    to="/tasks"
                >
                    {t`Open`}
                </Link>
            </span>
        </li>
    );
};

/** The scheduled or proposed tasks this chat belongs to. Only their owner is told of any, so only the owner's own chat asks. */
const ThreadTasks = ({ className, threadId }: { className?: string; threadId: string }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    // Not needed to draw the thread, so it stays out of the first-paint reads.
    const afterFirstPaint = useAfterFirstPaint();
    const { data: tasks } = useQuery(crpc.tasks.functions.getThreadTasks.queryOptions(afterFirstPaint ? { threadId } : skipToken));

    if (!tasks || tasks.length === 0) {
        return null;
    }

    return (
        <ul aria-label={t`Tasks of this chat`} className={cn("not-prose", className)}>
            {tasks.map((task) => (
                <ThreadTaskLine key={task._id} task={task} threadId={threadId} />
            ))}
        </ul>
    );
};

export default ThreadTasks;
