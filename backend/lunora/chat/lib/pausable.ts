/** Whether a live reply is of a kind that can stop between two steps (`chat/run-pause.ts`). */
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import type { SteerEntry } from "./steer-queue";

const isOfPausableKind = (
    thread: { groupChat?: { participants: ReadonlyArray<unknown> }; statelessMode?: boolean },
    stream: Pick<Doc<"persistentStreams">, "producer" | "steers" | "streamingConfig">,
): boolean =>
    stream.producer !== "host" &&
    stream.streamingConfig.contentType === "text" &&
    (stream.streamingConfig.statelessMode ?? false) === false &&
    thread.statelessMode !== true &&
    (thread.groupChat?.participants.length ?? 0) === 0 &&
    !(stream.steers as SteerEntry[] | undefined)?.some((entry) => entry.status === "delivered");

/** Also not a continuation after a tool approval: that run has no job of its own to resume. */
export const mayStopPartWay = async (
    ctx: Pick<QueryCtx, "db">,
    thread: Parameters<typeof isOfPausableKind>[0],
    stream: Parameters<typeof isOfPausableKind>[1] & Pick<Doc<"persistentStreams">, "_id" | "threadId">,
): Promise<boolean> =>
    isOfPausableKind(thread, stream) &&
    (await ctx.db
        .query("toolApprovalRuns")
        .withIndex("by_threadId_streamId", (q) => q.eq("threadId", stream.threadId).eq("streamId", stream._id))
        .first()) === null;
