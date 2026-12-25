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
    /** Its pull request brought the chat back from a snooze: looking at it takes the note off its row. */
    snoozeWake?: { at: number } | null;
    status?: string;
}

export interface ViewContext {
    chat: ViewedChat | undefined;
    isAppActive: boolean;
    isFocused: boolean;
    /** A reply of this chat is running or being sent from this screen. */
    isRunning: boolean;
}

/** When what the person has not seen yet came: a reply, or the end of a snooze. Undefined when there is neither. */
const unseenSince = (chat: ViewedChat): number | undefined => {
    const replyAt = (chat.lastReplyAt ?? 0) > (chat.lastViewedAt ?? 0) ? (chat.lastReplyAt ?? 0) : 0;
    const latest = Math.max(replyAt, chat.snoozeWake?.at ?? 0);

    return latest > 0 ? latest : undefined;
};

/** Whether the person is looking at something they have not seen in a chat at rest. The same unread rule as the list row (`memberStateOf`). */
const shouldMarkViewed = ({ chat, isAppActive, isFocused, isRunning }: ViewContext): boolean =>
    chat !== undefined
    && isFocused
    && isAppActive
    && !isRunning
    && chat.status !== "running"
    && (chat.lockedAt === undefined || chat.lockedAt === null)
    && unseenSince(chat) !== undefined;

/** The write: online only, so offline it fails at once and is never queued and replayed on reconnect. */
export const markChatViewed = async (client: MarkViewedClient, threadId: string): Promise<unknown> =>
    await client.mutation(api.chat.thread_state.markThreadViewed, { threadId: threadId as Id<"threads"> }, { onlineOnly: true });

/**
 * One call per new reply (or end of a snooze): one already asked for is not asked for again while the screen re-renders. A failed call
 * (offline, rate limited) says nothing and is forgotten, so the next time the chat is seen asks again; nothing retries by itself.
 */
export const createViewMarker = (mark: (threadId: string) => Promise<unknown>) => {
    const asked = new Map<string, number>();

    return (threadId: string, context: ViewContext): void => {
        const since = context.chat && unseenSince(context.chat);

        if (since === undefined || !shouldMarkViewed(context) || asked.get(threadId) === since) {
            return;
        }

        asked.set(threadId, since);
        settleQuietly(async () => {
            try {
                await mark(threadId);
            } catch {
                if (asked.get(threadId) === since) {
                    asked.delete(threadId);
                }
            }
        });
    };
};
