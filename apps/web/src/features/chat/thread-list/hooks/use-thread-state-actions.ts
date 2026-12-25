import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { SnoozeChoice } from "@neore/client-runtime";
import { isSnoozed, isSnoozedWithoutEnd, nextSnoozeChoiceAt, snoozeUntil } from "@neore/client-runtime";
import { useMutation } from "@tanstack/react-query";
import { useCallback } from "react";

import { keepUnread, releaseUnread } from "@/features/chat/core/utils/kept-unread";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError, showSuccess } from "@/lib/toast";

interface ThreadStateActions {
    /** Marks the chat's latest reply as seen. */
    markRead: (threadId: string) => void;
    /** Shows the chat as unread again, also when it is the open one. `replyAt` is its latest reply (`lastReplyAt`). */
    markUnread: (threadId: string, replyAt: number) => void;
    /** Hides the thread until the choice's time, or until it is woken; the toast offers an undo that restores the previous snooze, if any. */
    snooze: (threadId: string, choice: SnoozeChoice, previousUntil: number | undefined) => void;
    /** Hides the thread until an exact time (the "Snooze until…" dialog); same toast and undo as `snooze`. */
    snoozeAt: (threadId: string, until: number, previousUntil: number | undefined) => void;
    /** Brings a snoozed thread back; the toast offers an undo that snoozes it again until the same time. */
    unsnooze: (threadId: string, previousUntil: number | undefined) => void;
}

/** The server answers `applied: false` when the thread has a newer choice, or woke, after this one was made. */
const wasSuperseded = (result: { applied: boolean } | null | undefined): boolean => result?.applied === false;

export const useThreadStateActions = (): ThreadStateActions => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { mutateAsync: snoozeMutation } = useMutation(crpc.chat.thread_state.snoozeThread.mutationOptions());
    const { mutateAsync: unsnoozeMutation } = useMutation(crpc.chat.thread_state.unsnoozeThread.mutationOptions());
    const { mutateAsync: viewedMutation } = useMutation(crpc.chat.thread_state.markThreadViewed.mutationOptions());
    const { mutateAsync: unreadMutation } = useMutation(crpc.chat.thread_state.markThreadUnread.mutationOptions());
    const superseded = useCallback(() => showError(t`This chat changed since, so this was not applied.`), [t]);

    // Every write is stamped when the owner makes the choice, not when it is sent: a write queued offline keeps that stamp.
    const restore = useCallback(
        (threadId: string, previousUntil: number | undefined) => {
            const chosenAt = nextSnoozeChoiceAt(Date.now());
            const request =
                previousUntil !== undefined && isSnoozed(previousUntil, chosenAt)
                    ? snoozeMutation({ chosenAt, threadId: threadId as Id<"threads">, until: previousUntil })
                    : unsnoozeMutation({ chosenAt, threadId: threadId as Id<"threads"> });

            request
                .then((result) => {
                    if (wasSuperseded(result)) {
                        superseded();
                    }

                    return undefined;
                })
                .catch((error) => {
                    console.error("Failed to restore the snooze:", error);
                    showError(t`Could not undo. Please try again.`);
                });
        },
        [snoozeMutation, unsnoozeMutation, superseded, t],
    );

    const snoozeAt = useCallback(
        (threadId: string, until: number, previousUntil: number | undefined) => {
            snoozeMutation({ chosenAt: nextSnoozeChoiceAt(Date.now()), threadId: threadId as Id<"threads">, until })
                .then((result) => {
                    if (wasSuperseded(result)) {
                        superseded();

                        return undefined;
                    }

                    const when = new Date(until).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

                    showSuccess(isSnoozedWithoutEnd(until) ? t`Snoozed until you wake it` : t`Snoozed until ${when}`, {
                        action: { label: t`Undo`, onClick: () => restore(threadId, previousUntil) },
                    });

                    return undefined;
                })
                .catch((error) => {
                    console.error("Failed to snooze thread:", error);
                    showError(t`Could not snooze the chat. Please try again.`);
                });
        },
        [snoozeMutation, restore, superseded, t],
    );

    const snooze = useCallback(
        (threadId: string, choice: SnoozeChoice, previousUntil: number | undefined) => snoozeAt(threadId, snoozeUntil(choice, new Date()), previousUntil),
        [snoozeAt],
    );

    const unsnooze = useCallback(
        (threadId: string, previousUntil: number | undefined) => {
            unsnoozeMutation({ chosenAt: nextSnoozeChoiceAt(Date.now()), threadId: threadId as Id<"threads"> })
                .then((result) => {
                    if (wasSuperseded(result)) {
                        superseded();

                        return undefined;
                    }

                    showSuccess(t`Chat unsnoozed`, { action: { label: t`Undo`, onClick: () => restore(threadId, previousUntil) } });

                    return undefined;
                })
                .catch((error) => {
                    console.error("Failed to unsnooze thread:", error);
                    showError(t`Could not unsnooze the chat. Please try again.`);
                });
        },
        [unsnoozeMutation, restore, superseded, t],
    );

    const markRead = useCallback(
        (threadId: string) => {
            releaseUnread(threadId);
            viewedMutation({ threadId: threadId as Id<"threads"> })
                .then(() => showSuccess(t`Chat marked as read`))
                .catch((error) => {
                    console.error("Failed to mark the chat as read:", error);
                    showError(t`Could not mark the chat as read. Please try again.`);
                });
        },
        [viewedMutation, t],
    );

    const markUnread = useCallback(
        (threadId: string, replyAt: number) => {
            // Before the write: the open chat sees the change as soon as the server pushes it, which can be before this call answers.
            keepUnread(threadId, replyAt);
            unreadMutation({ threadId: threadId as Id<"threads"> })
                .then(() => showSuccess(t`Chat marked as unread`))
                .catch((error) => {
                    releaseUnread(threadId);
                    console.error("Failed to mark the chat as unread:", error);
                    showError(t`Could not mark the chat as unread. Please try again.`);
                });
        },
        [unreadMutation, t],
    );

    return { markRead, markUnread, snooze, snoozeAt, unsnooze };
};
