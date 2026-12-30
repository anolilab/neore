import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { CheckCircleIcon, CircleNotchIcon, ClockIcon, HourglassIcon, MinusCircleIcon, ProhibitIcon, WarningCircleIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

interface StatusView {
    color: string;
    icon: ReactNode;
    label: MessageDescriptor;
}

const PENDING: StatusView = { color: "text-warning-foreground", icon: <ClockIcon aria-hidden="true" className="size-3.5" />, label: msg`Pending` };

const STATUS_VIEWS: Record<string, StatusView> = {
    cancelled: { color: "text-muted-foreground", icon: <ProhibitIcon aria-hidden="true" className="size-3.5" />, label: msg`Cancelled` },
    cancelling: { color: "text-warning-foreground", icon: <CircleNotchIcon aria-hidden="true" className="size-3.5 animate-spin" />, label: msg`Stopping…` },
    completed: { color: "text-success-foreground", icon: <CheckCircleIcon aria-hidden="true" className="size-3.5" />, label: msg`Completed` },
    failed: { color: "text-destructive", icon: <WarningCircleIcon aria-hidden="true" className="size-3.5" />, label: msg`Failed` },
    pending: PENDING,
    ready: { color: "text-info-foreground", icon: <ClockIcon aria-hidden="true" className="size-3.5" />, label: msg`Queued` },
    running: { color: "text-info-foreground", icon: <CircleNotchIcon aria-hidden="true" className="size-3.5 animate-spin" />, label: msg`Running` },
    skipped: { color: "text-muted-foreground", icon: <MinusCircleIcon aria-hidden="true" className="size-3.5" />, label: msg`Skipped` },
    waiting: { color: "text-warning-foreground", icon: <HourglassIcon aria-hidden="true" className="size-3.5" />, label: msg`Waiting` },
};

/** How a run or a step in this status is shown. */
export const statusViewOf = (status: string): StatusView => STATUS_VIEWS[status] ?? PENDING;

export const formatDuration = (start: number | null | undefined, end: number | null | undefined): string => {
    if (!start || !end) {
        return "\u{2014}";
    }

    const ms = end - start;

    if (ms < 1000) {
        return `${String(ms)}ms`;
    }

    if (ms < 60_000) {
        return `${(ms / 1000).toFixed(1)}s`;
    }

    return `${String(Math.floor(ms / 60_000))}m ${String(Math.floor((ms % 60_000) / 1000))}s`;
};
