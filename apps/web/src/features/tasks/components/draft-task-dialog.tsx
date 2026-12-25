"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { onlineManager, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC, RefObject } from "react";
import { useId } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type { TaskFormValues } from "../lib/task-board";
import TaskFormDialog from "./task-form-dialog";

/**
 * The task form for a task started from a chat draft: a new task with `prefill`, saved through `createTask`. Mounted only while
 * it is open (lazily, from the composer), so the board is not read, and the form not loaded, for every new chat. The form's goal
 * and task choices come from the board, so it opens once the board is read: until then a loading note, and a retry when the read
 * failed, never an empty board.
 */
const DraftTaskDialog: FC<{
    /** Whether the account that opened the form is still the signed-in one: asked just before the task is sent. */
    accountUnchanged?: () => boolean;
    finalFocus?: RefObject<HTMLElement | null>;
    notice?: string;
    onClose: () => void;
    prefill: Partial<TaskFormValues>;
}> = ({ accountUnchanged, finalFocus, notice, onClose, prefill }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    // One read for the form's choices, not a subscription: the new chat page already holds many, and the board page's own copy is
    // refreshed when the task is saved.
    // Lunora keeps a non-live read forever, so an earlier visit's board would fill the choices. This opening reads under a key of its
    // own (and keeps nothing once it closes): the form waits for that read, and a failed one shows its failure.
    const opening = useId();
    const boardQuery = crpc.tasks.functions.getTaskBoard.queryOptions({}, { live: false });
    const { data: board, isError, isFetching, refetch } = useQuery({ ...boardQuery, gcTime: 0, queryKey: [...boardQuery.queryKey, { opening }], staleTime: 0 });
    const createTask = useMutation(
        // Online only, and never held: a task made offline would be sent on the reconnect, perhaps to another account.
        crpc.tasks.functions.createTask.mutationOptions(
            {
                networkMode: "always",
                onSettled: async () => {
                    await queryClient.invalidateQueries({ queryKey: crpc.tasks.functions.getTaskBoard.queryKey({}) });
                },
                retry: 0,
            },
            { onlineOnly: true },
        ),
    );

    if (board) {
        return (
            <TaskFormDialog
                finalFocus={finalFocus}
                goals={board.goals}
                notice={notice}
                onClose={onClose}
                onSubmit={async (payload) => {
                    // Refused, not queued: the form keeps its text, and the person can try again.
                    if (!onlineManager.isOnline()) {
                        throw new Error(t`You are offline. Reconnect and try again.`);
                    }

                    if (accountUnchanged?.() === false) {
                        throw new Error(t`Failed to save task`);
                    }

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
                    {failed && <DialogAction onClick={() => refetch()}>{t`Try again`}</DialogAction>}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export default DraftTaskDialog;
