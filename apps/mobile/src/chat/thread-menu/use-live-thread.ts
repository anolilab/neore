import type { LunoraClient, ReturnOf } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { useEffect, useEffectEvent, useState } from "react";

export type LiveThread = NonNullable<ReturnOf<typeof api.chat.functions.getThread>>;

export type ThreadClient = Pick<LunoraClient, "subscribe">;

interface Live {
    answeredAt: number;
    thread: LiveThread | undefined;
    threadId: string;
}

/**
 * The chat as the server shows it, followed live. A locked chat reads as none: the server sends no title for it and the phone has no unlock flow. `answeredAt`
 * is when the chat last answered. `onGone` hears of a chat the server no longer shows, or one that is being deleted. With no `threadId` nothing is followed.
 */
export const useLiveThread = (client: () => ThreadClient, threadId: string | undefined, onGone?: (threadId: string) => void): { answeredAt: number; thread: LiveThread | undefined } => {
    const [live, setLive] = useState<Live>();
    const tellGone = useEffectEvent((goneId: string) => onGone?.(goneId));

    useEffect(() => {
        if (threadId === undefined) {
            return undefined;
        }

        return client().subscribe(
            api.chat.functions.getThread,
            { threadId: threadId as Id<"threads"> },
            // A reload gap passes no value: the last answer stands until the next.
            (thread: LiveThread | null | undefined) => {
                if (thread === undefined) {
                    return;
                }

                setLive({ answeredAt: Date.now(), thread: thread ?? undefined, threadId });

                if (thread === null || (thread.deletingAt !== undefined && thread.deletingAt !== null)) {
                    tellGone(threadId);
                }
            },
            { onError: () => setLive(undefined) },
        );
        // `client` answers the one client of the app.
    }, [client, threadId]);

    const isCurrent = live !== undefined && live.threadId === threadId;

    return { answeredAt: isCurrent ? live.answeredAt : 0, thread: isCurrent && !live.thread?.lockedAt ? live.thread : undefined };
};
