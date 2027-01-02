/**
 * Persistent Streaming Library - Internal Queries/Mutations
 *
 * Core streaming operations adapted from the persistent-text-streaming component
 * with extended metadata support for the unified schema.
 */
import { LunoraError, v } from "lunorash/server";

import { vHostActivityHelpers } from "../../../acp/validators";
import { syncActiveAgent } from "../../../agent/agent-switch";
import { stopThreadJobs } from "../../../devices/lib/jobs";
import { addMessagesHandler, deleteMessages } from "../../../agent/messages";
import { parentOf } from "../../../agent/branch-rows";
import { patchThread, takeThreadRunSeq } from "../../../agent/table-writes";
import { internal } from "../../../_generated/internal";
import type { Doc, Id } from "../../../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../../../_generated/server";
import { type HostActivity, hostActivityOf } from "../../../acp/lib/activity";
import { MAX_REPLY_STEER_CHARS, type SavedHostSteer } from "../../../acp/lib/host-steers";
import { addSteerPlace } from "../../../acp/lib/reply";
import { silentMinutesOf } from "../../../acp/lib/silence";
import { stopHostTurn } from "../../../acp/lib/finish";
import { enqueueJob, enqueueJobAfterCommit } from "../../../lib/job-queue";
import { activeGoalsOf, endActiveGoals, endGoalsOfStream } from "../../goals/rows";
import { patchRow } from "../../../lib/patch";
import { pauseScopeOfThread } from "../../lib/pause-scope";
import { protectedOwnerFor, throwOwnerRun } from "../../lib/owner-run-guard";
import { recordPausedRunUsage } from "../../lib/pause-usage";
import { planPause, RATE_LIMIT_RESUME_SLACK_MS } from "../../lib/rate-limit-pause";
import { assertCurrentRun, epochOf, RUN_REPLACED } from "../../lib/run-epoch";
import { runStreamingAgentFields } from "../../lib/streaming-run-args";
import { streamLockedAfterStart } from "../../lib/thread-gate";
import { type OpenToolProgress, openToolProgress, storedToolProgress, toolProgressOf } from "../../lib/mcp-progress";
import { cancelHeldWork, HELD_PAUSE_TTL_MS, releaseHeldWork } from "../../lib/held-run";
import { discardPausedThreadSecrets, discardThreadSecrets, replyKeyOfStream } from "../../lib/secret-requests";
import { recordRunEnd } from "../../../public-api/events-log";
import { openRequestsOfThread } from "../../lib/tool-approval-claim";
import { ASK_USER_TOOL_NAME } from "../../tools/ask-user-constants";
import { MAX_LENGTH } from "../../../lib/validators";
import { lapseHeldSteers } from "../../lib/held-steer";
import { latestSteerMessageId, latestSteerPendingId, type SteerEntry, withoutQueuedText } from "../../lib/steer-queue";
import type { StreamStatus } from "./schema";
import { streamStatusValidator } from "./schema";
/** Ends only the goals the named streams run (`onlyNamed`), as stopped by the user. */
const endGoalsOfStreams = async (ctx: MutationCtx, threadId: Id<"threads">, streamIds: Id<"persistentStreams">[]): Promise<boolean> => {
    let ended = false;

    for (const streamId of streamIds) {
        ended = (await endGoalsOfStream(ctx, threadId, streamId, "user")) || ended;
    }

    return ended;
};

export const STREAM_TTL_MS = 20 * 60 * 1000; // 20 minutes
const LIVE_STREAM_PAGE = 50;

/** The pending row a run writes into; `createStream` and a goal's next round (`chat/goals/internal.ts`) both start one. */
export const insertPersistentStream = async (
    ctx: MutationCtx,
    {
        continuesStreamId,
        messageId,
        streamingConfig,
        threadId,
        userId,
    }: {
        /**
         * The reply this stream continues (a tool-approval continuation): one run to a stop by id, so it keeps that run's number.
         * A key that names no stream (the reply's first stream was purged, or a headless reply's own key) takes no new number: the
         * continuation reads the thread's current one, so it never marks an earlier run replaced.
         */
        continuesStreamId?: string;
        messageId: string;
        streamingConfig: Omit<Doc<"persistentStreams">["streamingConfig"], "researchDepth"> & { researchDepth?: string };
        threadId: string;
        userId: string;
    },
): Promise<Id<"persistentStreams">> => {
    const continued =
        continuesStreamId === undefined
            ? null
            : await ctx.db.persistentStreams.findFirst({ where: { _id: continuesStreamId as Id<"persistentStreams">, threadId } });
    const thread = continuesStreamId === undefined || continued?.runSeq !== undefined ? null : await ctx.db.get("threads", threadId as Id<"threads">);
    const runSeq = continuesStreamId === undefined ? await takeThreadRunSeq(ctx.db, threadId as Id<"threads">) : (continued?.runSeq ?? thread?.runSeq ?? 0);
    const streamId = (await ctx.db.insert("persistentStreams", {
        expiresAt: ctx.now + STREAM_TTL_MS,
        messageId,
        runSeq,
        status: "pending",
        streamingConfig,
        threadId,
        userId,
    })) as Id<"persistentStreams">;

    await endSupersededManualWaits(ctx, threadId, streamId);

    return streamId;
};

/**
 * A manual wait (`pauseAwaitsPerson`) that the new reply moves the conversation past ends with it. Nothing else does: a manual
 * wait queues no resume, so the `claimRunResume` supersede check never runs for it, and it would stay live (the thread
 * running, its notice showing) until it timed out. Read after the new stream is inserted, so the chat is still held running.
 */
const endSupersededManualWaits = async (ctx: MutationCtx, threadId: string, newStreamId: Id<"persistentStreams">): Promise<void> => {
    const live = await liveStreamsOf(ctx, threadId);

    for (const stream of live) {
        if (stream._id === newStreamId || stream.pauseAwaitsPerson !== true || stream.pause === undefined) {
            continue;
        }

        // Read again: ending an earlier wait may have handed its snooze to this one, and the end must use that row.
        const current = await ctx.db.get("persistentStreams", stream._id);

        if (current === null || current.pause === undefined || !(await isSuperseded(ctx, current, current.pause.from))) {
            continue;
        }

        await endPausedRun(ctx, current);
    }
};

export const createStream = internalMutation
    .input({
        continuesStreamId: v.optional(v.string().max(MAX_LENGTH.id)),
        messageId: v.string(),
        streamingConfig: v.object({
            contentType: v.string(),
            customSystemPrompt: v.optional(v.string()),
            enabledFeatures: v.optional(v.array(v.string())),
            imageSize: v.optional(v.string()),
            model: v.string(),
            reasoningEffort: v.optional(v.number()),
            researchDepth: v.optional(v.string()),
            searchMode: v.optional(v.string()),
            statelessMode: v.optional(v.boolean()),
        }),
        threadId: v.string(),
        userId: v.string(),
    })
    .mutation(async ({ args, ctx }) => await insertPersistentStream(ctx, args));

/**
 * Whether a run may start writing `stream`: only once, and only while nothing
 * has finished it. Pure, so the redelivery rule is testable without a database.
 */
export const canClaimStreamRun = (stream: { runClaimedAt?: number; status: string } | null): boolean =>
    stream !== null && stream.runClaimedAt === undefined && (stream.status === "pending" || stream.status === "streaming");

/**
 * Claim the right to run the agent into `streamId`. The agent run and a
 * tool-approval continuation arrive on the jobs queue, which delivers AT LEAST
 * once — a consumer that times out or loses its ack gets the same message
 * again, possibly while the first delivery is still generating. Only the first
 * claim returns `true`; every redelivery returns `false` and must do nothing,
 * or the user would get a second, interleaved generation in the same stream.
 */
export const claimStreamRun = internalMutation
    .input({ streamId: v.id("persistentStreams") })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const stream = await ctx.db.get("persistentStreams", args.streamId);

        if (!stream || !canClaimStreamRun(stream)) {
            return false;
        }

        await ctx.db.patch("persistentStreams", args.streamId, { runClaimedAt: ctx.now });

        return true;
    });

export const addChunk = internalMutation
    .input({
        final: v.boolean(),
        reasoning: v.optional(v.sensitive(v.string())),
        /** Steering: the reply continues below a message the user sent into it (`chat/steering.ts`). */
        restart: v.optional(v.boolean()),
        /**
         * How the run ended, on the chunk that ends it: the owner's Events log gets one event for the reply (`run:<streamId>`,
         * `public-api/events-log.ts`), in this mutation, so the event and the end commit together.
         */
        runEnd: v.optional(v.union(v.literal("succeeded"), v.literal("failed"))),
        /** The writing run's epoch (`run-epoch.ts`): a chunk from a run a newer one replaced is refused. */
        runEpoch: v.optional(v.number()),
        /** Group chat: this chunk starts a new participant's reply. */
        speaker: v.optional(v.object({ name: v.string(), skillId: v.string() })),
        streamId: v.id("persistentStreams"),
        text: v.sensitive(v.string()),
        /** A long MCP tool call's progress, or its end (`chat/lib/mcp-progress.ts`). A chunk with it carries no text. */
        toolProgress: v.optional(
            v.object({
                ended: v.optional(v.boolean()),
                message: v.optional(v.sensitive(v.string().max(MAX_LENGTH.short))),
                phase: v.optional(v.union(v.literal("running"), v.literal("writing"))),
                progress: v.optional(v.number()),
                serverName: v.string().max(MAX_LENGTH.short),
                toolCallId: v.string().max(MAX_LENGTH.id),
                toolName: v.string().max(MAX_LENGTH.short),
                total: v.optional(v.number()),
            }),
        ),
    })
    .mutation(async ({ args, ctx }) => {
        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: args.streamId } });

        if (!stream) {
            throw new LunoraError("NOT_FOUND", "Stream not found");
        }

        if (stream.status !== "pending" && stream.status !== "streaming") {
            throw new LunoraError("CONFLICT", "Stream is not streaming; did it timeout?");
        }

        assertCurrentRun(stream, args.runEpoch);

        // A run that carries an epoch writes only while it holds the stream: a pause (a rate-limit wait, or the resume the
        // watchdog queued for a run it judged dead) means the writer is, or may be, the old one.
        if (args.runEpoch !== undefined && stream.pause !== undefined) {
            throw new LunoraError(RUN_REPLACED, "The run is paused or being resumed");
        }

        // The chunk's position: one past the stream's last chunk, read off
        // `by_streamId_seq` in this same mutation. The counter deliberately
        // does NOT live on the stream row: `getActiveStreamForThread` is a live
        // query over `persistentStreams`, and patching the row on every chunk
        // re-ran it for every viewer of the thread on every token. Chunks are
        // read back by `seq`, never by insert order: index ties break on
        // `_creationTime` (ms) and then a RANDOM id, so two chunks written in
        // the same millisecond would come back in either order.
        const last = await ctx.db.persistentChunks.findFirst({ orderBy: [{ seq: "desc" }], where: { streamId: args.streamId } });
        const seq = last ? last.seq + 1 : 0;

        await ctx.db.insert("persistentChunks", {
            reasoning: args.reasoning,
            ...(args.restart && { restart: true }),
            seq,
            ...(args.speaker && { speaker: args.speaker }),
            streamId: args.streamId,
            text: args.text,
            ...(args.toolProgress && storedToolProgress(args.toolProgress)),
        });

        // The stream row changes only when its status does: on the first chunk
        // and on the final one. Widened: the guard above narrowed
        // `stream.status` to the two live states.
        let status = stream.status as string;

        if (args.final) {
            status = "done";
        } else if (stream.status === "pending") {
            status = "streaming";
        }

        if (status !== stream.status) {
            // The run is over: a steer it never took keeps no text on the row (`withoutQueuedText`).
            const steers = args.final ? withoutQueuedText(stream.steers as SteerEntry[] | undefined) : undefined;
            // A failed run's last chunk closes the stream as `done` all the same; the row keeps that it failed for a stop by id.
            const failed = args.final && args.runEnd === "failed";

            await ctx.db.patch("persistentStreams", args.streamId, { status, ...(steers && { steers }), ...(failed && { runFailed: true as const }) });
        }

        // The run's end: one event per reply, keyed by its stream. A redelivered end finds the event and writes nothing more.
        if (args.final && args.runEnd !== undefined) {
            await recordRunEnd(ctx, { outcome: args.runEnd, streamId: args.streamId, threadId: stream.threadId });
        }
    });

export const setStreamStatus = internalMutation
    .input({
        /** The writing run's epoch (`run-epoch.ts`): a run a newer one replaced sets nothing, in the same transaction as the check. */
        runEpoch: v.optional(v.number()),
        status: streamStatusValidator,
        streamId: v.id("persistentStreams"),
    })
    .mutation(async ({ args, ctx }) => {
        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: args.streamId } });

        if (!stream) {
            throw new LunoraError("NOT_FOUND", "Stream not found");
        }

        assertCurrentRun(stream, args.runEpoch);

        // The same refusal as `addChunk`: a paused stream stays live for its resume, so the run that paused it does not end it here.
        if (args.runEpoch !== undefined && stream.pause !== undefined) {
            throw new LunoraError(RUN_REPLACED, "The run is paused or being resumed");
        }

        if (stream.status !== "pending" && stream.status !== "streaming") {
            console.log("Stream is already finalized; ignoring status change", stream);

            return;
        }

        // Any status past the live ones ends the run: a steer it never took keeps no text on the row.
        const steers = args.status === "pending" || args.status === "streaming" ? undefined : withoutQueuedText(stream.steers as SteerEntry[] | undefined);

        await ctx.db.patch("persistentStreams", args.streamId, {
            status: args.status,
            ...(steers && { steers }),
        });

        // A live stream set to error is a failed run: its final chunk may have been refused, so the end is recorded here.
        if (args.status === "error") {
            await recordRunEnd(ctx, { outcome: "failed", streamId: args.streamId, threadId: stream.threadId });
        }
    });

/** Whether any reply of the thread is still live. */
export const hasLiveStream = async (ctx: QueryCtx | MutationCtx, threadId: string): Promise<boolean> => {
    const { page } = await ctx.db.persistentStreams.findMany({ limit: 1, where: { status: { in: ["pending", "streaming"] }, threadId } });

    return page.length > 0;
};

/** Every live stream of a thread, read in pages (a thread has one or two; the bound is for a runaway one). */
const liveStreamsOf = async (ctx: MutationCtx, threadId: string): Promise<Doc<"persistentStreams">[]> => {
    const live: Doc<"persistentStreams">[] = [];
    let cursor: string | undefined;

    do {
        const page = await ctx.db.persistentStreams.findMany({
            cursor,
            limit: LIVE_STREAM_PAGE,
            where: { status: { in: ["pending", "streaming"] }, threadId },
        });

        live.push(...page.page);
        cursor = page.isDone ? undefined : (page.continueCursor ?? undefined);
    } while (cursor);

    return live;
};

/**
 * The sidebar's stop for a persistent reply. Each live stream of the thread ends
 * `done` with the chunks it already has, so the run's next chunk write is refused
 * (`CONFLICT`); the run then saves what it has (`finishStoppedReply`). The thread
 * leaves `running` the way a legacy abort does: `abort`, then back to `active` a
 * second later. Returns whether anything was stopped.
 *
 * The run learns of the stop at its next chunk write, or, while a tool step keeps it quiet, when `pipeToPersistentChunks`
 * polls the stream (`STOP_POLL_MS`) and at each finished step. Either way `endStoppedRun` then aborts the model call
 * and the signal its tools get. A tool that ignores that signal still runs to its end, but no further step starts.
 */
export const stopActiveForThread = internalMutation
    .input({
        /**
         * With `refuseOwnerRunFor`: the legacy (app edit) rows the sibling `abort…` call would also end, `"all"` or those at one
         * prompt's order. Decided here, in the one transaction that stops anything, so a refusal leaves the other table untouched too.
         */
        legacyScope: v.optional(v.union(v.literal("all"), v.number())),
        messageId: v.optional(v.string().max(MAX_LENGTH.id)),
        /** With `messageId`: stop that reply only, and nothing when it is no longer live (a sub-agent's own continuation). */
        onlyNamed: v.optional(v.boolean()),
        /**
         * The person asking, for a stop a person presses (`stopRun`, `abortThreadStream`, `abortStreamByMessageId`). When they are
         * not the thread's owner and any run this call would stop is the owner's, it throws `OWNER_RUN` and stops nothing; they
         * also close nothing the owner waits on (a pending request, a goal). Internal callers leave it out.
         */
        refuseOwnerRunFor: v.optional(v.string().max(MAX_LENGTH.id)),
        /**
         * Stop this run only, and nothing when it is no longer live: a late retry of a stop never reaches a newer run.
         * Paused requests of other replies are left as they are.
         */
        streamId: v.optional(v.string().max(MAX_LENGTH.id)),
        threadId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        // Read the live streams in pages (a thread has one or two; the bound is for a runaway one), then stop them.
        const live = await liveStreamsOf(ctx, args.threadId);
        const byRun = args.streamId !== undefined;
        const namedRun = byRun ? live.find((stream) => stream._id === args.streamId) : undefined;

        if (byRun && namedRun === undefined) {
            return false;
        }

        // Settling a stopped run finds its pending row by turn order (`finishStoppedReply`), and a steered run moves to another
        // message's order: with a second live run it could take that run's row, so a stop by run id is refused while one is.
        // Checked here, in the stop's own transaction.
        // An app edit generates through `streamingMessages` at its prompt's order, so it counts as another reply too.
        if (namedRun !== undefined && (live.some((stream) => stream._id !== namedRun._id) || (await hasLiveEdit(ctx, args.threadId as Id<"threads">)))) {
            throw new LunoraError("CONFLICT", "Another reply is running in this thread. Stop them from the app.");
        }

        // A group chat's turn runs its speakers one after another, each a run of its own: stopping one would leave the turn to
        // start the next. Its turn is stopped as a whole, from the app (`stopGroupTurn`). A chat whose participants are all gone
        // runs as an ordinary one again (`steering.ts`).
        if (namedRun !== undefined) {
            const thread = await ctx.db.get("threads", args.threadId as Id<"threads">);

            if (thread?.groupChat && thread.groupChat.participants.length > 0) {
                throw new LunoraError("CONFLICT", "This is a group chat. Stop its turn from the app.");
            }
        }

        if (args.onlyNamed === true && live.every((stream) => stream.messageId !== args.messageId)) {
            return false;
        }

        // A stop that names a prompt ends that prompt's reply only. When no live stream carries the id (a
        // placeholder key, or a reply started from another row), it falls back to the whole thread.
        let named = namedRun === undefined ? [] : [namedRun];

        if (!byRun && args.messageId !== undefined) {
            named = live.filter((stream) => stream.messageId === args.messageId);
        }

        const streams = named.length > 0 ? named : live;
        const stoppedWholeThread = args.messageId !== undefined && named.length === 0 && live.length > 0;

        // One lookup per stream for the whole stop, shared by the kept keys, the immediate disposal and the named-run cleanup.
        const replyKeys = new Map<string, Promise<string>>();
        const replyKeyOf = async (streamId: string): Promise<string> => {
            let key = replyKeys.get(streamId);

            if (key === undefined) {
                key = replyKeyOfStream(ctx, { streamId, threadId: args.threadId as Id<"threads"> });
                replyKeys.set(streamId, key);
            }

            return await key;
        };

        // A person other than the owner ends none of the owner's runs, and closes nothing the owner waits on. Decided before the
        // first write, over both tables, so a refusal leaves everything running (nested mutations commit apart).
        const protectedOwner = await protectedOwnerFor(ctx, {
            callerId: args.refuseOwnerRunFor,
            legacyScope: args.legacyScope,
            streams,
            threadId: args.threadId as Id<"threads">,
        });

        // Nothing of the owner's is live but their goal is working between rounds: another person's stop would do nothing, silently.
        // It is refused like any other stop of the owner's run, so the person is told and their queue is not left waiting on it.
        if (protectedOwner !== undefined && streams.length === 0) {
            const goals = await activeGoalsOf(ctx, args.threadId as Id<"threads">);

            if (goals.length > 0) {
                throwOwnerRun();
            }
        }

        // The commands the run left on the person's computers stop with it. Another person's stop ends none of the owner's.
        // `onlyNamed` ends a sub-agent's own continuation, not the chat's run, so its commands stay.
        if (args.onlyNamed !== true && protectedOwner === undefined) {
            await stopThreadJobs(ctx, args.threadId as Id<"threads">, ctx.now);
        }

        // Replies that stay live share a reply key with a stopped continuation when one pause started several: its
        // references are theirs too, so they are not discarded under them.
        const stopping = new Set(streams.map((stream) => stream._id));
        // A selected stream that is claimed and executing keeps its key too: its run drops the references at its own end.
        let keptKeys: Promise<Set<string>> | undefined;
        const loadKeptKeys = async () => {
            keptKeys ??= Promise.all(
                live
                    .filter(
                        (stream) =>
                            !stopping.has(stream._id) || (stream.runClaimedAt !== undefined && stream.pausedRun === undefined && stream.producer !== "host"),
                    )
                    .map(async (stream) => await replyKeyOf(stream._id)),
            ).then((keys) => new Set(keys));

            return await keptKeys;
        };

        for (const stream of streams) {
            // A coding agent's turn has no run here to notice the stop: end it now, keep the text written so
            // far as the reply, and tell its host to cancel.
            if (stream.producer === "host") {
                await stopHostTurn(ctx, stream, ctx.now);

                continue;
            }

            const steers = withoutQueuedText(stream.steers as SteerEntry[] | undefined);

            // A run that is waiting out a rate limit has no run left to record the steps it finished: do it here, once.
            const waiting = stream.pause !== undefined && stream.pausedRun !== undefined;

            if (waiting) {
                await recordPausedRunUsage(ctx, stream, "stopped");
            }

            // Only a claimed run is still to settle the stop (`finishStoppedReply`); a queued one that has not started
            // never will (`claimStreamRun` refuses a `done` stream), so it leaves nothing for a switch to wait on.
            await patchRow(ctx.db, "persistentStreams", stream, {
                status: "done",
                ...(stream.runClaimedAt !== undefined && { stoppedAt: ctx.now }),
                ...(steers && { steers }),
                ...(waiting && { pausedRun: undefined }),
                ...(stream.pauseHeld === true && { pauseHeld: undefined }),
            });

            // A person's Stop ends what the pause held with the reply, here: released first, it could start and be charged before
            // the caller's own cancel of the delegated runs. Any other stop releases it.
            if (stream.pauseHeld === true) {
                await (args.refuseOwnerRunFor === undefined ? releaseHeldWork(ctx, stream) : cancelHeldWork(ctx, stream));
            }

            // No run is left to end this reply and drop what it was holding: one that never started, or one waiting out a limit.
            if (waiting || stream.runClaimedAt === undefined) {
                const threadId = stream.threadId as Id<"threads">;

                const replyKey = await replyKeyOf(stream._id);

                const kept = await loadKeptKeys();

                if (!kept.has(replyKey)) {
                    // Nothing will spend them now: a late spend reads `abandoned`, not `used`.
                    await discardThreadSecrets(ctx, { abandon: true, replyKey, threadId });
                }
            }
        }

        // The snoozes the stopped waits put on their chats end with the stops. Lifted after every stream above is closed, and
        // each read fresh, so a snooze handed over earlier in this call is seen; the streams stopped here do not take one over.
        for (const stream of streams) {
            const current = await ctx.db.get("persistentStreams", stream._id);

            if (current !== null && current.pause !== undefined) {
                await liftPauseSnooze(ctx, current, stopping);
            }
        }

        // The person is stopping a reply that paused on a request (its stream is already closed), whether or not another reply
        // is live: it is abandoned here, and the secret it kept through the pause goes with it. A reply that was live keeps its
        // own (a stopped run drops them when it ends; one still running needs them). A stop by run id cleans up as a stop of its
        // prompt does: it is the thread's only live run, and the other prompts' replies are left alone.
        const threadId = args.threadId as Id<"threads">;
        // With a live reply, a cheap look first: when nothing is paused on a request there is nothing to discard, and the
        // reply keys of the live streams are not looked up for it. With none live there are no keys to look up, so the cleanup
        // reads the pending requests itself, once, and returns at once when there are none.
        const anyPending = async (): Promise<boolean> => {
            const [pendingRun] = await ctx.db
                .query("toolApprovalRuns")
                .withIndex("by_threadId_status_createdAt", (q) => q.eq("threadId", threadId).eq("status", "pending"))
                .take(1);

            return pendingRun !== undefined;
        };

        if (live.length === 0 || (await anyPending())) {
            const settling = live.filter((stream) => stream.runClaimedAt !== undefined);
            const keep = new Set(await Promise.all(settling.map(async (stream) => await replyKeyOf(stream._id))));
            // A stale id that fell back to the whole thread must not narrow the cleanup to some older reply.
            const cleanupMessageId = namedRun?.messageId ?? (stoppedWholeThread ? undefined : args.messageId);

            // A stop by run id ends that reply only: its key, not its prompt's, which a regenerated sibling shares.
            const namedReplyKey = namedRun === undefined ? undefined : await replyKeyOf(namedRun._id);

            // A request the owner has to answer is theirs to leave open: another person's stop does not abandon it, only their own.
            await discardPausedThreadSecrets(ctx, { keep, messageId: cleanupMessageId, protectedOwner, replyKey: namedReplyKey, threadId });
        }

        // A goal ends with the stop, whether or not a reply is live: between its rounds there is none to stop. A stop of one
        // named stream (`onlyNamed`, a sub-agent's continuation ended by its run, or a stop by run id) ends only that stream's goal, if any.
        // Another person's stop ends only the goals of the runs it stopped, never the owner's goal between rounds.
        const goalEnded =
            args.onlyNamed === true || byRun || protectedOwner !== undefined
                ? await endGoalsOfStreams(
                      ctx,
                      threadId,
                      streams.map((stream) => stream._id),
                  )
                : await endActiveGoals(ctx, threadId, "user");

        // A stopped coding-agent turn can start the next queued message of a worker in this same transaction
        // (`stopHostTurn` → `finishRun`): its stream is new, so the thread is still running.
        const known = new Set(live.map((stream) => stream._id));
        const liveNow = await ctx.db.persistentStreams.findMany({
            limit: LIVE_STREAM_PAGE,
            where: { status: { in: ["pending", "streaming"] }, threadId: args.threadId },
        });
        const startedMeanwhile = liveNow.page.some((stream) => !known.has(stream._id));

        // The thread leaves `running` only when no live reply is left to keep running.
        if (!startedMeanwhile && ((streams.length > 0 && streams.length === live.length) || (goalEnded && live.length === 0))) {
            await patchThread(ctx.db, threadId, { status: "abort", updatedAt: ctx.now });
            await ctx.scheduler.runAfter(1000, internal.agent.streams.resetThreadStatusToActive, { threadId });
        }

        return streams.length > 0 || goalEnded;
    });

/**
 * Deletes an empty pending row and moves the thread's leaf off it onto the row before it, so no branch is left on a
 * deleted row. The parent is read first: an implicit parent cannot be found once its child is gone.
 */
export const removeEmptyPending = async (ctx: MutationCtx, threadId: Id<"threads">, pending: Doc<"messages">) => {
    const parent = await parentOf(ctx, threadId, pending);
    const thread = await ctx.db.get("threads", threadId);

    await deleteMessages(ctx, [pending]);

    if (thread?.activeLeafMessageId === pending._id) {
        await patchRow(ctx.db, "threads", thread, { activeLeafMessageId: parent?._id });

        if (parent) {
            await syncActiveAgent(ctx, threadId, parent._id);
        }
    }
};

/**
 * The run a sidebar stop refused saves the text it still owes its reply: what it wrote since its last
 * finished step (`text`, `reasoning`). Each finished step is already a saved message, so no chunk is read here.
 *
 * The reply's row is the pending one for `order` (the step in flight). A continuation has none until a step
 * saves (start.ts: `forceNewOrder` skips the pending row), so then the text becomes a new row at `order`, after
 * `promptMessageId`, the way the agent saves a continuation's rows. No text, no row.
 *
 * Only a stream a stop ended counts: a timeout or a failure is left to the run's own error path. The thread
 * leaves `running` in every case it returns true (an `archived` one stays archived).
 * Returns whether the stream was stopped, and the id of the row it saved.
 * Called once per run: a redelivery never gets here (`claimStreamRun`), and a second Stop finds no live stream.
 */
export const finishStoppedReply = internalMutation
    .input({
        agentName: v.optional(v.string().max(MAX_LENGTH.short)),
        /** A continuation's rows take their own order and branch from the tool result (`promptMessageId`). */
        continuation: v.boolean(),
        /** The person whose terms masked `pendingText` and `pendingReasoning` (a shared thread's, `endStoppedRun`); stamped on the saved row. */
        maskOwner: v.optional(v.string().max(MAX_LENGTH.id)),
        order: v.number(),
        pendingReasoning: v.sensitive(v.string().max(MAX_LENGTH.document)),
        pendingText: v.sensitive(v.string().max(MAX_LENGTH.document)),
        promptMessageId: v.string().max(MAX_LENGTH.id),
        streamId: v.id("persistentStreams"),
    })
    .output(v.object({ messageId: v.optional(v.id("messages")), stopped: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: args.streamId } });

        if (!stream || stream.status !== "done") {
            return { stopped: false };
        }

        const threadId = stream.threadId as Id<"threads">;
        let messageId: Id<"messages"> | undefined;

        // The owed text is saved below, in this transaction, so the stop is settled when it commits.
        if (stream.stoppedAt !== undefined) {
            await patchRow(ctx.db, "persistentStreams", stream, { stoppedAt: undefined });
        }

        // A steered run carries on below its latest steered message (`chat/steering.ts`): its pending
        // row and the text it owes belong in that message's order, with that message as their prompt.
        const steeredId = latestSteerMessageId(stream.steers as SteerEntry[] | undefined);
        const steerRow = steeredId ? await ctx.db.messages.findFirst({ where: { _id: steeredId as Id<"messages">, threadId } }) : null;
        const order = steerRow?.order ?? args.order;

        let pending = await ctx.db.messages.findFirst({
            orderBy: [{ stepOrder: "desc" }],
            where: { order, status: "pending", threadId, tool: false },
        });

        // The delivered steer's row is gone (deleted since), but `insertSteerRow` already moved the run's pending row
        // into that row's order, so the run's own order finds nothing. The delivery recorded that row's id: saving into
        // it keeps the owed text, and an empty one is removed instead of left pending.
        const movedId = steeredId && !steerRow ? latestSteerPendingId(stream.steers as SteerEntry[] | undefined) : undefined;

        if (!pending && movedId) {
            const moved = await ctx.db.messages.findFirst({ where: { _id: movedId as Id<"messages">, threadId } });

            pending = moved?.status === "pending" && !moved.tool ? moved : null;
        }

        if (args.pendingText.length === 0 && args.pendingReasoning.length === 0) {
            // Nothing owed: the step in flight wrote no text, so its empty placeholder goes. Left pending, the abort
            // that ends the run would mark it failed, and the reply would reload as an error.
            if (pending) {
                await removeEmptyPending(ctx, threadId, pending);
            }
        } else {
            const content = [
                ...(args.pendingReasoning ? [{ text: args.pendingReasoning, type: "reasoning" as const }] : []),
                ...(args.pendingText ? [{ text: args.pendingText, type: "text" as const }] : []),
            ];
            let placement = args.continuation
                ? { overrideOrder: args.order, parentMessageId: args.promptMessageId, promptMessageId: undefined }
                : { overrideOrder: undefined, parentMessageId: undefined, promptMessageId: args.promptMessageId as Id<"messages"> };

            if (steerRow) {
                placement = { overrideOrder: undefined, parentMessageId: undefined, promptMessageId: steerRow._id };
            }

            const saved = await addMessagesHandler(ctx, {
                agentName: args.agentName,
                failPendingSteps: false,
                ...(args.maskOwner !== undefined && { maskOwner: args.maskOwner }),
                messages: [{ message: { content, role: "assistant" }, status: "success" }],
                pendingMessageId: pending?._id,
                threadId,
                userId: stream.userId,
                ...placement,
            });

            messageId = saved.messages[0]?._id as Id<"messages"> | undefined;
        }

        // Another reply still running keeps the thread running: a stop by run id can leave one. A chat archived since the stop stays
        // archived: this save comes late, and only its text is still owed.
        if (!(await hasLiveStream(ctx, threadId))) {
            await patchThread(ctx.db, threadId, { status: "active", updatedAt: ctx.now }, { keepArchived: true });
        }

        return { stopped: true, ...(messageId !== undefined && { messageId }) };
    });

/**
 * A stopped run that ended without saving its owed text (`failRun`: setup or the finish threw) will never
 * save it, so the stop is as settled as it will get and a model switch need not wait for it (`hasUnsettledStop`).
 */
export const settleStoppedRun = internalMutation
    .input({ streamId: v.id("persistentStreams") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: args.streamId } });

        if (stream?.stoppedAt !== undefined) {
            await patchRow(ctx.db, "persistentStreams", stream, { stoppedAt: undefined });
        }

        return null;
    });

export const getStreamStatus = internalQuery
    .input({
        streamId: v.id("persistentStreams"),
    })
    .output(v.from(streamStatusValidator))
    .query(async ({ args, ctx }) => {
        const stream = await ctx.db.get("persistentStreams", args.streamId);

        return (stream?.status ?? "error") as StreamStatus;
    });

export const getStreamText = internalQuery
    .input({
        streamId: v.id("persistentStreams"),
    })
    .output(
        v.object({
            /** A coding agent's running turn only (`acp/lib/activity.ts`): its latest plan and its tool calls. Live only. */
            hostActivity: v.optional(
                v.object({
                    helpers: v.optional(vHostActivityHelpers),
                    plan: v.optional(
                        v.array(
                            v.object({
                                content: v.string().max(500),
                                priority: v.union(v.literal("high"), v.literal("medium"), v.literal("low")),
                                status: v.union(v.literal("pending"), v.literal("in_progress"), v.literal("completed")),
                            }),
                        ),
                    ),
                    silentMinutes: v.optional(v.number()),
                    tools: v.array(
                        v.object({
                            exit: v.optional(
                                v.object({
                                    // eslint-disable-next-line unicorn/max-nested-calls -- Spelled out inline, however deep: codegen reads only an inline validator
                                    code: v.optional(v.number()),
                                    // eslint-disable-next-line unicorn/max-nested-calls -- codegen reads only an inline validator, so it is spelled out however deep
                                    signal: v.optional(v.string().max(32)),
                                }),
                            ),
                            id: v.string().max(128),
                            output: v.optional(v.string().max(2000)),
                            status: v.union(
                                v.literal("pending"),
                                v.literal("in_progress"),
                                v.literal("completed"),
                                v.literal("failed"),
                                v.literal("cancelled"),
                                v.literal("declined"),
                            ),
                            title: v.string().max(500),
                            toolKind: v.string().max(64),
                        }),
                    ),
                    waitsForServer: v.optional(v.literal(true)),
                }),
            ),
            /** A coding agent's turn only (`acp/`). */
            hostState: v.optional(v.union(v.literal("accepted"), v.literal("received"), v.literal("running"), v.literal("ended"))),
            /** Where in `text` the person added words to a running coding-agent turn (`steer` events): drawn as dividers (`acp/lib/host-steers.ts`). */
            hostSteers: v.optional(v.array(v.object({ at: v.number(), words: v.string().max(MAX_REPLY_STEER_CHARS) }))),
            messageId: v.optional(v.string()),
            reasoning: v.string(), // Concatenated reasoning from all chunks
            /** Group chat: who is speaking. `text`/`reasoning` then cover only their reply. */
            speaker: v.optional(v.object({ name: v.string(), skillId: v.string() })),
            status: streamStatusValidator,
            streamingConfig: v.optional(
                v.object({
                    contentType: v.string(),
                    customSystemPrompt: v.optional(v.string()),
                    enabledFeatures: v.optional(v.array(v.string())),
                    imageSize: v.optional(v.string()),
                    model: v.string(),
                    reasoningEffort: v.optional(v.number()),
                    researchDepth: v.optional(v.string()),
                    searchMode: v.optional(v.string()),
                    statelessMode: v.optional(v.boolean()),
                }),
            ),
            text: v.string(),
            threadId: v.optional(v.string()),
            /** The MCP tool calls running now, each with its latest report (`chat/lib/mcp-progress.ts`); absent when none. */
            toolProgress: v.optional(
                v.array(
                    v.object({
                        message: v.optional(v.string().max(MAX_LENGTH.short)),
                        phase: v.optional(v.union(v.literal("running"), v.literal("writing"))),
                        progress: v.number(),
                        serverName: v.string().max(MAX_LENGTH.short),
                        toolCallId: v.string().max(MAX_LENGTH.id),
                        toolName: v.string().max(MAX_LENGTH.short),
                        total: v.optional(v.number()),
                    }),
                ),
            ),
            userId: v.optional(v.string()),
        }),
    )
    .query(async ({ args, ctx }) => {
        const stream = await ctx.db.get("persistentStreams", args.streamId);

        if (!stream) {
            throw new LunoraError("NOT_FOUND", "Stream not found");
        }

        let text = "";
        let reasoning = "";
        let speaker: { name: string; skillId: string } | undefined;
        let toolProgress: OpenToolProgress[] = [];
        let hostActivity: HostActivity | undefined;
        const hostSteers: SavedHostSteer[] = [];

        if (stream.status !== "pending") {
            // Every page: a long turn writes more chunks than one page holds, and the activity of its later steps is in them.
            const allChunks: Doc<"persistentChunks">[] = [];
            let cursor: string | undefined;

            do {
                const page = await ctx.db.persistentChunks.findMany({
                    cursor,
                    orderBy: [{ seq: "asc" }],
                    where: { streamId: args.streamId },
                });

                allChunks.push(...page.page);
                cursor = page.isDone ? undefined : (page.continueCursor ?? undefined);
            } while (cursor);
            // In a group turn, earlier participants' replies are already saved
            // messages; only the current speaker's text is still "streaming".
            // Likewise the text before a steered message (`restart`).
            const lastMarker = allChunks.findLastIndex((chunk) => chunk.speaker || chunk.restart);
            const chunks = lastMarker === -1 ? allChunks : allChunks.slice(lastMarker);

            speaker = lastMarker === -1 ? undefined : (allChunks[lastMarker]?.speaker ?? undefined);

            // Only the newest report per call goes out, from the chunks of the current reply; a settled stream runs no call.
            if (stream.status === "streaming") {
                toolProgress = openToolProgress(chunks);

                if (stream.producer === "host") {
                    const silentMinutes = await silentMinutesOf(ctx, stream, allChunks, ctx.now);

                    hostActivity = hostActivityOf(allChunks);

                    if (silentMinutes !== undefined) {
                        hostActivity = { ...(hostActivity ?? { tools: [] }), silentMinutes };
                    }
                }
            }

            // A steer delivered whose marker is not written yet (the next step never started: a stop or a failure came
            // first): everything written so far is above the steered message, so nothing is the current reply's.
            const deliveries = new Set((stream.steers ?? []).flatMap((entry) => (entry.status === "delivered" && entry.messageId ? [entry.messageId] : [])));

            if (deliveries.size <= allChunks.filter((chunk) => chunk.restart).length) {
                text = chunks.map((chunk) => chunk.text).join("");
                reasoning = chunks.map((chunk) => chunk.reasoning || "").join("");

                // The words the person added to a coding agent's turn stand where the agent took them: at the length of the text before them.
                if (stream.producer === "host") {
                    let length = 0;

                    for (const chunk of chunks) {
                        if (chunk.event?.kind === "steer") {
                            addSteerPlace(hostSteers, length, chunk.event.text);
                        }

                        length += chunk.text.length;
                    }
                }
            }
        }

        return {
            ...(hostActivity !== undefined && { hostActivity }),
            ...(stream.hostState !== undefined && { hostState: stream.hostState }),
            ...(hostSteers.length > 0 && { hostSteers }),
            messageId: stream.messageId,
            reasoning,
            ...(speaker && { speaker }),
            status: stream.status as StreamStatus,
            streamingConfig: stream.streamingConfig,
            text,
            threadId: stream.threadId,
            ...(toolProgress.length > 0 && { toolProgress }),
            userId: stream.userId,
        };
    });

/** Statuses after which a stream writes no more chunks (`http-api.ts` stops polling on them too). */
const SETTLED_STREAM_STATUSES: ReadonlySet<string> = new Set(["done", "error", "timeout"]);

/** Newest approval rows of a thread read to find the stream's own. */
const PENDING_REQUEST_ROWS = 20;

/**
 * The first request this stream's run paused on that nobody has answered. A run records its
 * `toolApprovalRuns` rows before its stream closes, so one created since the stream began is this
 * run's; an older pending row belongs to an earlier turn.
 */
const pendingRequestOfStream = async (
    ctx: Pick<QueryCtx, "db">,
    stream: Doc<"persistentStreams">,
): Promise<{ question?: string; toolCallId: string; toolName: string | null } | undefined> => {
    const rows = await ctx.db
        .query("toolApprovalRuns")
        .withIndex("by_threadId", (q) => q.eq("threadId", stream.threadId))
        .order("desc")
        .take(PENDING_REQUEST_ROWS);
    const mine = rows.filter((row) => row.status === "pending" && row.createdAt >= stream._creationTime).toSorted((a, b) => a.createdAt - b.createdAt);

    if (mine.length === 0) {
        return undefined;
    }

    const open = await openRequestsOfThread(ctx, stream.threadId as Id<"threads">);

    for (const row of mine) {
        const request = open.get(row.approvalId);

        if (request?.toolCallId) {
            const asked = request.toolName === ASK_USER_TOOL_NAME ? (request.input as { question?: unknown; questions?: unknown } | undefined) : undefined;
            // A multi-question call has no `question`: its questions are listed one per line.
            const question = Array.isArray(asked?.questions)
                ? asked.questions
                      .map((entry: { question?: unknown }) => entry.question)
                      .filter((text) => typeof text === "string")
                      .join("\n")
                : asked?.question;

            return { ...(typeof question === "string" && { question }), toolCallId: request.toolCallId, toolName: request.toolName };
        }
    }

    return undefined;
};

export const getChunksAfter = internalQuery
    .input({
        afterIndex: v.number(),
        /**
         * Check the thread's lock before answering. Default true: a caller that does
         * not pass it is always checked. The chunk poll passes false on its later
         * reads, which are checked anyway whenever they return chunks or a settled status.
         */
        checkLock: v.optional(v.boolean()),
        streamId: v.id("persistentStreams"),
        /**
         * The thread and user the caller says the stream belongs to. A stream of anyone else answers as a
         * missing one. Passed by `/chat/chunks`, which crosses shards as the system and so cannot lean on
         * the shard's own caller checks.
         */
        threadId: v.optional(v.string().max(MAX_LENGTH.id)),
        userId: v.optional(v.string().max(MAX_LENGTH.id)),
        /**
         * Say what a run that ended `done` is waiting for: the public API's blocking read and relay
         * ask, because their caller has no composer to show a pending question in.
         */
        withPendingRequest: v.optional(v.boolean()),
    })
    .output(
        v.object({
            chunks: v.array(
                v.object({
                    reasoning: v.optional(v.string()),
                    restart: v.optional(v.boolean()),
                    speaker: v.optional(v.object({ name: v.string(), skillId: v.string() })),
                    text: v.string(),
                    toolProgress: v.optional(
                        v.object({
                            ended: v.optional(v.boolean()),
                            message: v.optional(v.string().max(MAX_LENGTH.short)),
                            phase: v.optional(v.union(v.literal("running"), v.literal("writing"))),
                            progress: v.optional(v.number()),
                            serverName: v.string().max(MAX_LENGTH.short),
                            toolCallId: v.string().max(MAX_LENGTH.id),
                            toolName: v.string().max(MAX_LENGTH.short),
                            total: v.optional(v.number()),
                        }),
                    ),
                }),
            ),
            /**
             * The stream's thread was locked after the stream started. Answered in
             * this query so the poll needs no second round trip. A locked stream
             * returns no chunks, and `locked` is false whenever the lock was not checked.
             */
            locked: v.boolean(),
            /**
             * Set only when asked (`withPendingRequest`) and the stream ended `done` with a tool-approval
             * request or question its run paused on, still unanswered: the reply is not finished, a person
             * has to answer first. `question` is an `askUser` call's text.
             */
            pendingRequest: v.optional(v.object({ question: v.optional(v.string()), toolCallId: v.string(), toolName: v.union(v.string(), v.null()) })),
            /**
             * Read in the SAME query as the chunks, so the two agree: a stream
             * seen `done` has its final chunk in `chunks`. Two separate queries
             * could see the final chunk's mutation land between them and report
             * `done` without it — the relay then closed one chunk short.
             */
            status: streamStatusValidator,
            /** Position after the last chunk returned — or the cursor itself when nothing is new. */
            totalChunks: v.number(),
        }),
    )
    .query(async ({ args: { afterIndex, checkLock = true, streamId, threadId, userId, withPendingRequest }, ctx }) => {
        // One indexed row, not an un-hinted `db.get` (which probes every table).
        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: streamId } });

        // A missing stream is an error, not a lock: an expired one must not read as "This chat is locked."
        // Someone else's stream is the same answer, so it cannot be told from a missing one.
        if (!stream || (userId !== undefined && stream.userId !== userId) || (threadId !== undefined && stream.threadId !== threadId)) {
            return { chunks: [], locked: false, status: "error", totalChunks: afterIndex };
        }

        const status = stream.status as StreamStatus;
        const mustCheck = checkLock || SETTLED_STREAM_STATUSES.has(status);
        const lockedAnswer = { chunks: [], locked: true, status, totalChunks: afterIndex };

        // Before any content leaves: at once when asked, and always when the stream has settled.
        if (mustCheck && (await streamLockedAfterStart(ctx, stream))) {
            return lockedAnswer;
        }

        const toChunk = (c: Pick<Doc<"persistentChunks">, "reasoning" | "restart" | "speaker" | "text" | "toolPhase" | "toolProgress">) => {
            const toolProgress = toolProgressOf(c);

            return {
                reasoning: c.reasoning ?? undefined,
                ...(c.restart && { restart: true }),
                ...(c.speaker && { speaker: c.speaker }),
                text: c.text,
                ...(toolProgress && { toolProgress }),
            };
        };

        // Only the chunks past the cursor, in order. With nothing new this is
        // an empty index range: the poll reads the stream row and no chunk.
        const { page } = await ctx.db.persistentChunks.findMany({
            orderBy: [{ seq: "asc" }],
            where: { seq: { gte: afterIndex }, streamId },
        });
        const lastChunk = page.at(-1);

        // A later read of a long-poll skipped the check above; check before these chunks leave.
        if (!mustCheck && page.length > 0 && (await streamLockedAfterStart(ctx, stream))) {
            return lockedAnswer;
        }

        const pendingRequest = withPendingRequest && status === "done" ? await pendingRequestOfStream(ctx, stream) : undefined;

        return {
            chunks: page.map((chunk) => toChunk(chunk)),
            locked: false,
            ...(pendingRequest && { pendingRequest }),
            status,
            totalChunks: lastChunk ? lastChunk.seq + 1 : afterIndex,
        };
    });

// ---------------------------------------------------------------------------
// Pausing a run on a provider rate limit (`chat/lib/rate-limit-pause.ts`)
// ---------------------------------------------------------------------------

export const isLiveStream = (stream: { status: string }): boolean => stream.status === "pending" || stream.status === "streaming";

/** A pause this far past its retry time has lost its resume (a dead-lettered or dropped job): "Retry now" queues another. */
const RESUME_OVERDUE_MS = 30 * 1000;

/** A reply row the model never wrote into: the placeholder a step opens before its call, left behind when that call is rejected. */
export const isEmptyPlaceholder = (row: Doc<"messages">): boolean => {
    const message = row.message as { content?: unknown; role?: string } | undefined;

    return (
        !row.tool &&
        (row.status === "pending" || row.status === "failed") &&
        message?.role === "assistant" &&
        (message.content === undefined || (Array.isArray(message.content) && message.content.length === 0))
    );
};

/** Queue the resume of a pause: the run's own job again, with the pause's id, which it must claim before it does anything. */
export const enqueueRunResume = async (pause: NonNullable<Doc<"persistentStreams">["pause"]>, delayMs: number): Promise<void> => {
    await enqueueJob(internal.chat.execute.runStreamingAgent, { ...pause.run, resume: pause.id }, { delayMs });
};

/**
 * The paused run's reply can no longer be continued: the row it continues from is gone, or the thread has a later stream
 * (a regenerate, an edit, a new message), which makes this reply a branch nobody is reading. Streams are created in order,
 * so a later one is the latest by creation time; ties fail closed.
 */
export const isSuperseded = async (ctx: MutationCtx, stream: Doc<"persistentStreams">, from: string): Promise<boolean> => {
    const threadId = stream.threadId as Id<"threads">;
    const anchor = await ctx.db.messages.findFirst({ where: { _id: from as Id<"messages">, threadId } });

    if (!anchor) {
        return true;
    }

    const { page } = await ctx.db.persistentStreams.findMany({ limit: 3, orderBy: [{ _creationTime: "desc" }], where: { threadId: stream.threadId } });

    if (page.some((other) => other._id !== stream._id && other._creationTime >= stream._creationTime)) {
        return true;
    }

    // An edit streams through `streamingMessages` (`streamAsync`), not a persistent stream, and leaves this run's anchor in
    // place. A resumed run never writes `streamingMessages` rows itself, so any row born after the pause stream is an edit's.
    const { page: edits } = await ctx.db.streamingMessages.findMany({
        limit: 3,
        orderBy: [{ _creationTime: "desc" }],
        where: { threadId: stream.threadId as Id<"threads"> },
    });

    return edits.some((edit) => edit._creationTime >= stream._creationTime);
};

/** An edit is generating on the thread: it holds the thread's `running` status the way a live persistent stream does. */
const hasLiveEdit = async (ctx: MutationCtx, threadId: Id<"threads">): Promise<boolean> => {
    const live = await ctx.db
        .query("streamingMessages")
        .withIndex("threadId_state_order_stepOrder", (q) => q.eq("threadId", threadId).eq("stateKind", "streaming"))
        .take(1);

    return live.length > 0;
};

/**
 * Lifts the snooze a rate-limit pause put on its thread (`pauseRunForRateLimit`). It puts back the value the snooze replaced
 * (`pauseSnooze.previousUntil`, if still ahead), so an owner's own snooze survives the pause. `leaving` names paused replies
 * that end in the same call (a Retry now resuming them), so they do not count as still paused.
 *
 * While another reply on the chat is still paused, the snooze stays: it passes to that reply (`pauseSnooze`), so the reply
 * that ends last lifts it. Lifting does nothing once the snooze is no longer the one this pause set. Lifting writes no
 * choice (`snoozeChosenAt` stays).
 */
const liftPauseSnooze = async (ctx: MutationCtx, stream: Doc<"persistentStreams">, leaving: ReadonlySet<string> = new Set()): Promise<void> => {
    const { pauseSnooze } = stream;

    if (pauseSnooze === undefined) {
        return;
    }

    const threadId = stream.threadId as Id<"threads">;
    const thread = await ctx.db.get("threads", threadId);

    // Only the snooze this record set is the one it may end or hand on. A later snooze (another pause's, or the owner's) is not this reply's.
    if (thread === null || thread.snoozedUntil !== pauseSnooze.until) {
        return;
    }

    const live = await liveStreamsOf(ctx, threadId);
    const stillPaused = live.find((other) => other._id !== stream._id && other.pause !== undefined && !leaving.has(other._id));

    if (stillPaused !== undefined) {
        await patchRow(ctx.db, "persistentStreams", stillPaused, { pauseSnooze });

        return;
    }

    const restore = pauseSnooze.previousUntil !== undefined && pauseSnooze.previousUntil > ctx.now ? pauseSnooze.previousUntil : undefined;

    await patchRow(ctx.db, "threads", thread, { snoozedUntil: restore });
};

/** Ends a paused run that will not resume: records what it did, closes its stream, and frees the thread unless another reply is live on it. */
export const endPausedRun = async (
    ctx: MutationCtx,
    stream: Doc<"persistentStreams">,
    options: { holdThread?: boolean; outcome?: "completed" | "stopped" } = {},
): Promise<void> => {
    await recordPausedRunUsage(ctx, stream, options.outcome ?? "stopped");
    // No run will take a follow-up typed during the pause: its text goes, as on every other end of a stream.
    const steers = withoutQueuedText(stream.steers as SteerEntry[] | undefined);

    await patchRow(ctx.db, "persistentStreams", stream, { pausedRun: undefined, pauseHeld: undefined, status: "done", ...(steers && { steers }) });

    if (stream.pauseHeld === true) {
        await releaseHeldWork(ctx, stream);
    }

    // A stopped wait gives its chat back: the snooze the pause put on it ends with the pause.
    await liftPauseSnooze(ctx, stream);

    const { page } = await ctx.db.persistentStreams.findMany({
        limit: 2,
        where: { status: { in: ["pending", "streaming"] }, threadId: stream.threadId },
    });

    // `holdThread`: a goal owns the thread's status until it ends, as after a run that finished itself.
    if (!options.holdThread && page.every((other) => other._id === stream._id) && !(await hasLiveEdit(ctx, stream.threadId as Id<"threads">))) {
        await patchThread(ctx.db, stream.threadId as Id<"threads">, { status: "active", updatedAt: ctx.now });
    }
};

const vPauseOutcome = v.object({
    paused: v.boolean(),
    reason: v.optional(v.union(v.literal("not_live"), v.literal("steered"), v.literal("step_repeated"), v.literal("too_long"), v.literal("too_many_pauses"))),
    retryAt: v.optional(v.number()),
});

/**
 * Removes the empty placeholder a failed step-cap wrap-up left (`execute.ts`): the agent marks its row failed when its call is
 * rejected, and the reply would show that error beside its answer. Only the row the wrap-up named goes, and only while it is still
 * empty. A row of another reply or run is never named here, so it is never removed.
 */
export const removeWrapUpPlaceholder = internalMutation
    .input({ placeholderId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const placeholder = await ctx.db.messages.findFirst({ where: { _id: args.placeholderId as Id<"messages">, threadId: args.threadId } });

        if (placeholder && isEmptyPlaceholder(placeholder)) {
            await removeEmptyPending(ctx, args.threadId, placeholder);
        }

        return null;
    });

/**
 * A run whose model call was rejected with a rate limit asks to wait it out. On a yes the stream stays live with
 * `pause` set, the rejected step's empty placeholder row is removed (the resume opens its own), the expiry is moved past
 * the retry time, and the resume is queued for it. On a no the run fails as it always did, with the provider's message.
 *
 * Refused when the stream is not live (a stop got there first), when a steered message was delivered into the run (the
 * resume would put its rows under the wrong prompt), or when the caps in `planPause` say so.
 *
 * `replyRowIds` and `stepsUsed` are what THIS invocation of the run did; they are added to what the earlier ones did
 * (`pausedRun`), so the resume knows how many steps are left and the run can record one reply when it ends.
 */
export const pauseRunForRateLimit = internalMutation
    .input({
        /** The row the rejected step continues from: the last row this run saved, else the prompt. */
        from: v.string().max(MAX_LENGTH.id),
        /** The row the rejected step opened before its call, if it opened one: the only row a pause removes. */
        placeholderId: v.optional(v.string().max(MAX_LENGTH.id)),
        provider: v.optional(v.string().max(MAX_LENGTH.short)),
        replyRowIds: v.array(v.string().max(MAX_LENGTH.id)),
        /** `false`: the person resumes the run, so no resume is queued (`usage-limit-settings.ts`). Absent: it resumes at `retryAt`. */
        resumeAfterLimit: v.optional(v.boolean()),
        retryAt: v.optional(v.number()),
        run: v.object({ ...runStreamingAgentFields }),
        /** The pausing run's epoch (`run-epoch.ts`): a run a newer one replaced pauses nothing. */
        runEpoch: v.optional(v.number()),
        skill: v.optional(v.object({ id: v.optional(v.string().max(MAX_LENGTH.id)), name: v.string().max(MAX_LENGTH.short) })),
        /** `true`: the chat is snoozed until `retryAt`, when the provider reported a reset time (`usage-limit-settings.ts`). */
        snoozeUntilReset: v.optional(v.boolean()),
        status: v.number(),
        stepsUsed: v.number(),
        streamId: v.id("persistentStreams"),
        timeZone: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(vPauseOutcome)
    .mutation(async ({ args, ctx }) => {
        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: args.streamId } });

        if (!stream || !isLiveStream(stream)) {
            return { paused: false, reason: "not_live" as const };
        }

        assertCurrentRun(stream, args.runEpoch);

        if (stream.pause !== undefined) {
            return { paused: false, reason: "not_live" as const };
        }

        if ((stream.steers as SteerEntry[] | undefined)?.some((entry) => entry.status === "delivered")) {
            return { paused: false, reason: "steered" as const };
        }

        // The step is named by the row it continues from: the same row means the same step, so a step rejected again
        // after its pause is not paused on twice.
        const stepKey = args.from;
        const plan = planPause({
            earlySteps: stream.earlySteps ?? [],
            now: ctx.now,
            pausedSteps: stream.pausedSteps ?? [],
            rateLimit: { ...(args.retryAt !== undefined && { retryAt: args.retryAt }), status: args.status },
            stepKey,
        });

        if (!plan.pause) {
            return { paused: false, reason: plan.reason };
        }

        // The rejected step opened a placeholder before its call (the agent marks it failed when the call is rejected).
        // The resume opens its own, so this one goes, or the reply would show an error beside the answer. Only the row
        // this run named goes: a sibling reply's failed row, or another run's placeholder, shares its prompt and order.
        const threadId = stream.threadId as Id<"threads">;
        const placeholder = args.placeholderId ? await ctx.db.messages.findFirst({ where: { _id: args.placeholderId as Id<"messages">, threadId } }) : null;

        if (placeholder && isEmptyPlaceholder(placeholder)) {
            await removeEmptyPending(ctx, threadId, placeholder);
        }

        const earlier = stream.pausedRun;
        const pausedSteps = [...(stream.pausedSteps ?? []), stepKey];
        const pausedRun = {
            replyRowIds: [...new Set([...(earlier?.replyRowIds ?? []), ...args.replyRowIds])],
            stepsUsed: (earlier?.stepsUsed ?? 0) + args.stepsUsed,
            ...((args.skill ?? earlier?.skill) && { skill: args.skill ?? earlier?.skill }),
            ...((args.timeZone ?? earlier?.timeZone) && { timeZone: args.timeZone ?? earlier?.timeZone }),
        };
        // The person resumes this run themselves (`resumeAfterLimit: false`): the pause is the same, only no resume is queued.
        const held = stream.pauseRequestedAt !== undefined && !(await isSuperseded(ctx, stream, args.from));
        const awaitsPerson = args.resumeAfterLimit === false || held;
        const pause = {
            from: args.from,
            id: `${ctx.now}-${pausedSteps.length}`,
            ...(args.provider !== undefined && { provider: args.provider }),
            reason: "rate_limit" as const,
            retryAt: plan.retryAt,
            run: args.run,
            status: args.status,
        };

        // Snoozed until the reset, only when the provider reported one (a default wait has no reset to snooze to), and only
        // for the thread's owner's own run: the snooze is the owner's active list. A later snooze the owner chose stays.
        // The value a shorter snooze replaces is kept on the stream, so lifting this snooze puts back the owner's own.
        const thread = await ctx.db.get("threads", threadId);
        const snoozes =
            args.snoozeUntilReset === true &&
            args.retryAt !== undefined &&
            thread !== null &&
            thread.userId === args.run.userId &&
            (thread.snoozedUntil ?? 0) < plan.retryAt;

        // When another paused reply set the snooze this one extends, the value to restore is the owner's own, which that reply
        // recorded. Restoring the other reply's snooze would hide the chat after both have resumed.
        const current = thread?.snoozedUntil;
        const liveNow = snoozes && current !== undefined ? await liveStreamsOf(ctx, threadId) : [];
        const otherOwner = liveNow.find((other) => other._id !== stream._id && other.pauseSnooze?.until === current);
        const previous = otherOwner === undefined ? current : otherOwner.pauseSnooze?.previousUntil;

        const heldLapsed = lapseHeldSteers(stream.steers as SteerEntry[] | undefined);

        await patchRow(ctx.db, "persistentStreams", stream, {
            expiresAt: Math.max(stream.expiresAt, plan.retryAt + STREAM_TTL_MS, held ? ctx.now + HELD_PAUSE_TTL_MS : 0),
            pause,
            pauseAwaitsPerson: awaitsPerson ? true : undefined,
            pausedRun,
            pausedSteps,
            pauseHeld: held ? true : undefined,
            pauseRequestedAt: undefined,
            // A run that waits takes no teammate's message: what is held goes back to its sender.
            ...(heldLapsed && { steers: heldLapsed }),
            // The provider gave no reset time: `retryAt` is the default wait, not a reset the person can rely on.
            pauseResetUnreported: args.retryAt === undefined ? true : undefined,
            // Not stamped as the owner's choice (`snoozeChosenAt` is left alone), so an owner's own snooze chosen before this
            // pause and delivered after it still applies.
            pauseSnooze: thread !== null && snoozes ? { ...(previous !== undefined && { previousUntil: previous }), until: plan.retryAt } : undefined,
        });

        if (!awaitsPerson) {
            // A moment after the provider's time, so the resume does not land just before the limit lifts.
            await enqueueRunResume(pause, plan.retryAt - ctx.now + RATE_LIMIT_RESUME_SLACK_MS);
        }

        if (thread !== null && snoozes) {
            await patchRow(ctx.db, "threads", thread, { snoozedUntil: plan.retryAt });
        }

        return { paused: true, retryAt: plan.retryAt };
    });

/** Whether the person asked this run to pause: read by the run between two steps. */
export const isPauseRequested = internalQuery
    .input({ streamId: v.id("persistentStreams") })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const stream = await ctx.db.get("persistentStreams", args.streamId);

        return stream?.pauseRequestedAt !== undefined;
    });

/**
 * The run that stopped between two steps because its person asked: the stream stays live with a pause that queues no resume, the
 * same one a manual usage-limit wait uses, so Resume, Stop, the usage record and the step cap work as they do there. When the
 * request was withdrawn after the run had already stopped, the resume is queued at once. `false` when the stream is not live or
 * holds a delivered steer (its resume would put rows under the wrong prompt) or a newer reply has taken the thread (a hold would
 * park that reply's delegated work): the caller then ends the reply where it is.
 */
export const holdRunForPerson = internalMutation
    .input({
        from: v.string().max(MAX_LENGTH.id),
        replyRowIds: v.array(v.string().max(MAX_LENGTH.id)),
        run: v.object({ ...runStreamingAgentFields }),
        runEpoch: v.optional(v.number()),
        skill: v.optional(v.object({ id: v.optional(v.string().max(MAX_LENGTH.id)), name: v.string().max(MAX_LENGTH.short) })),
        stepsUsed: v.number(),
        streamId: v.id("persistentStreams"),
        timeZone: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: args.streamId } });

        if (!stream || !isLiveStream(stream) || stream.pause !== undefined) {
            return false;
        }

        assertCurrentRun(stream, args.runEpoch);

        if ((stream.steers as SteerEntry[] | undefined)?.some((entry) => entry.status === "delivered") || (await isSuperseded(ctx, stream, args.from))) {
            return false;
        }

        const earlier = stream.pausedRun;
        const held = stream.pauseRequestedAt !== undefined;
        const pause = {
            from: args.from,
            id: `${ctx.now}-p`,
            reason: "rate_limit" as const,
            retryAt: ctx.now,
            run: args.run,
            status: 0,
        };

        const heldLapsed = lapseHeldSteers(stream.steers as SteerEntry[] | undefined);

        await patchRow(ctx.db, "persistentStreams", stream, {
            ...(heldLapsed && { steers: heldLapsed }),
            expiresAt: Math.max(stream.expiresAt, ctx.now + (held ? HELD_PAUSE_TTL_MS : STREAM_TTL_MS)),
            pause,
            pauseAwaitsPerson: held ? true : undefined,
            pausedRun: {
                replyRowIds: [...new Set([...(earlier?.replyRowIds ?? []), ...args.replyRowIds])],
                stepsUsed: (earlier?.stepsUsed ?? 0) + args.stepsUsed,
                ...((args.skill ?? earlier?.skill) && { skill: args.skill ?? earlier?.skill }),
                ...((args.timeZone ?? earlier?.timeZone) && { timeZone: args.timeZone ?? earlier?.timeZone }),
            },
            pauseHeld: held ? true : undefined,
            pauseRequestedAt: undefined,
        });

        if (!held) {
            await enqueueRunResume(pause, 0);
        }

        return true;
    });

const vResumeClaim = v.object({
    /** The run's epoch from here on (`run-epoch.ts`): its writes carry it, and an older run's are refused. */
    epoch: v.number(),
    from: v.string(),
    /** The reply rows the run saved before this pause (all pauses): the resume records one reply covering them and its own. */
    replyRowIds: v.array(v.string()),
    skill: v.optional(v.object({ id: v.optional(v.string()), name: v.string() })),
    /** Steps the run already ran: the resume gets only the rest of the step cap. */
    stepsUsed: v.number(),
    timeZone: v.optional(v.string()),
});

/**
 * The resume job's claim, the pause's counterpart of `claimStreamRun`: only the job that names the stream's CURRENT pause
 * gets it, and only once; it answers with where the run continues, or `null` when the claim is not its. A redelivery, the
 * delayed job after "Retry now" already resumed the run, and a late job of an earlier pause all find the pause gone (or
 * another id) and must do nothing. A stream a stop ended is not live.
 *
 * A pause whose conversation moved on while it waited (`isSuperseded`) is not resumed: the claim ends the run, records
 * what it did and frees the thread, and answers `null` too.
 */
export const claimRunResume = internalMutation
    .input({ pauseId: v.string().max(MAX_LENGTH.short), streamId: v.id("persistentStreams") })
    .output(v.union(vResumeClaim, v.null()))
    .mutation(async ({ args, ctx }) => {
        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: args.streamId } });

        if (!stream || !isLiveStream(stream) || stream.pause?.id !== args.pauseId) {
            return null;
        }

        const { from } = stream.pause;

        if (await isSuperseded(ctx, stream, from)) {
            await endPausedRun(ctx, stream);

            return null;
        }

        // The run that held the stream until now, if it is alive after all, is replaced by this one.
        // (The watchdog's resume decision already moved the epoch: `inspectRun` fences the run it judged dead.)
        const epoch = stream.pauseCause === "interrupted" ? epochOf(stream) : epochOf(stream) + 1;

        // The reply runs again: a snooze this wait took over from a stopped reply ends with the wait, so the chat is not left hidden.
        await liftPauseSnooze(ctx, stream, new Set<string>([String(stream._id)]));

        // The run is about to write again: it gets a fresh expiry, the pause's (set for the wait) would cut it short.
        await patchRow(ctx.db, "persistentStreams", stream, {
            beatAt: ctx.now,
            expiresAt: ctx.now + STREAM_TTL_MS,
            pause: undefined,
            pauseAwaitsPerson: undefined,
            pauseCause: undefined,
            pauseHeld: undefined,
            pauseResetUnreported: undefined,
            // A run whose worker died is resumed while its bot or its owner is paused: it stops after one step.
            ...((await pauseScopeOfThread(ctx, stream.threadId, stream.userId)) === undefined
                ? { pauseScoped: undefined }
                : { pauseRequestedAt: ctx.now, pauseScoped: true as const }),
            pauseSnooze: undefined,
            // This invocation's own claim: the ceiling its beats may extend the expiry to counts from here (`beatExpiry`).
            runClaimedAt: ctx.now,
            runEpoch: epoch,
            toolsInFlight: undefined,
        });

        if (stream.pauseHeld === true) {
            await releaseHeldWork(ctx, stream);
        }

        const done = stream.pausedRun;

        return {
            epoch,
            from,
            replyRowIds: done?.replyRowIds ?? [],
            ...(done?.skill && { skill: done.skill }),
            stepsUsed: done?.stepsUsed ?? 0,
            ...(done?.timeZone && { timeZone: done.timeZone }),
        };
    });

/**
 * The "Retry now" resume: every live stream of the thread that is waiting out a rate limit resumes at once. The wait is ended by
 * queueing the same resume the pause queued — the claim (`claimRunResume`) lets the first of the two run it and drops the
 * other. Asking again once the wait has ended queues nothing, except for a pause whose resume is overdue by
 * {@link RESUME_OVERDUE_MS}: it was lost, and another is queued (the claim keeps two from both running). Returns whether
 * a run was resumed.
 *
 * Cutting a wait short may hit the same limit again, so that step may pause once more (`earlySteps`); a resume that
 * waited the whole pause out gets no such allowance.
 */
export const resumePausedRuns = async (
    ctx: MutationCtx,
    args: { pauseId?: string; resumedBy?: string; streamId?: string; threadId: string },
): Promise<boolean> => {
    const live = await liveStreamsOf(ctx, args.threadId);
    const thread = await ctx.db.get("threads", args.threadId as Id<"threads">);
    const resumes: Doc<"persistentStreams">[] = [];
    let resumed = false;

    for (const stream of live) {
        const { pause } = stream;

        if (args.streamId !== undefined && String(stream._id) !== args.streamId) {
            continue;
        }

        // An interrupted run's resume is the watchdog's (`interrupted.ts`): there is no wait to end early.
        if (!pause || stream.pauseCause !== undefined || (args.pauseId !== undefined && pause.id !== args.pauseId)) {
            continue;
        }

        // A reply its person paused resumes only when it is named, by that person or the thread's owner: "Retry now" for another
        // reply's rate limit leaves it paused.
        if (stream.pauseHeld === true && (args.streamId === undefined || (args.resumedBy !== stream.userId && args.resumedBy !== thread?.userId))) {
            continue;
        }

        // A paused bot, or a pause of everything of the run's owner: it is lifted there, never one reply at a time.
        if ((await pauseScopeOfThread(ctx, args.threadId, stream.userId)) !== undefined) {
            continue;
        }

        const early = pause.retryAt > ctx.now;

        // A pause the person resumes has no queued resume that could be late: once its reset has passed it is due at once.
        if (!early && stream.pauseAwaitsPerson !== true && pause.retryAt > ctx.now - RESUME_OVERDUE_MS) {
            continue;
        }

        const due = { ...pause, retryAt: ctx.now };

        // A reply its person paused keeps its reset time until the resume claims it: the send guard reads it
        // (`ownerRequestOpen`), and a job that is late or lost must not lift that.
        await ctx.db.patch("persistentStreams", stream._id, {
            ...(stream.pauseHeld !== true && { pause: due }),
            ...(early && !stream.earlySteps?.includes(pause.from) && { earlySteps: [...(stream.earlySteps ?? []), pause.from] }),
        });
        // The pause keeps its id, so the resume's claim would pass even if this mutation failed.
        await enqueueJobAfterCommit(ctx, internal.chat.execute.runStreamingAgent, { ...due.run, resume: due.id });
        resumes.push(stream);
        resumed = true;
    }

    // The snooze the waits put on the chat ends with the waits they end (an early resume runs the reply now). Lifted after the
    // loop, so a reply resumed in this same call does not count as one still paused.
    const leaving = new Set<string>(resumes.map((stream) => stream._id));

    // Latest snooze first: lifting a later snooze restores the value it extended, and an earlier reply's snooze can then match it.
    // In stream order the earlier lift finds nothing to match, and the chat stays snoozed to a reset that no longer holds it.
    const latestFirst = resumes.toSorted((a, b) => (b.pauseSnooze?.until ?? 0) - (a.pauseSnooze?.until ?? 0));

    for (const stream of latestFirst) {
        await liftPauseSnooze(ctx, stream, leaving);
    }

    return resumed;
};

/** {@link resumePausedRuns} for a caller outside this transaction. */
export const retryPausedRunsNow = internalMutation
    .input({
        /** Only the pause the person saw: a reply paused again since is left as it is. */
        pauseId: v.optional(v.string().max(MAX_LENGTH.short)),
        /** The person asking: a reply its person paused is resumed only by them or the thread's owner. */
        resumedBy: v.optional(v.string().max(MAX_LENGTH.id)),
        /** Only this paused reply, when the caller means one reply's own wait (a manual Resume); absent: every paused reply of the thread. */
        streamId: v.optional(v.string().max(MAX_LENGTH.id)),
        threadId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => await resumePausedRuns(ctx, args));
