/**
 * Stamps a chat with the time of the last event of a pull request it is linked to (`threads.pullRequestEventAt`): a new link, a change
 * of the request's state, or its merge. The chat list reads it to bring a settled chat back (`@neore/client-runtime`, `thread-settle.ts`).
 *
 * A trigger, because links are written in many places (attach, link by hand, a run that opens one, the state refresh, the watch). A poll
 * that found nothing new changes none of the compared columns, so it stamps nothing. A chat that is gone or going is left alone.
 */
import type { TriggerBuilder, TriggerCtx } from "lunorash/server";

interface LinkRow {
    mergedAt?: number;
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

export const pullRequestEventTriggers = (t: TriggerBuilder) => {
    return {
        pullRequestLinked: t.afterInsert(async (context, event) => {
            await stampChat(context, (event.doc as unknown as LinkRow).threadId);
        }),
        pullRequestMoved: t.afterUpdate(async (context, event) => {
            const doc = event.doc as unknown as LinkRow;

            if (isPullRequestEvent(event.previous as unknown as LinkRow, doc)) {
                await stampChat(context, doc.threadId);
            }
        }),
    };
};
