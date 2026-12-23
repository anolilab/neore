/**
 * A person pauses one running reply and takes the pause back. The run is never cut: it stops between two steps
 * (`holdRunForPerson`), so a tool call finishes and is not repeated on resume. Resume is `retryRateLimitedRun`.
 * Who may: whoever may stop the reply (write access; a collaborator never pauses the owner's run).
 */
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { authMutation, rateLimit } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import { MAX_LENGTH } from "../lib/validators";
import { HELD_PAUSE_TTL_MS } from "./lib/held-run";
import { protectedOwnerFor } from "./lib/owner-run-guard";
import type { SteerEntry } from "./lib/steer-queue";
import { threadGateOutcome, throwUnlessGranted } from "./lib/thread-gate";

const LIVE_READ = 10;

const vPauseResult = v.union(
    /** Nothing is running. */
    v.literal("idle"),
    /** The running reply stops after its current step. */
    v.literal("requested"),
    /** A reply that was already waiting now waits for the person. */
    v.literal("paused"),
    /** A reply of this kind cannot stop part-way: a group turn, a coding agent's turn, a continuation after an approval, a stateless chat, or one a message was sent into. */
    v.literal("unsupported"),
);

const liveStreams = async (ctx: MutationCtx, threadId: Id<"threads">): Promise<Doc<"persistentStreams">[]> => {
    const { page } = await ctx.db.persistentStreams.findMany({ limit: LIVE_READ, where: { status: { in: ["pending", "streaming"] }, threadId } });

    return page;
};

const canStopPartWay = async (ctx: MutationCtx, thread: Doc<"threads">, stream: Doc<"persistentStreams">): Promise<boolean> => {
    if (
        stream.producer === "host" ||
        stream.streamingConfig.contentType !== "text" ||
        (stream.streamingConfig.statelessMode ?? false) ||
        thread.statelessMode === true ||
        (thread.groupChat?.participants.length ?? 0) > 0 ||
        (stream.steers as SteerEntry[] | undefined)?.some((entry) => entry.status === "delivered")
    ) {
        return false;
    }

    const continuation = await ctx.db
        .query("toolApprovalRuns")
        .withIndex("by_threadId_streamId", (q) => q.eq("threadId", stream.threadId).eq("streamId", stream._id))
        .first();

    return continuation === null;
};

/** Pauses every live reply of the thread the caller may stop. */
export const pauseThreadReplies = async (
    ctx: MutationCtx,
    thread: Doc<"threads">,
    streams: Doc<"persistentStreams">[],
): Promise<"idle" | "paused" | "requested" | "unsupported"> => {
    let result: "idle" | "paused" | "requested" | "unsupported" = "idle";

    for (const stream of streams) {
        if (stream.pauseHeld === true) {
            result = "paused";

            continue;
        }

        if (!(await canStopPartWay(ctx, thread, stream))) {
            result = result === "idle" ? "unsupported" : result;

            continue;
        }

        // Already waiting out a limit: it now waits for the person. The new id makes the queued resume a no-op.
        if (stream.pause !== undefined && stream.pauseCause === undefined) {
            await patchRow(ctx.db, "persistentStreams", stream, {
                expiresAt: Math.max(stream.expiresAt, ctx.now + HELD_PAUSE_TTL_MS),
                pause: { ...stream.pause, id: `${ctx.now}-p`, retryAt: ctx.now },
                pauseAwaitsPerson: true,
                pauseHeld: true,
                pauseResetUnreported: undefined,
            });
            result = "paused";

            continue;
        }

        await patchRow(ctx.db, "persistentStreams", stream, { pauseRequestedAt: ctx.now });
        result = "requested";
    }

    return result;
};

export const pauseRun = authMutation
    .use(rateLimit("chat/stream"))
    .input({ threadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.object({ result: vPauseResult }))
    .mutation(async ({ args: { threadId, unlockProof }, ctx }) => {
        const { userId } = ctx.user;

        throwUnlessGranted(await threadGateOutcome(ctx, { level: "write", threadId, unlockProof, userId }), "Write access denied to this thread");

        const streams = await liveStreams(ctx, threadId);

        await protectedOwnerFor(ctx, { callerId: userId, streams, threadId });

        const thread = await ctx.db.get("threads", threadId);
        const result = thread === null ? ("idle" as const) : await pauseThreadReplies(ctx, thread, streams);

        ctx.log.event("chat.pause_run", { result });

        return { result };
    });

/** Takes back a pause the run has not reached yet. A run already paused is resumed with `retryRateLimitedRun`. */
export const cancelPauseRun = authMutation
    .use(rateLimit("chat/stream"))
    .input({ threadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.null())
    .mutation(async ({ args: { threadId, unlockProof }, ctx }) => {
        const { userId } = ctx.user;

        throwUnlessGranted(await threadGateOutcome(ctx, { level: "write", threadId, unlockProof, userId }), "Write access denied to this thread");

        const streams = await liveStreams(ctx, threadId);

        await protectedOwnerFor(ctx, { callerId: userId, streams, threadId });

        for (const stream of streams) {
            if (stream.pauseRequestedAt !== undefined) {
                await patchRow(ctx.db, "persistentStreams", stream, { pauseRequestedAt: undefined });
            }
        }

        return null;
    });
