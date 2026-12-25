import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";

import { settleQuietly } from "@/offline/quietly";

/** The slice of the client this uses, so tests can fake it. */
export type MarkViewedClient = Pick<LunoraClient, "mutation">;

/** The owner-only fields of the chat, as the server reads it. A chat shared with the person has none of them. */
export interface ViewedChat {
    lastReplyAt?: number | null;
    lastViewedAt?: number | null;
    /** Set on a locked chat the phone has no proof for: the server shows it as a stub. */
    lockedAt?: number | null;
    status?: string;
}

export interface ViewContext {
    chat: ViewedChat | undefined;
    isAppActive: boolean;
    isFocused: boolean;
    /** A reply of this chat is running or being sent from this screen. */
    isRunning: boolean;
}

/** Whether the person is looking at a finished reply they have not seen. The same unread rule as the list row (`memberStateOf`). */
const shouldMarkViewed = ({ chat, isAppActive, isFocused, isRunning }: ViewContext): boolean =>
    chat !== undefined
    && isFocused
    && isAppActive
    && !isRunning
    && chat.status !== "running"
    && (chat.lockedAt === undefined || chat.lockedAt === null)
    && chat.lastReplyAt !== undefined
    && chat.lastReplyAt !== null
    && chat.lastReplyAt > (chat.lastViewedAt ?? 0);

/** The write: online only, so offline it fails at once and is never queued and replayed on reconnect. */
export const markChatViewed = async (client: MarkViewedClient, threadId: string): Promise<unknown> =>
    await client.mutation(api.chat.thread_state.markThreadViewed, { threadId: threadId as Id<"threads"> }, { onlineOnly: true });

/**
 * One call per new reply: a reply already asked for is not asked for again while the screen re-renders. A failed call
 * (offline, rate limited) says nothing and is forgotten, so the next time the chat is seen asks again; nothing retries by itself.
 */
export const createViewMarker = (mark: (threadId: string) => Promise<unknown>) => {
    const asked = new Map<string, number>();

    return (threadId: string, context: ViewContext): void => {
        const replyAt = context.chat?.lastReplyAt;

        if (replyAt === undefined || replyAt === null || !shouldMarkViewed(context) || asked.get(threadId) === replyAt) {
            return;
        }

        asked.set(threadId, replyAt);
        settleQuietly(async () => {
            try {
                await mark(threadId);
            } catch {
                if (asked.get(threadId) === replyAt) {
                    asked.delete(threadId);
                }
            }
        });
    };
};
