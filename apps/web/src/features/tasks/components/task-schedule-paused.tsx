"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { useCRPC } from "@/lib/lunora/crpc";

import type { BoardTask } from "../lib/task-board";

/** Why the schedule is off (the person paused it, or its runs could not start or failed), and the way to turn it back on. */
const TaskSchedulePaused = ({ byPerson = false, reason, taskId }: { byPerson?: boolean; reason: string; taskId: BoardTask["_id"] }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const resume = useMutation(
        crpc.tasks.functions.resumeTaskSchedule.mutationOptions({
            // The board's live subscription can be down; then this is what takes the notice away.
            onSettled: async () => {
                await queryClient.invalidateQueries({ queryKey: crpc.tasks.functions.getTaskBoard.queryKey({}) });
            },
        }),
    );

    return (
        // Nothing is wrong with a schedule its owner paused, so it is not marked as a warning.
        <div className={cn("space-y-2 rounded-lg border p-3 text-xs", byPerson ? "border-border" : "border-warning/40 bg-warning/5")}>
            <p className="font-medium">{t`Schedule paused`}</p>
            <p className="text-muted-foreground">{byPerson ? t`You paused this schedule.` : reason}</p>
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
