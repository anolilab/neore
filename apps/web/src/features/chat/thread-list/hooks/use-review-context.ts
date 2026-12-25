import { useMemo, useState } from "react";

import type { ReviewContext } from "../lib/derived-sections";
import { isToReview } from "../lib/derived-sections";
import type { BranchNode } from "../types";

/**
 * What decides the To review section. Opening an unread chat reads it, which takes it out of the section: it keeps its row until the
 * person opens another chat, so the row they just clicked does not jump away.
 *
 * `threads` is undefined while there is no list. The stored copy (`isPlaceholderData`) knows a chat's last reply but not whether it was
 * read, so nothing asks for a review, and nothing is held, until the live list answers.
 */
export const useReviewContext = (
    threads: ReadonlyArray<BranchNode> | undefined,
    openThreadId: string | undefined,
    { isPlaceholderData, recentSince }: { isPlaceholderData: boolean; recentSince: number },
): ReviewContext => {
    const since = isPlaceholderData ? Infinity : recentSince;
    const [hold, setHold] = useState<{ openThreadId?: string; replyAt?: number }>({});
    const openThread = openThreadId === undefined ? undefined : threads?.find((thread) => thread.threadId === openThreadId);
    const isOpenUnread = openThread !== undefined && isToReview(openThread, { since });

    // Adjusted during render, from the read state the chat had before it was opened. Any other chat ends the hold, one this list does
    // not show (a branch, a shared chat) included.
    if (threads && !isPlaceholderData && hold.openThreadId !== openThreadId) {
        setHold({ openThreadId, replyAt: isOpenUnread ? openThread.lastReplyAt : undefined });
    }

    const heldReplyAt = hold.openThreadId === openThreadId ? hold.replyAt : undefined;
    // Only a chat that is held or not marked read yet matters to the sections, so the groups are not rebuilt on every other switch.
    const readingThreadId = isOpenUnread || heldReplyAt !== undefined ? openThreadId : undefined;

    return useMemo(() => {
        return { heldReplyAt, openThreadId: readingThreadId, since };
    }, [heldReplyAt, readingThreadId, since]);
};
