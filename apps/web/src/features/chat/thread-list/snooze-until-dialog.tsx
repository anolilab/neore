import type { SnoozeColumns } from "@neore/client-runtime";

import { useThreadStateActions } from "./hooks/use-thread-state-actions";
import type { SnoozeTimeDialogProps } from "./snooze-time-dialog";
import SnoozeTimeDialog from "./snooze-time-dialog";

interface SnoozeUntilDialogProps extends Omit<SnoozeTimeDialogProps, "description" | "onChoose"> {
    /** The snooze the thread had when the dialog opened, which the undo toast restores. */
    previous: SnoozeColumns;
    threadId: string;
}

/** Snoozes one thread until a time the owner picks, saved like a preset, with the same toast and undo. */
const SnoozeUntilDialog = ({ previous, threadId, ...props }: SnoozeUntilDialogProps) => {
    const { snoozeAt } = useThreadStateActions();

    return <SnoozeTimeDialog {...props} onChoose={(until) => snoozeAt(threadId, until, previous)} />;
};

export default SnoozeUntilDialog;
