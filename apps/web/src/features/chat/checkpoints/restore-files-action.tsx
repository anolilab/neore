"use client";

/**
 * "Restore files to before this turn" on a user message of a coding thread. Shown only when the runner reports
 * `checkpoints.fileRollback` AND this message has a checkpoint that is ready and restorable (`offersRestore`); on any other
 * thread, for a runner that does not report it, and for a checkpoint already restored or expired it renders nothing.
 * The button works the same on a phone: the dialog is a bottom sheet there.
 */

import { useLingui } from "@lingui/react/macro";
import { MessageAction } from "@neore/ui/components/ai-elements/message";
import { ClockCounterClockwiseIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useState } from "react";

import RestoreFilesDialog from "./restore-files-dialog";
import { offersRestore } from "./restore-plan";
import useThreadCheckpoint from "./use-thread-checkpoint";

const RestoreFilesAction: FC<{ messageId: string }> = ({ messageId }) => {
    const { t } = useLingui();
    const [open, setOpen] = useState(false);
    const { checkpoint, fileRollbackAvailable, threadId } = useThreadCheckpoint(messageId);

    const offered = offersRestore(fileRollbackAvailable, checkpoint);

    // Only the button follows the gate. A restore that succeeds moves the checkpoint to `restored`, which ends the offer: the open dialog stays
    // until the person closes it, so the result it was waiting for is read.
    if (threadId === undefined || (!offered && !open)) {
        return null;
    }

    return (
        <>
            {offered && (
                <MessageAction label={t`Restore files to before this turn`} onClick={() => setOpen(true)} tooltip={t`Restore files to before this turn`}>
                    <ClockCounterClockwiseIcon aria-hidden="true" className="size-4" />
                </MessageAction>
            )}
            <RestoreFilesDialog messageId={messageId} onOpenChange={setOpen} open={open} threadId={threadId} />
        </>
    );
};

export default RestoreFilesAction;
