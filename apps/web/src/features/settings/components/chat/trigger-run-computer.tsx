"use client";

import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import cn from "@neore/ui/utils/cn";
import { LaptopIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import ComputerRunState from "@/features/devices/components/computer-run-state";

type Execution = ReturnOf<typeof api.triggers.functions.getTriggerExecutions>[number];

/** In the history: where a delivery went on the person's computers, where it stands there, and why it ended early. */
const TriggerRunComputer: FC<{ computer: NonNullable<Execution["computer"]>; error: string | null; status: string }> = ({
    computer: { agentLabel, deviceName, folderLabel, run },
    error,
    status,
}) => (
    <div className="text-muted-foreground space-y-1">
        <p className="flex items-center gap-1">
            <LaptopIcon aria-hidden="true" className="size-3 shrink-0" />
            <span className="min-w-0 break-words">
                {agentLabel} · {folderLabel} · {deviceName}
            </span>
        </p>
        {run && (
            <p>
                <ComputerRunState deviceName={deviceName} run={run} />
            </p>
        )}
        {error && <p className={cn("break-words", status === "failed" && "text-destructive")}>{error}</p>}
    </div>
);

export default TriggerRunComputer;
