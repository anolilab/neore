"use client";

/**
 * "Restore files to before this turn" in the menu of a user message of a coding thread. Shown only when the runner reports
 * `checkpoints.fileRollback` AND this message has a checkpoint that is ready and restorable (`offersRestore`); on any other
 * thread, for a runner that does not report it, and for a checkpoint already restored or expired it renders nothing.
 * The menu owns the dialog (`restore-files-dialog.tsx`), which outlives the offer: a restore that succeeds ends it.
 */

import { useLingui } from "@lingui/react/macro";
import { DropdownMenuItem } from "@neore/ui/components/dropdown-menu";
import { ClockCounterClockwiseIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { offersRestore } from "./restore-plan";
import useThreadCheckpoint from "./use-thread-checkpoint";

const RestoreFilesItem: FC<{ messageId: string; onOpen: () => void }> = ({ messageId, onOpen }) => {
    const { t } = useLingui();
    const { checkpoint, fileRollbackAvailable, threadId } = useThreadCheckpoint(messageId);

    if (threadId === undefined || !offersRestore(fileRollbackAvailable, checkpoint)) {
        return null;
    }

    return (
        <DropdownMenuItem onClick={onOpen}>
            <ClockCounterClockwiseIcon aria-hidden="true" className="size-4" />
            {t`Restore files to before this turn`}
        </DropdownMenuItem>
    );
};

export default RestoreFilesItem;
