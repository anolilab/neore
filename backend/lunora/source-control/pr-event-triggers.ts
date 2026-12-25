/**
 * Stamps a chat with the time of the last event of a pull request it is linked to (`threads.pullRequestEventAt`): a new link, a change
 * of the request's state, or its merge. The chat list reads it to bring a settled chat back (`@neore/client-runtime`, `thread-settle.ts`).
 *
 * A trigger, because links are written in many places (attach, link by hand, a run that opens one, the state refresh, the watch). A poll
 * that found nothing new changes none of the compared columns, so it stamps nothing. A chat that is gone or going is left alone.
 *
 * For the same reason a chat that is snoozed until the request changes comes back here when any of those writers records its end: the chat
 * does not wait for the snooze's own next read (`pr-snooze-poll.ts`).
 */
import type { TriggerBuilder, TriggerCtx } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { wokenThreadFields } from "../chat/lib/snooze-wake";
import { patchRow } from "../lib/patch";

interface LinkRow {
    mergedAt?: number;
    number: number;
    repository: string;
    snooze?: { since: number };
    state?: string;
    threadId: string;
}

const stampChat = async (context: TriggerCtx, threadId: string): Promise<void> => {
    const thread = await context.db.get("threads", threadId);

    if (thread !== null && thread.deletingAt === undefined) {
        await context.db.patch("threads", threadId, { pullRequestEventAt: Date.now() });
    }
};

/** Pure: whether a write of a link is news. The first read of the state after the link was made is not: the link itself was. */
export const isPullRequestEvent = (previous: LinkRow, doc: LinkRow): boolean =>
    (previous.state !== undefined && previous.state !== doc.state) || (previous.mergedAt === undefined && doc.mergedAt !== undefined);

/** Wakes the chat that waits on this link once its pull request is recorded as ended. Its other links are let go at their next poll. */
const wakeSnoozed = async (context: TriggerCtx, previous: LinkRow, doc: LinkRow): Promise<void> => {
    const merged = doc.mergedAt !== undefined || doc.state === "merged";

    // A link that was let go in this same write carries no snooze any more: whoever wrote it has dealt with the chat.
    if (doc.snooze === undefined || (!merged && doc.state !== "closed") || (previous.state === doc.state && previous.mergedAt === doc.mergedAt)) {
        return;
    }

    const thread = await context.db.get("threads", doc.threadId);

    if (thread !== null && thread.deletingAt === undefined && thread.snoozePullRequestSince === doc.snooze.since) {
        const reason = merged ? ("merged" as const) : ("closed" as const);

        await patchRow(
            context.db,
            "threads",
            thread as { _id: Id<"threads"> },
            wokenThreadFields(thread, { number: doc.number, reason, repository: doc.repository }, Date.now()),
        );
    }
};

export const pullRequestEventTriggers = (t: TriggerBuilder) => {
    return {
        pullRequestLinked: t.afterInsert(async (context, event) => {
            await stampChat(context, (event.doc as unknown as LinkRow).threadId);
        }),
        pullRequestMoved: t.afterUpdate(async (context, event) => {
            const doc = event.doc as unknown as LinkRow;
            const previous = event.previous as unknown as LinkRow;

            if (isPullRequestEvent(previous, doc)) {
                await stampChat(context, doc.threadId);
            }

            await wakeSnoozed(context, previous, doc);
        }),
    };
};
