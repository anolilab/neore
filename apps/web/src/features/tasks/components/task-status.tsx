"use client";

import { useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import cn from "@neore/ui/utils/cn";
import {
    CheckCircleIcon,
    CircleDashedIcon,
    CircleIcon,
    CircleNotchIcon,
    EyeIcon,
    FlagCheckeredIcon,
    LockIcon,
    StopCircleIcon,
    WarningCircleIcon,
} from "@phosphor-icons/react";
import type { ComponentType } from "react";

import type { ShownStatus } from "../lib/task-board";

export const useTaskStatusLabels = (): Record<ShownStatus, string> => {
    const { t } = useLingui();

    return {
        blocked: t`Blocked`,
        done: t`Done`,
        failed: t`Failed`,
        finished: t`Finished`,
        needs_review: t`Needs review`,
        queued: t`Queued`,
        running: t`Running`,
        stopped: t`Stopped`,
        todo: t`To do`,
    };
};

const STATUS_STYLE: Record<ShownStatus, { className: string; icon: ComponentType<{ "aria-hidden"?: boolean; className?: string }> }> = {
    blocked: { className: "text-muted-foreground", icon: LockIcon },
    done: { className: "text-success-foreground", icon: CheckCircleIcon },
    failed: { className: "text-destructive", icon: WarningCircleIcon },
    // No tick: nobody checked it.
    finished: { className: "text-muted-foreground", icon: FlagCheckeredIcon },
    needs_review: { className: "text-warning-foreground", icon: EyeIcon },
    queued: { className: "text-info-foreground", icon: CircleDashedIcon },
    running: { className: "text-info-foreground", icon: CircleNotchIcon },
    stopped: { className: "text-muted-foreground", icon: StopCircleIcon },
    todo: { className: "text-muted-foreground", icon: CircleIcon },
};

export const TaskStatusIcon = ({ className, status }: { className?: string; status: ShownStatus }) => {
    const { className: color, icon: Icon } = STATUS_STYLE[status];

    // The spinner is decorative motion; the global reduced-motion rule stops it.
    return <Icon aria-hidden className={cn("size-3.5 shrink-0", color, status === "running" && "animate-spin", className)} />;
};

export const TaskStatusBadge = ({ status }: { status: ShownStatus }) => {
    const labels = useTaskStatusLabels();

    return (
        <Badge className="gap-1" variant="outline">
            <TaskStatusIcon status={status} />
            {labels[status]}
        </Badge>
    );
};
