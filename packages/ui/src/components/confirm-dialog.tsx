import { useLingui } from "@lingui/react/macro";
import * as React from "react";

import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "./alert-dialog";
import type { DialogActionShortcut } from "./dialog-action";

interface ConfirmDialogProperties {
    cancelLabel?: string;
    /** Choices that go with the confirmation, between its text and its buttons. */
    children?: React.ReactNode;
    /** For the dialog's own box. */
    className?: string;
    /** Keeps Confirm off without the busy state `loading` shows, so Cancel still works. */
    confirmDisabled?: boolean;
    confirmLabel?: string;
    /** The key that confirms. Enter, or Cmd/Ctrl+Enter for a `destructive` one; `mod-enter` also for a step that is hard to take back. */
    confirmShortcut?: DialogActionShortcut;
    description?: string;
    /** Confirm deletes or removes something: it is red, and a plain Enter does not run it. */
    destructive?: boolean;
    loading?: boolean;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
    open: boolean;
    title: string;
}

const ConfirmDialog: React.FC<ConfirmDialogProperties> = ({
    cancelLabel,
    children,
    className,
    confirmDisabled,
    confirmLabel,
    confirmShortcut,
    description,
    destructive,
    loading,
    onConfirm,
    onOpenChange,
    open,
    title,
}) => {
    const { t } = useLingui();
    const resolvedCancelLabel = cancelLabel ?? t`Cancel`;
    const resolvedConfirmLabel = confirmLabel ?? t`Confirm`;

    return (
        <AlertDialog onOpenChange={onOpenChange} open={open}>
            <AlertDialogContent className={className}>
                <AlertDialogHeader>
                    <AlertDialogTitle>{title}</AlertDialogTitle>
                    {description && <AlertDialogDescription>{description}</AlertDialogDescription>}
                </AlertDialogHeader>
                {children}
                <AlertDialogFooter>
                    <AlertDialogCancel disabled={loading}>{resolvedCancelLabel}</AlertDialogCancel>
                    <AlertDialogAction
                        aria-busy={loading}
                        disabled={loading || confirmDisabled}
                        onClick={onConfirm}
                        shortcut={confirmShortcut}
                        variant={destructive ? "destructive" : "default"}
                    >
                        {resolvedConfirmLabel}
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
};

export default ConfirmDialog;
