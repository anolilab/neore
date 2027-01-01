import type { DraftFrom } from "@neore/backend/not-typed-text";
import type { RefObject } from "react";
import { useEffect, useEffectEvent, useRef } from "react";
import { create } from "zustand";

import { onSessionSwitchClear } from "./composer-drafts";

/**
 * The messages the plain message boxes (a coding agent's and a worker's) send themselves, by thread and beyond the box: a box goes when
 * another chat is opened, and the answer to what it sent can come after that. The id is kept for the text, so sending the same text again
 * is the same message to the backend, whichever box sends it; a refused message goes back to the box of its thread that is open, or to the
 * next one.
 */
interface DirectSend {
    id: string;
    /** Posted and not answered yet. */
    isInFlight: boolean;
    /** A send under the id failed in a way that does not say the backend refused it, so it may have run. */
    mayBeTaken: boolean;
    text: string;
}

/** A message that came back after the box that sent it was gone. */
export interface ReturnedSend {
    /** Where the text came from, when it begins with words the person did not write. */
    draftFrom?: DraftFrom;
    error: unknown;
    text: string;
}

/** Messages that wait for the next box of their thread, oldest first. */
const waiting = new Map<string, ReturnedSend[]>();

const useDirectSendStore = create<{ sends: Readonly<Record<string, ReadonlyArray<DirectSend>>> }>()((set) => {
    // One account's messages never come back to the next one's box.
    onSessionSwitchClear((phase) => {
        if (phase === "before") {
            return;
        }

        waiting.clear();
        set({ sends: {} });
    });

    return { sends: {} };
});

const sendsOf = (threadId: string): ReadonlyArray<DirectSend> => useDirectSendStore.getState().sends[threadId] ?? [];

const setSends = (threadId: string, next: ReadonlyArray<DirectSend>): void => {
    useDirectSendStore.setState(({ sends }) => {
        return { sends: { ...sends, [threadId]: next } };
    });
};

/** The open box of each thread. */
const boxes = new Map<string, (returned: ReturnedSend) => void>();

/** The earlier try of `text` in the thread, when it was not answered as sent. */
export const directSendOf = (threadId: string, text: string): DirectSend | undefined => sendsOf(threadId).find((send) => send.text === text);

/** Whether a message of the thread may have been taken although its answer never came. */
export const useMayBeTaken = (threadId: string): boolean => useDirectSendStore((state) => state.sends[threadId]?.some((send) => send.mayBeTaken) === true);

/** `text` is being sent: under the id of its earlier try, or a new one. Another text's try that is over is forgotten. */
export const beginDirectSend = (threadId: string, text: string): DirectSend => {
    const send = { ...(directSendOf(threadId, text) ?? { id: crypto.randomUUID(), mayBeTaken: false, text }), isInFlight: true };

    setSends(threadId, [...sendsOf(threadId).filter((other) => other.isInFlight && other.id !== send.id), send]);

    return send;
};

/** The message is the backend's, or was handed on under its id: the same text sent again is a new message. */
export const settleDirectSend = (threadId: string, id: string): void => {
    setSends(
        threadId,
        sendsOf(threadId).filter((send) => send.id !== id),
    );
};

export const refuseDirectSend = (threadId: string, id: string, mayBeTaken: boolean): void => {
    setSends(
        threadId,
        sendsOf(threadId).map((send) => (send.id === id ? { ...send, isInFlight: false, mayBeTaken } : send)),
    );
};

/**
 * Gives a refused message back to its thread, for a box that is gone. Nothing when the message was sent after all (another box repeated it)
 * or its account has left. Returns whether an open box took it; otherwise the next one does.
 */
export const returnDirectSend = (threadId: string, returned: ReturnedSend): boolean => {
    if (directSendOf(threadId, returned.text) === undefined) {
        return true;
    }

    const box = boxes.get(threadId);

    if (box === undefined) {
        waiting.set(threadId, [...(waiting.get(threadId) ?? []), returned]);

        return false;
    }

    box(returned);

    return true;
};

/** Takes the thread's returned messages while the box is open. The ref says that the box is gone, for an answer that comes later. */
export const useReturnedSends = (threadId: string, onReturned: (returned: ReturnedSend) => void): RefObject<boolean> => {
    const isGone = useRef(false);
    const take = useEffectEvent(onReturned);

    useEffect(() => {
        const box = (returned: ReturnedSend): void => take(returned);
        const kept = waiting.get(threadId) ?? [];

        isGone.current = false;
        boxes.set(threadId, box);
        waiting.delete(threadId);

        for (const returned of kept) {
            take(returned);
        }

        return () => {
            isGone.current = true;

            if (boxes.get(threadId) === box) {
                boxes.delete(threadId);
            }
        };
    }, [threadId]);

    return isGone;
};

/** What a box holds once a returned message is back in it: ahead of what was typed since, and once when it is there already. */
export const withReturned = (box: string, text: string): string => (box.trim() === text ? box : [text, box].filter((part) => part.trim() !== "").join("\n\n"));
