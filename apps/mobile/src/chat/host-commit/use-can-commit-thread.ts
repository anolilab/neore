import type { LunoraClient, ReturnOf } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { useEffect, useState } from "react";

type Thread = NonNullable<ReturnOf<typeof api.chat.functions.getThread>>;

export type ThreadClient = Pick<LunoraClient, "subscribe">;

/**
 * Whether the commit may be offered for this chat: its OWNER, and not while it is locked (the server sends a locked chat to nobody but the person who
 * unlocks it, and the phone has no unlock flow). False until the chat has been read, and again once the server no longer shows it. With no `threadId` (the
 * chat is not one this is asked for) nothing is followed and the answer is false.
 */
export const useCanCommitThread = (client: () => ThreadClient, accountId: string | undefined, threadId: string | undefined): boolean => {
    const [live, setLive] = useState<{ thread: Thread | undefined; threadId: string }>();

    useEffect(() => {
        if (threadId === undefined) {
            return undefined;
        }

        const stop = client().subscribe(
            api.chat.functions.getThread,
            { threadId: threadId as Id<"threads"> },
            // A reload gap passes no value: the last answer stands until the next.
            (thread: Thread | null | undefined) => {
                if (thread !== undefined) {
                    setLive({ thread: thread ?? undefined, threadId });
                }
            },
            { onError: () => setLive(undefined) },
        );

        return stop;
        // `client` answers the one client of the app.
    }, [threadId]);

    const thread = threadId !== undefined && live?.threadId === threadId ? live.thread : undefined;

    return thread !== undefined && accountId !== undefined && thread.userId === accountId && !thread.lockedAt;
};
