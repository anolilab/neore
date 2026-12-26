import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalMutation, type MutationCtx as MutationContext, type QueryCtx as QueryContext } from "../_generated/server";
import { anyOwnersRun, protectedOwnerOf, throwOwnerRun } from "../chat/lib/owner-run-guard";
import { throwThreadNotFound } from "../lib/error-helpers";
import { query } from "../lib/crpc";
import { getAuthUserIdentity } from "../auth";
import { getSessionUserForQuery } from "../lib/crpc-auth-helpers";

/**
 * Streaming message operations.
 * Migrated from `@neore/backend-agent` component.
 */
import { deleteFollowRowsOfThread } from "../chat/follows/functions";
import { pick } from "../lib/collections";
import { admittedThreadDb } from "./admitted-thread-db";
import { liveTextVisibleTo } from "../chat/lib/shared-thread-live";
import { orgReaderDelta, orgReaderStreamRow } from "./org-reader-projection";
import { resolveThreadReadAccess } from "./thread-read-access";
import { patchThread } from "./table-writes";
import { isLockedWithoutProof } from "./thread-passcode";
import { MAX_LENGTH } from "../lib/validators";
import { mergedStream, stream } from "../lib/streams";
import { deleteMcpEventsOfThread } from "../public-api/events-log";
import { streamDeltasFields, streamingMessagesFieldsWithoutState } from "../schema";
import { deriveUIMessagesFromDeltas, fromUIMessages, type MessageWithMetadataInternal, type StreamDelta, type StreamMessage } from "./client";
import { vStreamDelta, vStreamMessage } from "./validators";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

const MAX_DELTAS_PER_REQUEST = 2000;
const MAX_DELTAS_PER_STREAM = 500;

/** Streams one `listDeltas` call reads. A thread has a handful in flight; each cursor costs a `db.get`. */
export const MAX_CURSORS_PER_REQUEST = 100;
const TIMEOUT_INTERVAL = 10 * MINUTE;
const DELETE_STREAM_DELAY = MINUTE * 5;

export const addDelta = internalMutation
    .input(streamDeltasFields)
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const innerStream = (await ctx.db.get("streamingMessages", args.streamId)) as { state: { kind: string } } | null;

        if (!innerStream) {
            console.warn("Stream not found", args.streamId);

            return false;
        }

        if (innerStream.state.kind !== "streaming") {
            return false;
        }

        await ctx.db.insert("streamDeltas", args);
        await heartbeatStream(ctx, { streamId: args.streamId });

        return true;
    });

export const listDeltas = query
    .input({
        cursors: v
            .array(v.object({ cursor: v.number(), streamId: v.id("streamingMessages") }))
            .check((value) => value.length <= MAX_CURSORS_PER_REQUEST, { message: `At most ${MAX_CURSORS_PER_REQUEST} stream cursors per request` }),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.from(v.array(vStreamDelta)))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return [];
        }

        // Raw stream rows (user ids, provider options, tool payloads): owner or live
        // grantee only. `isPublic` grants nothing here — see `thread-read-access.ts`.
        const access = await resolveThreadReadAccess(ctx, args.threadId, identity.userId, args.unlockProof);

        if (access?.kind !== "full") {
            return [];
        }

        // The deltas of a reply being written hold its author's text restored: in a thread others read, they are the author's alone
        // (`chat/lib/shared-thread-live.ts`), as the stream's chunks are.
        const session = await getSessionUserForQuery(ctx);
        const viewer = session && !session.impersonatedBy ? session.userId : null;
        const deltas = await listDeltasHandler(
            ctx,
            args,
            async (inner) => await liveTextVisibleTo(ctx, access.thread, inner.userId ?? undefined, viewer, Date.now()),
        );

        // The finish part of a step carries what the gateway charged for it: not the reader's to see.
        return access.via === "organization" ? deltas.map((delta) => orgReaderDelta(delta)) : deltas;
    });

/**
 * Direct handler for listing stream deltas.
 * Exported for hot-path queries to bypass runQuery validator overhead.
 */
export const listDeltasHandler = async (
    context: QueryContext,
    args: { cursors: { cursor: number; streamId: Id<"streamingMessages"> }[]; threadId: Id<"threads">; unlockProof?: string },
    /** Whether the caller may read this stream's deltas; absent reads them all. */
    mayRead?: (innerStream: Doc<"streamingMessages">) => Promise<boolean>,
): Promise<StreamDelta[]> => {
    // A locked thread's live output is not read without its proof, by any caller.
    if (await isLockedWithoutProof(context, args.threadId, args.unlockProof)) {
        return [];
    }

    let totalDeltas = 0;
    const deltas: StreamDelta[] = [];

    // The handler is exported for callers that skip input validation, so the cap is
    // enforced here too: a cursor naming no stream pushes no deltas and would never
    // reach the `MAX_DELTAS_PER_REQUEST` break below.
    for (const cursor of args.cursors.slice(0, MAX_CURSORS_PER_REQUEST)) {
        // Bind each streamId to args.threadId. Without this, an authenticated
        // caller with access to a public thread can pass cursors for streamIds
        // belonging to private threads and read the streaming output.
        const innerStream = await context.db.get("streamingMessages", cursor.streamId);

        if (!innerStream || innerStream.threadId !== args.threadId || (mayRead && !(await mayRead(innerStream)))) {
            continue;
        }

        const streamDeltas = await context.db
            .query("streamDeltas")
            .withIndex("streamId_start_end", (q) => q.eq("streamId", cursor.streamId).gte("start", cursor.cursor))
            .take(Math.min(MAX_DELTAS_PER_STREAM, MAX_DELTAS_PER_REQUEST - totalDeltas));

        totalDeltas += streamDeltas.length;
        deltas.push(...streamDeltas.map((d) => pick(d, ["streamId", "start", "end", "parts"])));

        if (totalDeltas >= MAX_DELTAS_PER_REQUEST) {
            break;
        }
    }

    return deltas;
};

export const create = internalMutation
    .input(streamingMessagesFieldsWithoutState)
    .output(v.id("streamingMessages"))
    .mutation(async ({ args, ctx }) => {
        const state = { kind: "streaming" as const, lastHeartbeat: ctx.now };
        // A row with no owner is one no owner-scoped cleanup finds, so the thread's owner fills it in when the caller gave none. A caller's
        // own `userId` is kept: a shared chat's reply may be written for a collaborator.
        const thread = await ctx.db.get("threads", args.threadId);

        // The chat was deleted while the run began: a stream made now would be found by nothing but the account's erasure.
        if (thread === null) {
            return throwThreadNotFound();
        }

        // `stateKind` mirrors `state.kind` and is what the
        // `threadId_state_order_stepOrder` index actually reads — Lunora cannot
        // index a nested path. Every write of one must write the other.
        const streamId = await ctx.db.insert("streamingMessages", {
            ...args,
            state,
            stateKind: state.kind,
            userId: args.userId ?? thread.userId,
        });
        const timeoutFunctionId = await ctx.scheduler.runAfter(TIMEOUT_INTERVAL, internal.agent.streams.timeoutStream, { streamId });

        await ctx.db.patch("streamingMessages", streamId, { state: { ...state, timeoutFnId: timeoutFunctionId }, stateKind: state.kind });

        // Update thread status to "running" when stream starts
        if (thread.status === "active") {
            await patchThread(ctx.db, args.threadId, { status: "running", updatedAt: ctx.now });
        }

        return streamId;
    });

export const list = query
    .input({
        startOrder: v.optional(v.number()),
        statuses: v.optional(v.array(v.union(v.literal("streaming"), v.literal("finished"), v.literal("aborted")))),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.from(v.array(vStreamMessage)))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return [];
        }

        // Raw stream rows (user ids, provider options, tool payloads): owner or live
        // grantee only. `isPublic` grants nothing here — see `thread-read-access.ts`.
        const access = await resolveThreadReadAccess(ctx, args.threadId, identity.userId, args.unlockProof);

        if (access?.kind !== "full") {
            return [];
        }

        const messages = await listHandler(ctx, args);

        // An organization reader follows a reply in progress, not who asked for it or how the model was configured.
        return access.via === "organization" ? messages.map((message) => orgReaderStreamRow(message)) : messages;
    });

/**
 * Direct handler for listing streaming messages.
 * Exported for hot-path queries to bypass runQuery validator overhead.
 */
export const listHandler = async (
    context: QueryContext,
    args: {
        startOrder?: number;
        statuses?: ("streaming" | "finished" | "aborted")[];
        threadId: Id<"threads">;
        unlockProof?: string;
    },
): Promise<StreamMessage[]> => {
    if (await isLockedWithoutProof(context, args.threadId, args.unlockProof)) {
        return [];
    }

    const statuses = args.statuses ?? ["streaming"];
    const database = admittedThreadDb(context, args.threadId);
    const messages = await mergedStream<Doc<"streamingMessages">>(
        statuses.map((status) =>
            stream(database)
                .query<Doc<"streamingMessages">>("streamingMessages")
                .withIndex("threadId_state_order_stepOrder", (q) =>
                    q
                        .eq("threadId", args.threadId)
                        .eq("stateKind", status)
                        .gte("order", args.startOrder ?? 0),
                )
                .order("desc"),
        ),
        ["order", "stepOrder"],
    ).take(100);

    return messages.map((m) => publicStreamMessage(m as unknown as Doc<"streamingMessages">));
};

const publicStreamMessage = (m: Doc<"streamingMessages">): StreamMessage => {
    return {
        status: m.state.kind,
        streamId: m._id,
        ...pick(m, ["format", "order", "stepOrder", "userId", "agentName", "model", "provider", "providerOptions"]),
    };
};

/**
 * Refuses (`OWNER_RUN`, nothing aborted) when `callerId` is not the thread's owner and any of `streams` is the owner's. The
 * stop procedures decide this first, in the persistent stop; this is the same rule on the legacy side, so a call made alone
 * cannot end an edit of the owner's either.
 */
const refuseOwnerEdits = async (ctx: MutationContext, threadId: Id<"threads">, callerId: string | undefined, streams: Doc<"streamingMessages">[]) => {
    if (callerId === undefined || streams.length === 0) {
        return;
    }

    const ownerId = protectedOwnerOf(await ctx.db.get("threads", threadId), callerId);

    if (ownerId !== undefined && anyOwnersRun(streams, ownerId)) {
        throwOwnerRun();
    }
};

export const abortByOrder = internalMutation
    .input({
        order: v.number(),
        reason: v.string(),
        /** The person pressing stop: see `refuseOwnerEdits`. Internal callers leave it out. */
        refuseOwnerRunFor: v.optional(v.string()),
        threadId: v.id("threads"),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const streams = await ctx.db
            .query("streamingMessages")
            .withIndex("threadId_state_order_stepOrder", (q) => q.eq("threadId", args.threadId).eq("stateKind", "streaming").eq("order", args.order))
            .take(100);

        await refuseOwnerEdits(ctx, args.threadId, args.refuseOwnerRunFor, streams);

        for (const innerStream of streams) {
            await abortById(ctx, { reason: args.reason, streamId: innerStream._id });
        }

        return streams.length > 0;
    });

/** Aborts every stream still streaming in a thread, whichever prompt started it. */
export const abortActiveForThread = internalMutation
    .input({
        /** The person pressing stop: see `refuseOwnerEdits`. Internal callers leave it out. */
        refuseOwnerRunFor: v.optional(v.string()),
        threadId: v.id("threads"),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const streams = await ctx.db
            .query("streamingMessages")
            .withIndex("threadId_state_order_stepOrder", (q) => q.eq("threadId", args.threadId).eq("stateKind", "streaming"))
            .take(100);

        await refuseOwnerEdits(ctx, args.threadId, args.refuseOwnerRunFor, streams);

        for (const innerStream of streams) {
            await abortById(ctx, { reason: "Aborted by user", streamId: innerStream._id });
        }

        return streams.length > 0;
    });

export const abort = internalMutation
    .input({
        /** The generation failed (not a stop or a retry): a snoozed thread wakes, as it does for a run that fails in place. */
        failed: v.optional(v.boolean()),
        finalDelta: v.optional(v.object({ ...streamDeltasFields })),
        reason: v.string(),
        streamId: v.id("streamingMessages"),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => await abortById(ctx, args));

async function abortById(
    context: MutationContext,
    args: {
        failed?: boolean;
        finalDelta?: Omit<Doc<"streamDeltas">, "_creationTime" | "_id">;
        reason: string;
        streamId: Id<"streamingMessages">;
    },
) {
    const innerStream = await context.db.get("streamingMessages", args.streamId);

    if (!innerStream) {
        throw new Error(`Stream not found: ${args.streamId}`);
    }

    if (args.finalDelta) {
        await context.db.insert("streamDeltas", args.finalDelta);
    }

    if (innerStream.state.kind !== "streaming") {
        return false;
    }

    await cleanupTimeoutFunction(context, innerStream);
    await context.db.patch("streamingMessages", args.streamId, {
        state: { kind: "aborted", reason: args.reason },
        stateKind: "aborted",
    });

    await updateThreadStatusAfterStreamEnd(context, innerStream.threadId, args.failed === true ? "error" : "abort");

    return true;
}

const cleanupTimeoutFunction = async (context: MutationContext, innerStream: Doc<"streamingMessages">) => {
    if (innerStream.state.kind === "streaming" && innerStream.state.timeoutFnId) {
        // The previous runtime exposed scheduled functions as a system table with a
        // `state.kind` of pending/inProgress/success. Lunora's scheduler owns
        // them: `get` returns the record while it is queued and null once it has
        // run or been cancelled, so "still pending" is "still there".
        await context.scheduler.cancel(innerStream.state.timeoutFnId);
    }
};

const updateThreadStatusAfterStreamEnd = async (context: MutationContext, threadId: Id<"threads">, endStatus: "finish" | "abort" | "error") => {
    const hasActiveStream = await context.db
        .query("streamingMessages")
        .withIndex("threadId_state_order_stepOrder", (q) => q.eq("threadId", threadId).eq("stateKind", "streaming"))
        .first();

    const thread = await context.db.get("threads", threadId);

    if (!thread) {
        return;
    }

    if (hasActiveStream) {
        // Another stream holds the thread's status, but a failed or timed-out stream still wakes a snoozed thread.
        if (endStatus === "error") {
            await patchThread(context.db, threadId, {}, { failed: true });
        }

        return;
    }

    // Through the run-state writer: a stream that ends in error wakes a snoozed thread.
    await patchThread(context.db, threadId, { status: endStatus, updatedAt: Date.now() });
    await context.scheduler.runAfter(1000, internal.agent.streams.resetThreadStatusToActive, { threadId });
};

export const finish = internalMutation
    .input({
        finalDelta: v.optional(v.object({ ...streamDeltasFields })),
        streamId: v.id("streamingMessages"),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => await finishHandler(ctx, args));

export async function finishHandler(
    context: MutationContext,
    args: {
        finalDelta?: Omit<Doc<"streamDeltas">, "_creationTime" | "_id">;
        streamId: Id<"streamingMessages">;
    },
): Promise<null> {
    if (args.finalDelta) {
        await context.db.insert("streamDeltas", args.finalDelta);
    }

    const innerStream = await context.db.get("streamingMessages", args.streamId);

    if (!innerStream) {
        throw new Error(`Stream not found: ${args.streamId}`);
    }

    if (innerStream.state.kind !== "streaming") {
        console.warn(`Stream trying to finish ${args.streamId} but is ${innerStream.state.kind}`);

        return null;
    }

    await cleanupTimeoutFunction(context, innerStream);
    const cleanupFunctionId = await context.scheduler.runAfter(DELETE_STREAM_DELAY, internal.agent.streams.deleteStreamAsync, { streamId: args.streamId });

    await context.db.patch("streamingMessages", args.streamId, {
        state: { cleanupFnId: cleanupFunctionId, endedAt: Date.now(), kind: "finished" },
        stateKind: "finished",
    });

    await updateThreadStatusAfterStreamEnd(context, innerStream.threadId, "finish");

    return null;
}

export const heartbeat = internalMutation
    .input({ streamId: v.id("streamingMessages") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => await heartbeatStream(ctx, args));

async function heartbeatStream(context: MutationContext, args: { streamId: Id<"streamingMessages"> }): Promise<null> {
    const innerStream = await context.db.get("streamingMessages", args.streamId);

    if (!innerStream) {
        console.warn("Stream not found", args.streamId);

        return null;
    }

    if (innerStream.state.kind !== "streaming") {
        return null;
    }

    if (Date.now() - innerStream.state.lastHeartbeat < TIMEOUT_INTERVAL / 4) {
        return null;
    }

    // Only the row: the pending timeout reads it when it fires (`timeoutStream`). Cancelling it for a new one here would leave
    // the stream without any if this mutation failed, because a cancel is not undone with it.
    await context.db.patch("streamingMessages", args.streamId, {
        state: { ...innerStream.state, lastHeartbeat: Date.now() },
        stateKind: "streaming",
    });

    return null;
}

export const timeoutStream = internalMutation
    .input({ streamId: v.id("streamingMessages") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const innerStream = await ctx.db.get("streamingMessages", args.streamId);

        if (!innerStream || innerStream.state.kind !== "streaming") {
            console.warn("Stream not found", args.streamId);

            return null;
        }

        const remaining = innerStream.state.lastHeartbeat + TIMEOUT_INTERVAL - Date.now();

        // It has been heard from since this was set, so it times out that long after the last heartbeat.
        if (remaining > 0) {
            const timeoutFunctionId = await ctx.scheduler.runAfter(remaining, internal.agent.streams.timeoutStream, { streamId: args.streamId });

            await ctx.db.patch("streamingMessages", args.streamId, { state: { ...innerStream.state, timeoutFnId: timeoutFunctionId }, stateKind: "streaming" });

            return null;
        }

        await ctx.db.patch("streamingMessages", args.streamId, {
            state: { kind: "aborted", reason: "timeout" },
            stateKind: "aborted",
        });

        await updateThreadStatusAfterStreamEnd(ctx, innerStream.threadId, "error");

        return null;
    });

/** Deletes a page of a stream's deltas, and the stream with the last of them. */
export const deletePageForStreamId = async (context: MutationContext, args: { cursor?: string; streamId: Id<"streamingMessages"> }) => {
    const deltas = await context.db
        .query("streamDeltas")
        .withIndex("streamId_start_end", (q) => q.eq("streamId", args.streamId))
        .paginate({
            cursor: args.cursor ?? null,
            numItems: MAX_DELTAS_PER_REQUEST,
        });

    await Promise.all(deltas.page.map((d) => context.db.delete("streamDeltas", d._id)));

    if (deltas.isDone) {
        const innerStream = await context.db.get("streamingMessages", args.streamId);

        if (innerStream) {
            await cleanupTimeoutFunction(context, innerStream);

            if (innerStream.state.kind === "finished" && innerStream.state.cleanupFnId) {
                await context.scheduler.cancel(innerStream.state.cleanupFnId);
            }

            await context.db.delete("streamingMessages", args.streamId);
        }
    }

    return deltas;
};

/**
 * Deletes a page of one stream of the chat, its deltas first. Always from the start: what a page visits is gone after it, and a place kept from
 * the page before skips whatever took a place ahead of it since (a stream that ended, or one of another state with a lower order).
 * `deltaCursor` and `streamOrder` are what jobs scheduled by an older version carry; neither is read.
 */
export const deleteStreamsPageForThreadId = async (
    context: MutationContext,
    args: { deltaCursor?: string; streamOrder?: number; threadId: Id<"threads"> },
): Promise<{ deltaCursor?: string; isDone: boolean; streamOrder?: number }> => {
    // Was `streamingMessagesFields.state.members.flatMap(s => s.fields.kind.value)`
    // — the previous validators exposed their union members at runtime; Lunora's do not.
    // These are the values of the denormalised `stateKind` column, which is what
    // the index below is keyed on anyway.
    const allStreamMessages = (["streaming", "finished", "aborted"] as const).map((stateKind) =>
        stream(context.db)
            .query<Doc<"streamingMessages">>("streamingMessages")
            .withIndex("threadId_state_order_stepOrder", (q) => q.eq("threadId", args.threadId).eq("stateKind", stateKind)),
    );
    const streamMessage = await mergedStream<Doc<"streamingMessages">>(allStreamMessages, ["threadId", "stateKind", "order", "stepOrder"]).first();

    if (!streamMessage) {
        return { isDone: true };
    }

    await deletePageForStreamId(context, { streamId: streamMessage._id });

    return { isDone: false };
};

export const deleteStreamsPageForThreadIdMutation = internalMutation
    .input({
        deltaCursor: v.optional(v.string()),
        streamOrder: v.optional(v.number()),
        threadId: v.id("threads"),
    })
    .output(
        v.object({
            deltaCursor: v.optional(v.string()),
            isDone: v.boolean(),
            streamOrder: v.optional(v.number()),
        }),
    )
    .mutation(async ({ args, ctx }) => await deleteStreamsPageForThreadId(ctx, args));

export const deleteAllStreamsForThreadIdAsync = internalMutation
    .input({
        deltaCursor: v.optional(v.string()),
        streamOrder: v.optional(v.number()),
        threadId: v.id("threads"),
    })
    .output(
        v.object({
            deltaCursor: v.optional(v.string()),
            isDone: v.boolean(),
            streamOrder: v.optional(v.number()),
        }),
    )
    .mutation(async ({ args, ctx }) => {
        const result = await deleteStreamsPageForThreadId(ctx, args);

        // The thread goes once its follow rows and its Events (`public-api/events-log.ts`) are gone; until then this re-runs.
        const thread = await ctx.db.get("threads", args.threadId);
        const eventsGone = thread?.userId === undefined || (await deleteMcpEventsOfThread(ctx, thread.userId, args.threadId));

        if (result.isDone && eventsGone && (await deleteFollowRowsOfThread(ctx, args.threadId))) {
            await ctx.db.delete("threads", args.threadId);
        } else {
            await ctx.scheduler.runAfter(0, internal.agent.streams.deleteAllStreamsForThreadIdAsync, {
                deltaCursor: result.deltaCursor,
                streamOrder: result.streamOrder,
                threadId: args.threadId,
            });
        }

        return result;
    });

export const deleteStreamSync = internalMutation
    .input({ streamId: v.id("streamingMessages") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        let deltas = await deletePageForStreamId(ctx, args);

        while (!deltas.isDone) {
            deltas = await deletePageForStreamId(ctx, {
                ...args,
                cursor: deltas.continueCursor ?? undefined,
            });
        }

        return null;
    });

export const resetThreadStatusToActive = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        if (thread && ["abort", "error", "finish"].includes(thread.status)) {
            await ctx.db.patch("threads", args.threadId, { status: "active", updatedAt: ctx.now });
        }

        return null;
    });

export const deleteStreamAsync = internalMutation
    .input({ cursor: v.optional(v.string()), streamId: v.id("streamingMessages") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const result = await deletePageForStreamId(ctx, args);

        if (!result.isDone) {
            await ctx.scheduler.runAfter(0, internal.agent.streams.deleteStreamAsync, {
                // `?? undefined`: Lunora's paginate returns `null` once exhausted, and
                // the recursive arg is `v.optional(v.string())`.
                cursor: result.continueCursor ?? undefined,
                streamId: args.streamId,
            });
        }

        return null;
    });

export const deleteAllStreamsForThreadIdSync = internalAction
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        let result = await ctx.runMutation(internal.agent.streams.deleteStreamsPageForThreadIdMutation, args);

        while (!result.isDone) {
            result = await ctx.runMutation(internal.agent.streams.deleteStreamsPageForThreadIdMutation, {
                ...args,
                deltaCursor: result.deltaCursor,
                streamOrder: result.streamOrder,
            });
        }

        // Declared `.output(v.null())`; return it rather than falling off the
        // end, which yields `undefined` and does not match the contract.
        return null;
    });

export const getStreamingMessages = async (
    context: MutationContext,
    threadId: Id<"threads">,
    order: number,
    stepOrder: number,
): Promise<Doc<"streamingMessages">[]> =>
    mergedStream<Doc<"streamingMessages">>(
        (["aborted", "streaming", "finished"] as const).map((state) =>
            stream(context.db)
                .query<Doc<"streamingMessages">>("streamingMessages")
                .withIndex("threadId_state_order_stepOrder", (q) =>
                    q.eq("threadId", threadId).eq("stateKind", state).eq("order", order).lte("stepOrder", stepOrder),
                )
                .order("desc"),
        ),
        ["stepOrder"],
    ).take(10);

export const getStreamingMessagesWithMetadata = async (
    context: MutationContext,
    { order, stepOrder, threadId }: { order: number; stepOrder: number; threadId: Id<"threads"> },
    metadata: { error?: string; status: "success" | "failed" },
): Promise<MessageWithMetadataInternal[]> => {
    const streamingMessages = await getStreamingMessages(context, threadId, order, stepOrder);
    const perStreamMessages = await Promise.all(
        streamingMessages.map(async (streamingMessage) => {
            const deltas = await context.db
                .query("streamDeltas")
                .withIndex("streamId_start_end", (q) => q.eq("streamId", streamingMessage._id))
                .take(200);
            const uiMessages = await deriveUIMessagesFromDeltas(threadId, [publicStreamMessage(streamingMessage)], deltas);
            const numberToSkip = stepOrder - streamingMessage.stepOrder;
            const fromUi = await fromUIMessages(uiMessages, streamingMessage);
            const innerMessages = await Promise.all(
                fromUi
                    .slice(numberToSkip)
                    .filter((m) => m.message !== undefined)
                    .map(
                        async (message) =>
                            ({
                                ...pick(message, [
                                    "message",
                                    "fileIds",
                                    "status",
                                    "finishReason",
                                    "model",
                                    "provider",
                                    "providerMetadata",
                                    "sources",
                                    "reasoning",
                                    "reasoningDetails",
                                    "usage",
                                    "warnings",
                                    "error",
                                ]),
                                ...metadata,
                            }) as MessageWithMetadataInternal,
                    ),
            );

            return innerMessages;
        }),
    );
    const messages = perStreamMessages.flat();

    return messages;
};
