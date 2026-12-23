import { useEffect, useRef, useState } from "react";

import { createInFlightGate } from "./collections/in-flight-gate";
import type { ActiveReply, StopClient } from "./stop-reply";
import { stopReply, watchActiveReply } from "./stop-reply";
import { stopText } from "./stop-text";

interface Scoped<T> {
    threadId: string;
    value: T;
}

export interface StopReplyState {
    /** Counts replies that left the chat (finished or stopped): the screen reads the saved messages again on each. */
    endedCount: number;
    isRunning: boolean;
    isStopping: boolean;
    /** What the server said of the last Stop, until the next one or the next reply. */
    notice: string | undefined;
    stop: () => Promise<void>;
}

/** The running reply of the chat on screen and its Stop. `threadId` is undefined until the chat can be read. */
export const useStopReply = ({
    announce,
    getClient,
    threadId,
}: {
    announce: (message: string) => void;
    getClient: () => StopClient;
    threadId: string | undefined;
}): StopReplyState => {
    // Each value names the chat it is of: another chat's answer never shows here.
    const [live, setLive] = useState<Scoped<ActiveReply | undefined>>();
    const [said, setSaid] = useState<Scoped<string | undefined>>();
    const [endedCount, setEndedCount] = useState(0);
    const [isStopping, setIsStopping] = useState(false);
    // Two presses before the next render send one Stop.
    const [gate] = useState(createInFlightGate);
    const streamId = useRef<string | undefined>(undefined);

    useEffect(() => {
        if (threadId === undefined) {
            return undefined;
        }

        streamId.current = undefined;

        const unsubscribe = watchActiveReply(getClient(), threadId, (reply) => {
            const previous = streamId.current;

            streamId.current = reply?.streamId;
            setLive({ threadId, value: reply });

            if (previous !== undefined && previous !== reply?.streamId) {
                setEndedCount((count) => count + 1);
            }

            // A new reply: what was said of the one before no longer holds.
            if (reply !== undefined && previous !== reply.streamId) {
                setSaid(undefined);
            }
        });

        return () => {
            unsubscribe();
            setLive(undefined);
        };
        // `getClient` answers the one client of the app.
    }, [threadId]);

    const reply = live !== undefined && live.threadId === threadId ? live.value : undefined;

    const stop = async (): Promise<void> => {
        if (threadId === undefined || reply === undefined || !gate.enter()) {
            return;
        }

        setIsStopping(true);
        setSaid(undefined);

        // `stopReply` never rejects: every failure comes back as words.
        const message = await stopReply(getClient(), { reply, text: stopText(), threadId });

        gate.leave();
        setIsStopping(false);
        setSaid({ threadId, value: message });

        if (message !== undefined) {
            announce(message);
        }
    };

    return { endedCount, isRunning: reply !== undefined, isStopping, notice: said?.threadId === threadId ? said?.value : undefined, stop };
};
