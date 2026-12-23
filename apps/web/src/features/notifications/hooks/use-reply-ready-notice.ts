import type { PushEventSettings } from "@neore/backend/notifications/push-events";
import { useCallback, useEffect, useRef } from "react";

import { notifyNative, shouldNotifyReplyFinished } from "@/lib/native/bridge";

import type { ToastMessage } from "../lib/chat-toasts";
import { replyAlertWanted, replySettled } from "../lib/chat-toasts";

/** How long a stream's end waits for its reply to be written before the notice is decided anyway (as `use-chat-run-toasts.ts`). */
const SETTLE_MS = 2000;

interface ReplyReadyNoticeInput {
    /** The notice's words, translated in render by the caller. */
    copy: { body: string; title: string };
    messages: ReadonlyArray<ToastMessage>;
    settings: PushEventSettings | null | undefined;
    threadId: string | undefined;
}

/**
 * The desktop shell's "reply ready" notice for a stream that ended. Whether it is wanted depends on how the reply ended
 * (`replyAlertWanted`: failed or finished), and a stream can end before its reply is written to the thread, so a reply that
 * is still `streaming` is waited for (up to {@link SETTLE_MS}) instead of being judged by the turn before it.
 *
 * Returns `announce(durationMs)`, which the caller invokes when a stream ends.
 */
const useReplyReadyNotice = ({ copy, messages, settings, threadId }: ReplyReadyNoticeInput): ((durationMs: number) => void) => {
    const latest = useRef({ copy, messages, settings, threadId });
    const pending = useRef(false);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    const fire = useCallback((): void => {
        clearTimeout(timer.current);

        if (!pending.current) {
            return;
        }

        pending.current = false;

        const { copy: words, messages: thread, settings: chosen, threadId: id } = latest.current;

        if (replyAlertWanted(chosen, thread)) {
            void notifyNative({ body: words.body, path: id ? `/chat/${id}` : undefined, title: words.title });
        }
    }, []);

    useEffect(() => {
        latest.current = { copy, messages, settings, threadId };

        if (pending.current && replySettled(messages)) {
            fire();
        }
    });

    useEffect(() => () => clearTimeout(timer.current), []);

    return useCallback(
        (durationMs: number): void => {
            if (!shouldNotifyReplyFinished(durationMs, document.hidden)) {
                return;
            }

            pending.current = true;

            if (replySettled(latest.current.messages)) {
                fire();

                return;
            }

            clearTimeout(timer.current);
            timer.current = setTimeout(fire, SETTLE_MS);
        },
        [fire],
    );
};

export default useReplyReadyNotice;
