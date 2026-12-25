/**
 * Chats the person marked as unread, by the reply that was marked. An open chat marks its newest reply as seen by itself
 * (`thread.tsx`), which would undo the mark at once: it leaves a reply noted here alone until the chat is left.
 */
const kept = new Map<string, number>();

export const keepUnread = (threadId: string, replyAt: number): void => {
    kept.set(threadId, replyAt);
};

export const isKeptUnread = (threadId: string, replyAt: number | undefined): boolean => replyAt !== undefined && kept.get(threadId) === replyAt;

/** Called as a chat is opened and left, and when marking failed: from then on its replies are marked as seen as usual. */
export const releaseUnread = (threadId: string): void => {
    kept.delete(threadId);
};
