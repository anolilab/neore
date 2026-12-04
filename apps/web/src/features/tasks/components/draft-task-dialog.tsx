"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type { TaskFormValues } from "../lib/task-board";
import TaskFormDialog from "./task-form-dialog";

/**
 * The task form for a task started from a chat draft: a new task with `prefill`, saved through `createTask`. Mounted only while
 * it is open (lazily, from the composer), so the board is not read, and the form not loaded, for every new chat.
 */
const DraftTaskDialog: FC<{ onClose: () => void; prefill: Partial<TaskFormValues> }> = ({ onClose, prefill }) => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const boardQuery = crpc.tasks.functions.getTaskBoard.queryOptions({});
    const { data: board } = useQuery(boardQuery);
    const createTask = useMutation(
        crpc.tasks.functions.createTask.mutationOptions({
            onSettled: async () => {
                await queryClient.invalidateQueries({ queryKey: boardQuery.queryKey });
            },
        }),
    );

    return (
        <TaskFormDialog
            goals={board?.goals ?? []}
            onClose={onClose}
            onSubmit={async (payload) => {
                await createTask.mutateAsync(payload);
            }}
            open
            prefill={prefill}
            tasks={board?.tasks ?? []}
        />
    );
};

export default DraftTaskDialog;
