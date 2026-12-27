import type { ThreadClient } from "@/chat/thread-menu/use-live-thread";
import { useLiveThread } from "@/chat/thread-menu/use-live-thread";

/**
 * Whether the commit may be offered for this chat: its OWNER, and not while it is locked (the live read of the chat, `useLiveThread`, shows a locked chat as
 * none). False until the chat has been read, and again once the server no longer shows it. With no `threadId` (the chat is not one this is asked for) nothing is
 * followed and the answer is false.
 */
export const useCanCommitThread = (client: () => ThreadClient, accountId: string | undefined, threadId: string | undefined): boolean => {
    const { thread } = useLiveThread(client, threadId);

    return thread !== undefined && accountId !== undefined && thread.userId === accountId;
};
