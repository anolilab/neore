/**
 * Steering a running reply: a message the user sends while the reply streams,
 * delivered INTO that reply at its next step boundary instead of after it.
 *
 * - `steerRun` queues the text on the run's `persistentStreams` row.
 * - At each step boundary the run calls `deliverSteers` (`lib/agent-run.ts`
 *   `createRunSteering`, via the agent's `prepareStep`). It takes every queued
 *   text as one user message, writes it into the thread
 *   (`agent/steer-rows.ts`), and the model sees it from that step on.
 * - When the stream ends, the client calls `withdrawSteer` for each steer it is
 *   still showing. `withdrawn` means it was never delivered and the client sends
 *   it as an ordinary message. `delivered` means the reply already has it.
 *
 * A text-only reply has no step boundary, so a steer sent during one is always
 * withdrawn and sent after it, as the queue would have done.
 *
 * Only the run's own user may steer it with `steerRun`, and only an interactive
 * run: the delivery hook exists in the non-group paths of `chat/execute.ts`
 * alone, and a group thread is refused here so its composer falls back to the
 * queue. A teammate's message goes through `teammate-steering.ts`, is held for
 * the owner, and is taken here once due (`lib/take-teammate-steer.ts`).
 *
 * A steer is not charged to the daily message quota: it is delivered only at a
 * step boundary of a run already under way, and whatever it makes the run do
 * stays bounded by that run's `maxSteps`, charged when the run started. A
 * withdrawn steer is charged when the client sends it through `/chat/start`.
 * The model's content-safety check covers it there too: the gateway checks
 * every model call's user text (`/internal/model/proxy`), steered text included.
 */
import { markLeadChain } from "../agent/others-words";
import { carriesQuotedLines } from "./lib/attached-text";
import { stripHiddenText } from "@neore/ai/utils";
import { LunoraError, v } from "lunorash/server";

import { internalMutation } from "../_generated/server";
import { callerSessionMarks } from "../auth/lib/caller-session";
import { insertSteerRow } from "../agent/steer-rows";
import { authMutation, rateLimit } from "../lib/crpc";
import { hasNotTypedMarks, mergeNotTypedMarks, notTypedMarksOfDraftFrom } from "../lib/not-typed-text";
import { vDraftFrom, vNotTypedMarks } from "../lib/not-typed-text-validator";
import { patchRow } from "../lib/patch";
import { MAX_LENGTH } from "../lib/validators";
import { queueSteer, type SteerEntry, takeQueuedSteers, withdrawQueuedSteer } from "./lib/steer-queue";
import { takeTeammateSteer } from "./lib/take-teammate-steer";
import { lockedAfterCreation, threadGateOutcome, throwUnlessGranted } from "./lib/thread-gate";

const isLive = (status: string): boolean => status === "pending" || status === "streaming";

export const steerRun = authMutation
    .use(rateLimit("chat/steer"))
    .input({
        /** The steer holds a composer draft the owner did not type (`lib/not-typed-text.ts`): it is delivered marked. */
        draftFrom: v.optional(vDraftFrom),
        /**
         * The client's id for this steer. Sending the same id again queues nothing
         * more, so a call whose answer was lost can be reconciled instead of repeated.
         */
        steerId: v.optional(v.string().max(MAX_LENGTH.id)),
        streamId: v.id("persistentStreams"),
        text: v.string().max(MAX_LENGTH.text),
        threadId: v.id("threads"),
        /** A locked chat's passcode proof; the client adds it to every call that names the thread. */
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ steerId: v.string() }))
    .mutation(async ({ args: { draftFrom, steerId: requestedId, streamId, text: rawText, threadId, unlockProof }, ctx }) => {
        const { userId } = ctx.user;
        // The composer strips these too; a client that skips it still sends text straight into a running reply.
        const text = stripHiddenText(rawText).text.trim();

        if (!text) {
            throw new LunoraError("BAD_REQUEST", "There is nothing to send");
        }

        // The same gate as every other write to the chat: a locked chat needs its proof.
        throwUnlessGranted(await threadGateOutcome(ctx, { level: "write", threadId, unlockProof, userId }), "Write access denied to this thread");

        // Admitted by the gate above, so readable through row-level security.
        const thread = await ctx.db.threads.findFirst({ where: { _id: threadId } });

        if (thread?.groupChat && thread.groupChat.participants.length > 0) {
            throw new LunoraError("CONFLICT", "A group chat reply cannot be steered");
        }

        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: streamId } });

        // The run's own user only: in a shared thread, a collaborator does not
        // steer the reply someone else asked for.
        if (!stream || stream.threadId !== threadId || stream.userId !== userId) {
            throw new LunoraError("NOT_FOUND", "Reply not found");
        }

        if (!isLive(stream.status) || stream.streamingConfig.contentType !== "text") {
            throw new LunoraError("CONFLICT", "This reply is no longer running");
        }

        // A reply waiting for the person has no resume queued: nothing would take a steer until they resume, and Stop or a new
        // message would drop it. Refused, so the composer keeps the text as a queued message instead.
        if (stream.pauseAwaitsPerson === true) {
            throw new LunoraError("CONFLICT", "This reply is waiting for you to resume it");
        }

        // Nor does one about to pause: a delivered steer could not be resumed from.
        if (stream.pauseRequestedAt !== undefined) {
            throw new LunoraError("CONFLICT", "This reply is pausing");
        }

        // A coding agent on a paired device takes no steer into a running turn: nothing reads the queue.
        if (stream.producer === "host") {
            throw new LunoraError("CONFLICT", "A coding agent's turn cannot be steered");
        }

        // A repeat of a steer the run already holds (queued or taken) is answered, not queued again.
        if (requestedId && stream.steers?.some((entry) => entry.id === requestedId && entry.authorId === undefined)) {
            return { steerId: requestedId };
        }

        const steerId = requestedId ?? ctx.newId();
        // An admin acting as the owner, a sign-in not readable as theirs, or a browser extension's grant steers marked, as
        // `/chat/start` saves their prompt (`callerSessionMarks`).
        const notTyped = mergeNotTypedMarks(await callerSessionMarks(ctx), notTypedMarksOfDraftFrom(draftFrom));
        const steers = queueSteer(stream.steers ?? [], { id: steerId, sentAt: ctx.now, text });

        if (!steers) {
            throw new LunoraError("TOO_MANY_REQUESTS", "Wait for the reply to take the messages already sent");
        }

        await patchRow(ctx.db, "persistentStreams", stream, {
            steers,
            ...(hasNotTypedMarks(notTyped) && { notTypedSteers: [...(stream.notTypedSteers ?? []), { id: steerId, notTyped }] }),
        });

        // The delivered row marks this chat (`agent/others-words.ts`); a sub-agent's or worker's report carries the words further up, to every chat
        // above it, which no row there records.
        if (hasNotTypedMarks(notTyped) || carriesQuotedLines(text)) {
            await markLeadChain(ctx, threadId, ctx.now);
        }

        ctx.log.event("chat.steer_run", { queued: steers.filter((entry) => entry.status === "queued").length });

        return { steerId };
    });

export const withdrawSteer = authMutation
    .use(rateLimit("chat/steer"))
    .input({
        steerId: v.string().max(MAX_LENGTH.id),
        streamId: v.id("persistentStreams"),
        threadId: v.id("threads"),
        /** A locked chat's passcode proof, as `steerRun` takes it. */
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ outcome: v.union(v.literal("withdrawn"), v.literal("delivered"), v.literal("unknown")) }))
    .mutation(async ({ args: { steerId, streamId, threadId, unlockProof }, ctx }) => {
        const gate = await threadGateOutcome(ctx, { level: "write", threadId, unlockProof, userId: ctx.user.userId });

        // A locked chat's queue is its content: no proof, no change. Anything else the
        // gate refuses reads like a missing stream, as it does for someone else's.
        if (gate === "locked") {
            throwUnlessGranted(gate);
        }

        const stream = gate === "ok" ? await ctx.db.persistentStreams.findFirst({ where: { _id: streamId } }) : undefined;

        // Someone else's stream reads exactly like a missing one.
        if (!stream || stream.threadId !== threadId || stream.userId !== ctx.user.userId) {
            return { outcome: "unknown" as const };
        }

        const { changed, entries, outcome } = withdrawQueuedSteer(stream.steers ?? [], steerId, { live: isLive(stream.status) });

        if (changed) {
            await patchRow(ctx.db, "persistentStreams", stream, { steers: entries });
        }

        ctx.log.event("chat.withdraw_steer", { outcome });

        return { outcome };
    });

/**
 * The run's step-boundary hook: every queued steer, written as one user message
 * under the reply so far, with the run's pending row moved after it. `null`
 * when nothing is queued, when the stream is not the run's, when the chat was
 * locked after the run started, or when the rows refuse the move (`insertSteerRow`); the steers then stay queued.
 */
export const deliverSteers = internalMutation
    .input({
        /** The run already holds a teammate's text (`lib/run-latch.ts`). */
        latched: v.optional(v.boolean()),
        pendingMessageId: v.string().max(MAX_LENGTH.id),
        streamId: v.id("persistentStreams"),
        /** Passed only by a run that latches on a teammate's message (`lib/run-latch.ts`), with the epoch it holds the stream under. */
        teammate: v.optional(v.object({ runEpoch: v.number() })),
        threadId: v.id("threads"),
        userId: v.string().max(MAX_LENGTH.id),
    })
    // `parts`: each steer taken, with when it was sent (now, for one queued before that was kept) and whether the owner did not type it.
    .output(
        v.union(
            v.null(),
            v.object({
                messageId: v.string(),
                notTyped: v.optional(vNotTypedMarks),
                parts: v.array(v.object({ notTyped: v.optional(v.boolean()), sentAt: v.number(), text: v.string() })),
                /** A teammate's message, or one steered in after one: the run latches (`lib/run-latch.ts`). */
                teammate: v.optional(v.boolean()),
                text: v.string(),
            }),
        ),
    )
    .mutation(async ({ args: { latched: runLatched, pendingMessageId, streamId, teammate, threadId, userId }, ctx }) => {
        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: streamId } });

        // A reply asked to pause takes no steer at this step: it stays queued, and the run can still stop here.
        if (!stream?.steers || stream.threadId !== threadId || stream.userId !== userId || !isLive(stream.status) || stream.pauseRequestedAt !== undefined) {
            return null;
        }

        // A chat locked after this run started has no proof behind the run any more: the
        // steer stays queued, for the client to withdraw with a proof.
        const thread = await ctx.db.threads.findFirst({ where: { _id: threadId } });

        if (!thread || lockedAfterCreation(thread, stream._creationTime)) {
            return null;
        }

        // The run user's own queued steers go first; a teammate's waits for a later boundary.
        const taken = takeQueuedSteers(stream.steers as SteerEntry[]);

        if (!taken) {
            return teammate ? await takeTeammateSteer(ctx, { pendingMessageId, runEpoch: teammate.runEpoch, stream, threadId }) : null;
        }

        // One marked steer marks the one row they are all delivered as.
        const notTypedIds = new Set((stream.notTypedSteers ?? []).filter((entry) => hasNotTypedMarks(entry.notTyped)).map((entry) => entry.id));
        const notTyped = mergeNotTypedMarks(...(stream.notTypedSteers ?? []).filter((entry) => taken.ids.includes(entry.id)).map((entry) => entry.notTyped));
        // Steered in after a teammate's message: a run that later answers this row starts latched too.
        const latched = runLatched === true || stream.teammateLatched === true;
        const row = await insertSteerRow(ctx, { latched, notTyped, pendingMessageId, text: taken.text, threadId, userId });

        if (!row) {
            return null;
        }

        await patchRow(ctx.db, "persistentStreams", stream, {
            steers: taken.deliver(row.messageId, pendingMessageId),
            ...(latched && { teammateLatched: true as const }),
        });

        return {
            messageId: row.messageId,
            ...(hasNotTypedMarks(notTyped) && { notTyped }),
            ...(latched && { teammate: true }),
            // Flagged one by one: the row above is marked whole, but memory must still quote a typed steer delivered beside a marked one.
            parts: taken.parts.map((part, index) => {
                return { ...(notTypedIds.has(taken.ids[index] ?? "") && { notTyped: true }), sentAt: part.sentAt ?? ctx.now, text: part.text };
            }),
            text: taken.text,
        };
    });
