/**
 * The `threads` trigger that keeps a share card (`share-card.ts`) in step with its chat. Shard-local: it reads the thread fields the
 * write carries and schedules through the transaction's scheduler, so a reply costs no D1 statement. The job it schedules
 * (`share-card-jobs.ts#syncShareCard`) does the one `.global()` patch, and only when something changed.
 *
 * - A chat with no card (`shareCard` unset) returns before anything else: no read, no schedule.
 * - A rename, or a lock, trash, deletion or temporary flip (which must take a title OFF the card): the job runs at once, retried until
 *   it lands, and a failed schedule fails the write.
 * - A reply (`lastReplyAt`): debounced. `shareCard` holds the due time of the one job already waiting (0 = none); a reply inside the
 *   window schedules nothing, and the job reads the thread when it runs, so the last reply of a burst is the one it records. The stamp is set
 *   after the schedule succeeded, so a failed schedule never leaves a stamp that blocks the next one.
 *
 * `internal` is imported when the trigger fires, not at load (`thread-search-triggers.ts` explains why).
 */
import type { TriggerBuilder } from "lunorash/server";

import { CLEANUP_RETRY } from "./thread-search-triggers";

/** One activity job per this window and chat. */
export const CARD_ACTIVITY_DEBOUNCE_MS = 60_000;

interface CardRow {
    deleted?: boolean;
    deletingAt?: number;
    isTemporary?: boolean;
    lastReplyAt?: number;
    lockedAt?: number | null;
    shareCard?: number;
    title?: string;
    updatedAt?: number;
    userId?: string;
}

/** Pure: whether a write changed what a card shows of the chat's state (its title, or whether the title may be shown at all). */
export const visibilityChanged = (previous: CardRow, doc: CardRow): boolean =>
    previous.title !== doc.title ||
    (previous.lockedAt ?? null) !== (doc.lockedAt ?? null) ||
    previous.isTemporary !== doc.isTemporary ||
    previous.deleted !== doc.deleted ||
    previous.deletingAt !== doc.deletingAt;

export const shareCardTriggers = (t: TriggerBuilder) => {
    return {
        shareCardUpdate: t.afterUpdate(async (context, event) => {
            const doc = event.doc as unknown as CardRow;

            if (doc.shareCard === undefined || doc.userId === undefined) {
                return;
            }

            const previous = event.previous as unknown as CardRow;
            const moved = visibilityChanged(previous, doc);

            // A chat with no reply shows its `updatedAt` as its activity (`cardFields`), so that moving counts as activity for it.
            const activity = previous.lastReplyAt !== doc.lastReplyAt || (doc.lastReplyAt === undefined && previous.updatedAt !== doc.updatedAt);

            if (!moved && !activity) {
                return;
            }

            const now = Date.now();

            // A reply inside the window of a job already waiting: that job will read this one too.
            if (!moved && doc.shareCard > now) {
                return;
            }

            const { internal } = await import("../_generated/internal");

            // A rename or a state flip that takes a title off the card must land: a chat made temporary or locked keeps its grants, so a
            // card that kept the title would show it to them. The job is retried until it succeeds, and a failed handoff is thrown, not
            // swallowed. A throw does NOT roll the write back (the scheduler is handed the job after the thread update commits), so it is
            // a signal, not a guarantee: the housekeeping pass (`share-card-jobs.ts#reconcileShareCards`) repairs a card whose job was lost.
            if (moved) {
                await context.scheduler.runAfter(
                    0,
                    internal.agent.share_card_jobs.syncShareCard,
                    { threadId: event.id },
                    { retry: CLEANUP_RETRY, shardKey: doc.userId },
                );

                return;
            }

            try {
                await context.scheduler.runAfter(
                    CARD_ACTIVITY_DEBOUNCE_MS,
                    internal.agent.share_card_jobs.syncShareCard,
                    { threadId: event.id },
                    { retry: CLEANUP_RETRY, shardKey: doc.userId },
                );
                await context.db.patch("threads", event.id, { shareCard: now + CARD_ACTIVITY_DEBOUNCE_MS });
            } catch (error) {
                // Only a reply's activity time: derived data, and the next reply queues it again.
                console.warn("[agent/share-card] Could not schedule the share card update:", error);
            }
        }),
    };
};
