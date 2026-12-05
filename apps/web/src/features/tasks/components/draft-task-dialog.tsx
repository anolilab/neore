"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC, RefObject } from "react";
import { useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type { TaskFormValues } from "../lib/task-board";
import TaskFormDialog from "./task-form-dialog";

/**
 * The task form for a task started from a chat draft: a new task with `prefill`, saved through `createTask`. Mounted only while
 * it is open (lazily, from the composer), so the board is not read, and the form not loaded, for every new chat. The form's goal
 * and task choices come from the board, so it opens once the board is read: until then a loading note, and a retry when the read
 * failed, never an empty board.
 */
const DraftTaskDialog: FC<{ finalFocus?: RefObject<HTMLElement | null>; onClose: () => void; prefill: Partial<TaskFormValues> }> = ({
    finalFocus,
    onClose,
    prefill,
}) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    // One read for the form's choices, not a subscription: the new chat page already holds many, and the board page's own copy is
    // refreshed when the task is saved.
    // Read again on open: Lunora keeps a non-live read forever, so an earlier visit's board would fill the choices. The form waits for
    // THIS opening's read.
    const [openedAt] = useState(() => Date.now());
    const {
        data: board,
        dataUpdatedAt,
        isError,
        isFetching,
        refetch,
    } = useQuery({ ...crpc.tasks.functions.getTaskBoard.queryOptions({}, { live: false }), refetchOnMount: "always", staleTime: 0 });
    const createTask = useMutation(
        crpc.tasks.functions.createTask.mutationOptions({
            onSettled: async () => {
                await queryClient.invalidateQueries({ queryKey: crpc.tasks.functions.getTaskBoard.queryKey({}) });
            },
        }),
    );

    if (board && dataUpdatedAt >= openedAt) {
        return (
            <TaskFormDialog
                finalFocus={finalFocus}
                goals={board.goals}
                onClose={onClose}
                onSubmit={async (payload) => {
                    await createTask.mutateAsync(payload);
                }}
                open
                prefill={prefill}
                tasks={board.tasks}
            />
        );
    }

    // A retry is loading again, not the failure it follows.
    const failed = isError && !isFetching;

    return (
        <Dialog onOpenChange={(next) => !next && onClose()} open>
            <DialogContent finalFocus={finalFocus}>
                <DialogHeader>
                    <DialogTitle>{t`New task`}</DialogTitle>
                    <DialogDescription role={failed ? "alert" : "status"}>{failed ? t`Could not load your tasks and goals.` : t`Loading…`}</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                    <Button onClick={onClose} variant="outline">
                        {t`Cancel`}
                    </Button>
                    {failed && <Button onClick={() => refetch()}>{t`Try again`}</Button>}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export default DraftTaskDialog;
