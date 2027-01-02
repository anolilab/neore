/**
 * The writes a host-run turn makes on `persistentStreams` / `persistentChunks` (`acp/`). A host stream is an
 * ordinary stream row, so every reader that finds a cloud stream finds this one; what differs is who writes it.
 * The host posts its events, and each event takes the `seq` the host gave it instead of the next free one
 * (`addChunk` stamps its own). The stored `seq` is the claim that makes a redelivered post a no-op.
 */
import { HOST_ANSWER_WAIT_MS, HOST_STREAM_IDLE_MS, HOST_TURN_MAX_MS } from "../../../acp/lib/constants";
import type { PromptOrigin } from "../../../acp/validators";
import { markHostPermissionAlertsRead } from "../../../acp/lib/permission-alert";
import { storedOrigin } from "../../../acp/lib/stored-origin";
import { sessionOfThread } from "../../../acp/lib/sessions";
import { dropWorkCheckpoint } from "../../../acp/lib/drop-work-checkpoint";
import { cancelLimitContinue } from "../../../acp/lib/limit-continue";
import type { Doc, Id } from "../../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../../_generated/server";
import { patchThread, takeThreadRunSeq } from "../../../agent/table-writes";
import { patchRow, withoutUndefined } from "../../../lib/patch";
import { noteShardDue } from "../../../lib/shard-housekeeping";
import { recordRunEnd } from "../../../public-api/events-log";

type HostState = NonNullable<Doc<"persistentStreams">["hostState"]>;
type EndReason = NonNullable<Doc<"persistentStreams">["hostEndReason"]>;
type Stream = Doc<"persistentStreams">;

const HOST_STATE_RANK: Record<HostState, number> = { accepted: 0, ended: 3, received: 1, running: 2 };

/** Forward only, skips allowed: a local prompt goes from nothing straight to `received` or `running`. */
export const isForwardHostState = (current: HostState | undefined, next: HostState): boolean =>
    HOST_STATE_RANK[next] > (current === undefined ? -1 : HOST_STATE_RANK[current]);

export const isLiveStream = (stream: Pick<Stream, "status">): boolean => stream.status === "pending" || stream.status === "streaming";

/**
 * A new host stream. `messageId` is the PROMPT's row, as for a cloud turn; `regenerate` makes the reply a
 * sibling of the earlier one. The reaper window starts now.
 */
export const createHostStream = async (
    ctx: Pick<MutationCtx, "db" | "scheduler">,
    stream: {
        carriesHandoff?: boolean;
        carriesRestoreNotice?: boolean;
        /** The guidance the turn's prompt carried and the stamp it was read under: the session records them at the turn's first agent event. */
        context?: { digest: string; stamp: string };
        hostState: HostState;
        /** An admin acting as the person began the turn. */
        impersonated?: boolean;
        /** Nobody asked for the turn, so a chat put away stays away (a request that waits for the person brings it back). */
        keepArchived?: boolean;
        messageId: string;
        /** What sent the prompt, when nobody typed it (`acp/lib/origin.ts`), and whether this prompt is what marked the session. */
        origin?: { marksSession: boolean; of: PromptOrigin };
        /** The person's own words, and nothing else, began the turn (`persistentStreams.hostOwnWords`). */
        ownWords?: boolean;
        regenerate?: boolean;
        threadId: Id<"threads">;
        turnId: string;
        userId: string;
    },
    now: number,
): Promise<Id<"persistentStreams">> => {
    const {
        carriesHandoff,
        carriesRestoreNotice,
        context,
        hostState,
        impersonated,
        keepArchived,
        messageId,
        origin,
        ownWords,
        regenerate,
        threadId,
        turnId,
        userId,
    } = stream;
    const expiresAt = now + HOST_STREAM_IDLE_MS;
    const runSeq = await takeThreadRunSeq(ctx.db, threadId as Id<"threads">);
    const streamId = await ctx.db.insert("persistentStreams", {
        expiresAt,
        hostState,
        hostTurnId: turnId,
        messageId,
        producer: "host",
        runSeq,
        status: "pending",
        streamingConfig: { contentType: "text", model: "host" },
        threadId,
        userId,
        ...(regenerate && { hostRegenerate: true }),
        ...(impersonated && { hostImpersonated: true }),
        ...(origin !== undefined && { hostOrigin: storedOrigin(origin.of) }),
        ...(origin?.marksSession === true && { hostOriginMarked: true }),
        ...(ownWords === true && { hostOwnWords: true }),
        ...(carriesHandoff && { carriesHandoff: true }),
        ...(carriesRestoreNotice && { carriesRestoreNotice: true }),
        ...(context && { contextDigest: context.digest, contextStamp: context.stamp }),
    });

    await noteShardDue(ctx, expiresAt);
    await patchThread(ctx.db, threadId, { status: "running", updatedAt: now }, { keepArchived });
    // Every host turn begins here. What the session held is about the turn before; only this turn's own end writes the next,
    // and a chat that has a newer turn is not continued by itself from an older one.
    const session = await sessionOfThread(ctx, threadId);

    await dropWorkCheckpoint(ctx, session);
    await cancelLimitContinue(ctx, session);

    return streamId;
};

/**
 * What one post changes on the stream row, in a single write: the first content moves `pending` to `streaming`,
 * `hostState` moves forward, the reaper window moves on (rarely: see {@link bumpedExpiry}), the list of
 * permission requests the agent is waiting on follows the posted events (`pending`, only when it changed), `planSeq`
 * names the newest plan posted and `questionSlots` the chunks of the turn's form questions. The caller writes only when
 * something changed, since this row is read by a live query.
 */
export const updateHostStream = async (
    ctx: Pick<MutationCtx, "db">,
    stream: Stream,
    changes: {
        expiresAt?: number;
        hostState?: HostState;
        pending?: { ids: string[]; now: number };
        planSeq?: number;
        questionSlots?: Stream["hostQuestionSlots"];
        streaming: boolean;
    },
): Promise<void> => {
    const { pending } = changes;

    await patchRow(ctx.db, "persistentStreams", stream, {
        ...withoutUndefined({
            expiresAt: changes.expiresAt,
            hostPlanSeq: changes.planSeq,
            hostQuestionSlots: changes.questionSlots,
            hostState: changes.hostState,
            status: changes.streaming ? "streaming" : undefined,
        }),
        // `patchRow` removes a key set to `undefined`: only the permission list is ever meant to go.
        ...(pending !== undefined &&
            (pending.ids.length > 0
                ? {
                      hostPendingPermissions: pending.ids,
                      // Nobody is there: the person is told until when, from the first that waits. One answered of several leaves the earlier time, never a later one.
                      ...(stream.hostOrigin?.kind === "unattended" && { hostWaitsUntil: stream.hostWaitsUntil ?? pending.now + HOST_ANSWER_WAIT_MS }),
                  }
                : { hostPendingPermissions: undefined, hostWaitsUntil: undefined })),
    });
};

/** The latest a host stream may expire: no window moves it past `HOST_TURN_MAX_MS` from its creation. */
const hardDeadlineOf = (stream: Pick<Stream, "_creationTime">): number => stream._creationTime + HOST_TURN_MAX_MS;

/** Records that an ended host turn was cut off rather than gone quiet, so Continue is offered (acp-agent-host.md §4.5). */
export const markHostStreamInterrupted = async (ctx: Pick<MutationCtx, "db">, streamId: Id<"persistentStreams">): Promise<void> => {
    await ctx.db.patch("persistentStreams", streamId, { hostEndReason: "interrupted" });
};

/** Moves a live host stream's reaper window on from `now`: it is waiting on a person, not on its host. */
export const extendHostStream = async (ctx: Pick<MutationCtx, "db">, stream: Stream, now: number): Promise<void> => {
    await ctx.db.patch("persistentStreams", stream._id, { expiresAt: Math.min(now + HOST_STREAM_IDLE_MS, hardDeadlineOf(stream)) });
};

/** The `seq` the next event must carry: one past the last chunk, read off `by_streamId_seq`. */
export const nextHostSeq = async (ctx: Pick<QueryCtx, "db">, streamId: Id<"persistentStreams">): Promise<number> => {
    const last = await ctx.db.persistentChunks.findFirst({ orderBy: [{ seq: "desc" }], where: { streamId } });

    return last ? last.seq + 1 : 0;
};

export const appendHostChunk = async (
    ctx: Pick<MutationCtx, "db">,
    streamId: Id<"persistentStreams">,
    seq: number,
    fields: Pick<Doc<"persistentChunks">, "event" | "reasoning" | "text">,
): Promise<void> => {
    await ctx.db.insert("persistentChunks", {
        seq,
        streamId,
        text: fields.text,
        ...(fields.reasoning !== undefined && { reasoning: fields.reasoning }),
        ...(fields.event !== undefined && { event: fields.event }),
    });
};

/**
 * Moves the reaper window forward, but only once half of it is gone: the stream row is read by a live query
 * (`getActiveStreamForThread`), so a write on every post would re-run it for every viewer four times a second.
 */
export const bumpedExpiry = (stream: Pick<Stream, "_creationTime" | "expiresAt">, now: number): number | undefined => {
    if (stream.expiresAt - now >= HOST_STREAM_IDLE_MS / 2) {
        return undefined;
    }

    // Keepalives move the window on, but never past the turn's hard deadline, so the reaper always ends it.
    const next = Math.min(now + HOST_STREAM_IDLE_MS, hardDeadlineOf(stream));

    return next > stream.expiresAt ? next : undefined;
};

/**
 * Hands the thread back from `running` unless another live stream or an edit on it still holds it. `failed` says the turn
 * failed, so a snoozed thread wakes (`patchThread`) even when something else still holds it. Used by a host turn's end and by
 * the expiry of a cloud stream (a timeout is a failure).
 */
export const releaseThread = async (
    ctx: Pick<MutationCtx, "db">,
    threadId: Id<"threads">,
    now: number,
    { failed = false }: { failed?: boolean } = {},
): Promise<void> => {
    const [thread, live, liveEdit] = await Promise.all([
        ctx.db.threads.findFirst({ where: { _id: threadId } }),
        ctx.db.persistentStreams.findFirst({ where: { status: { in: ["pending", "streaming"] }, threadId } }),
        // An edit streams through `streamingMessages` instead, and it holds the same running status.
        ctx.db
            .query("streamingMessages")
            .withIndex("threadId_state_order_stepOrder", (q) => q.eq("threadId", threadId).eq("stateKind", "streaming"))
            .take(1),
    ]);

    if (!thread) {
        return;
    }

    if (thread.status === "running" && !live && liveEdit.length === 0) {
        await patchThread(ctx.db, threadId, { status: "active", updatedAt: now }, { failed });
    } else if (failed) {
        await patchThread(ctx.db, threadId, {}, { failed: true });
    }
};

/**
 * The run end a host turn records: `succeeded` for a finished turn, `failed` for an error, timeout or revocation, and none
 * (`undefined`) for a stop, which writes no run event anywhere.
 */
const hostRunOutcome = (end: { reason: EndReason; status: "done" | "error" | "timeout" }): "succeeded" | "failed" | undefined => {
    // A stop, from either side: the person's, or the computer cancelling the turn it was running.
    if (end.reason === "stopped" || end.reason === "cancelled") {
        return undefined;
    }

    return end.reason === "finished" && end.status === "done" ? "succeeded" : "failed";
};

/**
 * Ends a host stream in one write: its status, `hostState: ended` and why. Every terminal path goes through
 * here (the host's `turn_end`, the reaper, a revoked device, Stop), so none can leave a stream that reads as
 * live to one client and ended to another. Returns false when the stream was already over.
 */
export const endHostStream = async (
    ctx: Pick<MutationCtx, "db" | "scheduler">,
    stream: Stream,
    end: { reason: EndReason; replyId?: string; status: "done" | "error" | "timeout" },
    now: number,
): Promise<boolean> => {
    if (!isLiveStream(stream)) {
        return false;
    }

    await patchRow(ctx.db, "persistentStreams", stream, {
        // Kept for a turn the reaper timed out only: that reply is what a revival takes back.
        ...(end.replyId !== undefined && { hostReplyId: end.replyId }),
        hostEndReason: end.reason,
        hostState: "ended",
        status: end.status,
        ...(stream.hostPendingPermissions !== undefined && { hostPendingPermissions: undefined, hostWaitsUntil: undefined }),
    });

    // A turn that ends with a request still waiting closes that pause: its inbox row, if the grace period wrote one, is read.
    if ((stream.hostPendingPermissions?.length ?? 0) > 0) {
        await markHostPermissionAlertsRead(ctx, stream.userId, stream._id, now);
    }

    // A stop or a finished turn keeps a snooze; an error or a timeout wakes the thread, as a failed run does.
    await releaseThread(ctx, stream.threadId as Id<"threads">, now, { failed: end.status !== "done" });

    // The turn's end in the Events log, as a cloud reply's is. A stop records none, as there too.
    const outcome = hostRunOutcome(end);

    if (outcome !== undefined) {
        // The scheduler goes along, so a failed wake for the event's expiry is retried (`wakeForExpiry`, `public-api/events-log.ts`).
        await recordRunEnd(
            { db: ctx.db, now, scheduler: ctx.scheduler },
            { outcome, streamId: stream._id, threadId: stream.threadId, ...(stream.hostRevivedAt !== undefined && { resumed: true }) },
        );
    }

    return true;
};
