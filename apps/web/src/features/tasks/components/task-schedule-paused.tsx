"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";

import { useCRPC } from "@/lib/lunora/crpc";

import type { BoardTask } from "../lib/task-board";

/** Why the schedule is off after runs that could not start, and the way to turn it back on. */
const TaskSchedulePaused = ({ reason, taskId }: { reason: string; taskId: BoardTask["_id"] }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const resume = useMutation(crpc.tasks.functions.resumeTaskSchedule.mutationOptions());

    return (
        <div className="border-warning/40 bg-warning/5 space-y-2 rounded-lg border p-3 text-xs">
            <p className="font-medium">{t`Schedule paused: its runs could not start`}</p>
            <p className="text-muted-foreground">{reason}</p>
            <Button
                disabled={resume.isPending}
                onClick={() =>
                    resume.mutate(
                        { taskId },
                        {
                            onError: (error) => toast.error(error.message || t`Failed to turn the schedule back on`),
                            onSuccess: () => toast.success(t`Schedule turned back on`),
                        },
                    )
                }
                size="sm"
                variant="outline"
            >
                {t`Turn back on`}
            </Button>
        </div>
    );
};

export default TaskSchedulePaused;
