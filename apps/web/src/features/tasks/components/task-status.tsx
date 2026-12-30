"use client";

import { useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import cn from "@neore/ui/utils/cn";
import { CheckCircleIcon, CircleDashedIcon, CircleIcon, CircleNotchIcon, EyeIcon, FlagCheckeredIcon, LockIcon, WarningCircleIcon } from "@phosphor-icons/react";
import type { ComponentType } from "react";

import type { BoardTask, TaskStatus } from "../lib/task-board";

export const useTaskStatusLabels = (): Record<TaskStatus, string> => {
    const { t } = useLingui();

    return {
        blocked: t`Blocked`,
        done: t`Done`,
        failed: t`Failed`,
        needs_review: t`Needs review`,
        queued: t`Queued`,
        running: t`Running`,
        todo: t`To do`,
    };
};

const STATUS_STYLE: Record<TaskStatus, { className: string; icon: ComponentType<{ "aria-hidden"?: boolean; className?: string }> }> = {
    blocked: { className: "text-muted-foreground", icon: LockIcon },
    done: { className: "text-success-foreground", icon: CheckCircleIcon },
    failed: { className: "text-destructive", icon: WarningCircleIcon },
    needs_review: { className: "text-warning-foreground", icon: EyeIcon },
    queued: { className: "text-info-foreground", icon: CircleDashedIcon },
    running: { className: "text-info-foreground", icon: CircleNotchIcon },
    todo: { className: "text-muted-foreground", icon: CircleIcon },
};

export const TaskStatusIcon = ({ className, status }: { className?: string; status: TaskStatus }) => {
    const { className: color, icon: Icon } = STATUS_STYLE[status];

    // The spinner is decorative motion; the global reduced-motion rule stops it.
    return <Icon aria-hidden className={cn("size-3.5 shrink-0", color, status === "running" && "animate-spin", className)} />;
};

/** A run on the person's own computer is checked by nobody, so its end is no "Done" with a tick. */
export const TaskStatusBadge = ({ task: { computerAgent, status } }: { task: Pick<BoardTask, "computerAgent" | "status"> }) => {
    const { t } = useLingui();
    const labels = useTaskStatusLabels();

    if (status === "done" && computerAgent !== null) {
        return (
            <Badge className="gap-1" variant="outline">
                <FlagCheckeredIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
                {t`Finished`}
            </Badge>
        );
    }

    return (
        <Badge className="gap-1" variant="outline">
            <TaskStatusIcon status={status} />
            {labels[status]}
        </Badge>
    );
};
