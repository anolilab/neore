/**
 * Tries a chat's owed merged-pull-request archive when its reply has ended, and again once its owner has read that reply
 * (`auto-archive.ts#archiveOwedMergesAfterReply`). An attempt made while the agent replies, or while its reply is unread, answers
 * `busy`; without this, only a later read of the pull request would try again.
 *
 * The `threads` trigger fires when the chat comes to rest (`endsReply`): a finished, failed or stopped reply or edit, a timeout, a
 * goal's or a host turn's end. A rate-limit or a person's pause keeps the chat `running`; an approval pause rests it, and the waiting
 * request keeps it. It also fires when the owner sees the reply of a chat at rest.
 *
 * Cost: every thread update makes this comparison and reads nothing. A chat that owes a merge (`mergeOwed`) and comes to rest, or is
 * read, schedules one job, which reads the chat, the owner's settings, the chat's links (every page) and the archive guards.
 *
 * Not covered, so the next read of the pull request tries again:
 * - a second reply running beside the one that rested the chat, when it fails (it records no reply and the chat is already at rest);
 * - a hold that lapses with no reply ending: an approval request or a guest link that expires;
 * - a hand-off the scheduler refused (logged).
 *
 * The attempt is scheduled, so it never fails or delays the write that ends the reply.
 */
import type { Infer, TriggerBuilder } from "lunorash/server";

import { hasUnreadReply } from "./reply-read";
import { scheduleOrLog } from "./trigger-schedule";
import type { vThreadStatus } from "./validators";

type ThreadStatus = Infer<typeof vThreadStatus>;

/**
 * Where a status stands in a reply's life. `unsettled`: a reply runs, or has just ended and a reset to `active` follows (`abort` after a
 * stop, `finish` after an edit's reply). `rested`: the chat is open with no reply. A `Record`, so a new status forces a decision here.
 */
const REPLY_PHASE: Record<ThreadStatus, "closed" | "rested" | "unsettled"> = {
    abort: "unsettled",
    active: "rested",
    archived: "closed",
    error: "rested",
    finish: "unsettled",
    running: "unsettled",
};

interface ReplyState {
    lastReplyAt?: number;
    status: ThreadStatus;
}

/**
 * Whether a thread write ended a reply: the chat rests after an unsettled status, or records a finished reply while at rest (a second
 * reply in a chat another one already rested). A closed chat never qualifies.
 */
export const endsReply = (previous: ReplyState, next: ReplyState): boolean =>
    REPLY_PHASE[next.status] === "rested" && (REPLY_PHASE[previous.status] === "unsettled" || previous.lastReplyAt !== next.lastReplyAt);

interface ThreadRow extends ReplyState {
    lastViewedAt?: number;
    mergeOwed?: boolean;
    userId?: string;
}

export const mergedArchiveTriggers = (t: TriggerBuilder) => {
    return {
        mergedArchiveReplyEnd: t.afterUpdate(async (context, event) => {
            const doc = event.doc as unknown as ThreadRow;

            if (doc.mergeOwed !== true || doc.userId === undefined) {
                return;
            }

            const previous = event.previous as unknown as ThreadRow;
            const wasRead = REPLY_PHASE[doc.status] === "rested" && hasUnreadReply(previous) && !hasUnreadReply(doc);

            if (!wasRead && !endsReply(previous, doc)) {
                return;
            }

            await scheduleOrLog(
                context,
                "[agent/merged-archive] Could not schedule the archive of a chat whose reply ended or was read:",
                (internal) => internal.agent.auto_archive.archiveOwedMergesAfterReply,
                { threadId: event.id },
                { shardKey: doc.userId },
            );
        }),
    };
};
