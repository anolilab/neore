"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";
import { useEffect, useState } from "react";

import DeleteConfirmationDialog from "@/components/delete-confirmation-dialog";
import { useImpersonating } from "@/features/admin/hooks/use-is-impersonating";
import useCurrentModel from "@/features/chat/core/hooks/use-current-model";
import { useCurrentThreadId, useOptimisticStatuses } from "@/features/chat/core/stores/thread-store-hooks";
import useThreadHandlers from "@/features/chat/thread-list/hooks/use-thread-handlers";
import { useThreadStateActions } from "@/features/chat/thread-list/hooks/use-thread-state-actions";

interface ThreadShortcutsListenerProperties {
    /** Whether the signed-in person owns the open thread. A shared thread's viewer cannot archive or delete it, so the shortcuts do nothing for them. */
    isOwner?: boolean;
    /** Whether the open chat's latest reply counts as unseen: what the read shortcut turns around. */
    isUnseen?: boolean;
    /** When the open chat was last answered. Absent, there is nothing to mark. */
    lastReplyAt?: number;
    /** The open thread's own model: archiving goes through the thread's model path, not the globally selected one. */
    model?: string;
    /** The open thread's stored status. A pending archive change in the optimistic map takes precedence. */
    status?: string;
    /** The chat the shortcuts act on. Absent means the chat in the URL; the split view names its focused pane's chat, since the URL stays put. */
    threadId?: string;
}

/**
 * Archives or restores the open thread on the `archiveThread` shortcut, and deletes it on `deleteThread` after the owner
 * confirms, and marks it as unread or read on `toggleThreadRead` (`use-keyboard-shortcut-handler.ts`). Renders only the confirmation dialog. Mounted by the thread view, which
 * owns the open thread's document, in both its normal and its comparison layout.
 */
const ThreadShortcutsListener: FC<ThreadShortcutsListenerProperties> = ({ isOwner = false, isUnseen = false, lastReplyAt, model, status, threadId }) => {
    const { t } = useLingui();
    const urlThreadId = useCurrentThreadId();
    const currentThreadId = threadId ?? urlThreadId;
    const optimisticStatuses = useOptimisticStatuses();
    const currentModel = useCurrentModel();
    const { confirmBeforeDelete, confirmDialog, handleDeleteThread, updateThread } = useThreadHandlers(() => {}, currentThreadId);
    // An admin acting as the owner may not archive or delete: the server refuses both.
    const isImpersonating = useImpersonating();
    const mayChange = isOwner && !isImpersonating;
    // The thread the delete was asked for. The route can change while the dialog is open, so confirming uses this, not the live thread.
    const [deleteTargetId, setDeleteTargetId] = useState<string | undefined>(undefined);

    useEffect(() => {
        const archive = () => {
            if (!mayChange || currentThreadId === undefined || currentThreadId === "default") {
                return;
            }

            // A second press before the first update settles reads the pending status, so it toggles back rather than repeating.
            const effectiveStatus = optimisticStatuses.get(currentThreadId) ?? status;

            updateThread(currentThreadId, model ?? currentModel, effectiveStatus === "archived" ? "active" : "archived");
        };

        const askToDelete = () => {
            if (!mayChange || currentThreadId === undefined || currentThreadId === "default") {
                return;
            }

            // With the setting off the delete runs at once; the dialog below is only for the confirmation.
            if (!confirmBeforeDelete) {
                handleDeleteThread(currentThreadId);

                return;
            }

            setDeleteTargetId(currentThreadId);
        };

        globalThis.addEventListener("archiveThread", archive);
        globalThis.addEventListener("deleteThread", askToDelete);

        return () => {
            globalThis.removeEventListener("archiveThread", archive);
            globalThis.removeEventListener("deleteThread", askToDelete);
        };
    }, [confirmBeforeDelete, currentModel, currentThreadId, handleDeleteThread, mayChange, model, optimisticStatuses, status, updateThread]);

    const { markRead, markUnread } = useThreadStateActions();

    useEffect(() => {
        const toggleRead = () => {
            if (!isOwner || currentThreadId === undefined || currentThreadId === "default" || lastReplyAt === undefined) {
                return;
            }

            if (isUnseen) {
                markRead(currentThreadId);
            } else {
                markUnread(currentThreadId, lastReplyAt);
            }
        };

        globalThis.addEventListener("toggleThreadRead", toggleRead);

        return () => globalThis.removeEventListener("toggleThreadRead", toggleRead);
    }, [currentThreadId, isOwner, isUnseen, lastReplyAt, markRead, markUnread]);

    return (
        <>
            {confirmDialog}
            <DeleteConfirmationDialog
                description={t`Are you sure you want to delete this chat? This action cannot be undone and will permanently remove all messages in this conversation.`}
                onConfirm={() => {
                    if (deleteTargetId !== undefined) {
                        handleDeleteThread(deleteTargetId);
                    }

                    setDeleteTargetId(undefined);
                }}
                onOpenChange={(open) => {
                    if (!open) {
                        setDeleteTargetId(undefined);
                    }
                }}
                open={deleteTargetId !== undefined}
                title={t`Delete chat?`}
            />
        </>
    );
};

export default ThreadShortcutsListener;
