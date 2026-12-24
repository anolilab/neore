/**
 * Tries a chat's owed merged-pull-request archive when its reply has ended (`auto-archive.ts#archiveOwedMergesAfterReply`). An attempt
 * made while the agent replies answers `busy`; without this, only a later read of the pull request would try again.
 *
 * Two triggers, so every way a reply ends passes through here. Only a chat flagged `mergeOwed` costs more than the comparison.
 * - `threads`: the chat rests after `running`, or after the `abort` of a Stop: a finished or failed reply, a timeout, a goal's or a host
 *   turn's end. A rate-limit or a person's pause keeps the chat `running`. An approval pause rests it, and the waiting request keeps it.
 *   `lastReplyAt` covers a second reply that finishes in a chat another reply already rested.
 * - `persistentStreams`: a stopped run saved what it owed (`stoppedAt` removed). The chat may have rested before that, and the attempt
 *   then waited for it.
 *
 * The attempt is scheduled, so it never fails or delays the write that ends the reply. `internal` is imported when a trigger fires, not at
 * load (`thread-search-triggers.ts` explains why).
 */
import type { TriggerBuilder, TriggerCtx } from "lunorash/server";

import type { Id } from "../_generated/dataModel";

const RUN_STATUSES = new Set(["abort", "running"]);
const RESTED_STATUSES = new Set(["active", "error"]);

interface ThreadRow {
    lastReplyAt?: number;
    mergeOwed?: boolean;
    status?: string;
    userId?: string;
}

interface StreamRow {
    stoppedAt?: number;
    threadId: string;
}

/** A failed hand-off is logged: the merge stays owed, and the next read of the pull request tries again. */
const scheduleOwedArchive = async (context: TriggerCtx, threadId: Id<"threads">, userId: string): Promise<void> => {
    try {
        const { internal } = await import("../_generated/internal");

        await context.scheduler.runAfter(0, internal.agent.auto_archive.archiveOwedMergesAfterReply, { threadId }, { shardKey: userId });
    } catch (error) {
        console.warn("[agent/merged-archive] Could not schedule the archive of a chat whose reply ended:", error);
    }
};

export const mergedArchiveThreadTriggers = (t: TriggerBuilder) => {
    return {
        mergedArchiveReplyEnd: t.afterUpdate(async (context, event) => {
            const doc = event.doc as unknown as ThreadRow;

            if (doc.mergeOwed !== true || doc.userId === undefined || !RESTED_STATUSES.has(doc.status ?? "")) {
                return;
            }

            const previous = event.previous as unknown as ThreadRow;

            if (RUN_STATUSES.has(previous.status ?? "") || previous.lastReplyAt !== doc.lastReplyAt) {
                await scheduleOwedArchive(context, event.id as Id<"threads">, doc.userId);
            }
        }),
    };
};

export const mergedArchiveStreamTriggers = (t: TriggerBuilder) => {
    return {
        mergedArchiveStopSettled: t.afterUpdate(async (context, event) => {
            const doc = event.doc as unknown as StreamRow;

            if ((event.previous as unknown as StreamRow).stoppedAt === undefined || doc.stoppedAt !== undefined) {
                return;
            }

            const threadId = doc.threadId as Id<"threads">;
            const thread = (await context.db.get("threads", threadId)) as ThreadRow | null;

            if (thread?.mergeOwed === true && thread.userId !== undefined) {
                await scheduleOwedArchive(context, threadId, thread.userId);
            }
        }),
    };
};
