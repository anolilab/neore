import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { useEffect, useState } from "react";

import type { MarkViewedClient, ViewedChat } from "./mark-viewed";
import { createViewMarker, markChatViewed } from "./mark-viewed";

/**
 * Opening a chat, or a reply finishing in the open one, marks it read, as the web does. It follows the chat live for the
 * owner-only fields and asks only while the chat is on screen with the app in the front. `threadId` is undefined until the
 * chat can be read; `getClient` answers the one client of the app.
 */
export const useMarkViewed = ({
    getClient,
    isAppActive,
    isFocused,
    isReplying,
    isSending,
    threadId,
}: {
    getClient: () => MarkViewedClient & Pick<LunoraClient, "subscribe">;
    isAppActive: boolean;
    isFocused: boolean;
    /** A reply of the chat runs on the server. */
    isReplying: boolean;
    /** A send of this screen is in flight. */
    isSending: boolean;
    threadId: string | undefined;
}): void => {
    // Each value names the chat it is of: another chat's fields never mark this one.
    const [live, setLive] = useState<{ chat: ViewedChat; threadId: string }>();
    const [mark] = useState(() => createViewMarker(async (id) => await markChatViewed(getClient(), id)));

    useEffect(() => {
        if (threadId === undefined) {
            return undefined;
        }

        return getClient().subscribe(
            api.chat.functions.getThread,
            { threadId: threadId as Id<"threads"> },
            // The client passes no value while it reloads its queries for a new sign-in: the last answer stands until the next.
            (chat: ViewedChat | null | undefined) => {
                if (chat !== undefined) {
                    setLive(chat === null ? undefined : { chat, threadId });
                }
            },
            // A refusal or a lapsed sign-in marks nothing: the chat keeps its last answer.
            { onError: () => {} },
        );
        // `getClient` answers the one client of the app.
    }, [threadId]);

    const chat = live !== undefined && live.threadId === threadId ? live.chat : undefined;
    const isRunning = isReplying || isSending;

    useEffect(() => {
        if (threadId !== undefined) {
            mark(threadId, { chat, isAppActive, isFocused, isRunning });
        }
    }, [chat, isAppActive, isFocused, isRunning, mark, threadId]);
};
