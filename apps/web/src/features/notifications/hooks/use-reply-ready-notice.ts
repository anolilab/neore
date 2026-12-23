import type { PushEventSettings } from "@neore/backend/notifications/push-events";
import { useCallback, useEffect, useRef } from "react";

import { notifyNative, shouldNotifyReplyFinished } from "@/lib/native/bridge";

import type { ToastMessage } from "../lib/chat-toasts";
import { ownReplyOutcome, replyAlertWanted } from "../lib/chat-toasts";

/** How long a stream's end waits for its reply to be written before the notice is decided anyway (as `use-chat-run-toasts.ts`). */
const SETTLE_MS = 2000;

interface ReplyReadyNoticeInput {
    /** The notice's words, translated in render by the caller. */
    copy: { body: string; title: string };
    messages: ReadonlyArray<ToastMessage>;
    settings: PushEventSettings | null | undefined;
    threadId: string | undefined;
}

/** The notice a stream's end owes: the chat it belongs to and that chat's messages as last seen, so a switch to another chat cannot change either. */
interface PendingNotice {
    messages: ReadonlyArray<ToastMessage>;
    threadId: string | undefined;
}

/**
 * The desktop shell's "reply ready" notice for a stream that ended. Whether it is wanted depends on how the reply ended
 * (`replyAlertWanted`: failed or finished), and a stream can end before its reply is written to the thread, so a reply that
 * is still `streaming`, or not in the thread yet, is waited for (up to {@link SETTLE_MS}) instead of being judged by the turn before
 * it (`ownReplyOutcome`). When the wait ends, or the chat changes or the provider unmounts, with the outcome still unknown, the
 * notice is raised if the finished or the failed switch is on (`replyAlertWanted`).
 *
 * The notice belongs to the chat that was open when the stream ended. The provider is not remounted on a chat switch, so
 * a switch (or an unmount) while it waits raises it at once for that chat, judged by that chat's messages as last seen,
 * never by the chat that replaced it. A chat that had no id yet takes the id it is given.
 *
 * Returns `announce(durationMs)`, which the caller invokes when a stream ends.
 */
const useReplyReadyNotice = ({ copy, messages, settings, threadId }: ReplyReadyNoticeInput): ((durationMs: number) => void) => {
    const latest = useRef({ copy, messages, settings, threadId });
    const pending = useRef<PendingNotice | undefined>(undefined);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    // Raises the pending notice once: it is cleared first, so a timer, a switch and an unmount cannot each raise it.
    const fire = useCallback((): void => {
        clearTimeout(timer.current);

        const notice = pending.current;

        if (!notice) {
            return;
        }

        pending.current = undefined;

        const { copy: words, settings: chosen } = latest.current;

        if (replyAlertWanted(chosen, notice.messages)) {
            void notifyNative({ body: words.body, path: notice.threadId ? `/chat/${notice.threadId}` : undefined, title: words.title });
        }
    }, []);

    useEffect(() => {
        latest.current = { copy, messages, settings, threadId };

        const notice = pending.current;

        if (!notice) {
            return;
        }

        if (notice.threadId !== undefined && notice.threadId !== threadId) {
            fire();

            return;
        }

        pending.current = { messages, threadId: notice.threadId ?? threadId };

        if (ownReplyOutcome(messages) !== undefined) {
            fire();
        }
    });

    useEffect(() => fire, [fire]);

    return useCallback(
        (durationMs: number): void => {
            if (!shouldNotifyReplyFinished(durationMs, document.hidden)) {
                return;
            }

            fire();
            pending.current = { messages: latest.current.messages, threadId: latest.current.threadId };

            if (ownReplyOutcome(latest.current.messages) !== undefined) {
                fire();

                return;
            }

            timer.current = setTimeout(fire, SETTLE_MS);
        },
        [fire],
    );
};

export default useReplyReadyNotice;
