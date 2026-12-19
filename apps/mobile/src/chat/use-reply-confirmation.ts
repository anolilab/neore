import { useCallback, useEffect, useRef, useState } from "react";

import type { Confirmation, ConfirmPageFetch } from "./reply-confirmation";
import { CONFIRM_READ_INTERVAL_MS, readAllReplyStates, tallyChecks } from "./reply-confirmation";

interface ReplyConfirmationOptions {
    fetchPage: ConfirmPageFetch;

    /**
     * The chat is not on screen (another screen over it) or the app is in the background: no check runs, since nobody
     * sees its result. The checks go on from where they were when it is shown again.
     */
    isPaused?: boolean;

    /**
     * How the checks of a confirmation that `announces` ended: its reply was `confirmed` in the chat, or could not be (given up
     * after the last check). Called once for each such confirmation.
     */
    onAnnounce?: (outcome: "confirmed" | "unconfirmed") => void;
    /** A reply's checks ended, whether it settled or was given up: the screen can clear what it was waiting on. */
    onEnded: () => void;
    /** The chat can no longer be read: the screen clears it and forgets its saved copy. */
    onRefused: (threadId: string) => void;
    threadId: string | undefined;
}

/**
 * The checks after each send. Each send's reply is checked on a timer until its server copy is final. A later send does
 * not end an earlier one's checks. The history is re-read while a reply's checks wait, and again when they settle.
 */
export const useReplyConfirmation = ({ fetchPage, isPaused = false, onAnnounce, onEnded, onRefused, threadId }: ReplyConfirmationOptions) => {
    const [confirmations, setConfirmations] = useState<Confirmation[]>([]);
    const [confirmTick, setConfirmTick] = useState(0);
    // Checks made so far for each reply, by message id: kept here so a new send does not restart an earlier reply's count.
    const confirmReads = useRef(new Map<string, number>());
    const isAwaitingReply = confirmations.some((confirmation) => confirmation.threadId === threadId && confirmation.holdsSend);

    useEffect(() => {
        if (threadId === undefined || isPaused) {
            return undefined;
        }

        const own = confirmations.filter((confirmation) => confirmation.threadId === threadId);

        if (own.length === 0) {
            return undefined;
        }

        let isActive = true;
        let isChecking = false;

        const check = async () => {
            if (isChecking) {
                return;
            }

            isChecking = true;
            // A check that outlives its effect stops between pages, rather than fetching the rest of its walk.
            const outcomes = await readAllReplyStates(fetchPage, threadId, own, () => isActive);

            isChecking = false;

            if (!isActive) {
                return;
            }

            if (outcomes.some((outcome) => outcome.isChatRefused)) {
                onRefused(threadId);
                setConfirmations((current) => current.filter((confirmation) => confirmation.threadId !== threadId));

                return;
            }

            const { ended, holdEnds, isRefreshDue } = tallyChecks(outcomes, confirmReads.current);

            if (ended.size > 0) {
                onEnded();
            }

            for (const { confirmation, state } of outcomes) {
                if (confirmation.announces === true && ended.has(confirmation.messageId)) {
                    onAnnounce?.(state === "settled" ? "confirmed" : "unconfirmed");
                }
            }

            if (ended.size > 0 || holdEnds.size > 0) {
                setConfirmations((current) =>
                    current
                        .filter((confirmation) => !ended.has(confirmation.messageId))
                        .map((confirmation) => {
                            if (!holdEnds.has(confirmation.messageId)) {
                                return confirmation;
                            }

                            return { ...confirmation, holdsSend: false };
                        }),
                );
            }

            if (isRefreshDue) {
                // Re-reads the history: the server's copy of a settled reply, or of one still waiting, is shown.
                setConfirmTick((tick) => tick + 1);
            }
        };

        const timer = setInterval(check, CONFIRM_READ_INTERVAL_MS);

        return () => {
            isActive = false;
            clearInterval(timer);
        };
    }, [confirmations, fetchPage, isPaused, onAnnounce, onEnded, onRefused, threadId]);

    const addConfirmation = useCallback((confirmation: Confirmation) => {
        setConfirmations((current) => [...current, confirmation]);
    }, []);

    return { addConfirmation, confirmTick, isAwaitingReply };
};
