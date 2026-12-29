/** Whether the owner of a chat has seen its latest reply. Pure: `schema.ts` loads it through the `threads` triggers. */

/** How long a merged chat stays after its owner read the reply that kept it: opening it must not archive it before they can answer. */
export const READ_GRACE_MS = 10 * 60 * 1000;

export const hasUnreadReply = ({ lastReplyAt, lastViewedAt }: { lastReplyAt?: number; lastViewedAt?: number }): boolean =>
    lastReplyAt !== undefined && lastReplyAt > (lastViewedAt ?? 0);
