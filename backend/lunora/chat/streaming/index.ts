import { LunoraError, v } from "lunorash/server";

import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { internalMutation, internalQuery } from "../../_generated/server";
import { MAX_REPLY_STEER_CHARS } from "../../acp/lib/host-steers";
import { vHostActivityHelpers, vHostState } from "../../acp/validators";
import { patchThread } from "../../agent/table-writes";
import { orgReaderStreamBody } from "../../agent/org-reader-projection";
import { meetsThreadPermission, resolveThreadReadAccess } from "../../agent/thread-read-access";
import { TEAMMATE_STEERING } from "../../env";
import { threadForViewer } from "../../agent/threads";
import { vThreadDoc } from "../../agent/validators";
import { endActiveGoals } from "../goals/rows";
import { optionalAuthQuery } from "../../lib/crpc";
import { MAX_LENGTH } from "../../lib/validators";
import { throwThreadLocked } from "../../lib/thread-lock";
import { mayStopPartWay } from "../lib/pausable";
import { heldForOwner, steersOfSender } from "../lib/held-steer";
import { viewText } from "../lib/sensitive-terms";
import { deliveredSteerIds, type SteerEntry } from "../lib/steer-queue";
import { discardPausedThreadSecrets } from "../lib/secret-requests";
import { liveTextVisibleTo } from "../lib/shared-thread-live";
import { lockedAfterCreation, streamLockedAfterStart, threadGateOutcome, throwUnlessGranted } from "../lib/thread-gate";
import { protectedOwnerOf } from "../lib/owner-run-guard";
import { recordStartStream, vStartClaim } from "../start-claim";
import { insertPersistentStream } from "./persistent/library";

/**
 * Persistent Text Streaming Helper
 *
 * Uses local persistent-text-streaming implementation for instant real-time streaming
 * while maintaining persistence with the agent for message history.
 *
 * This file provides a simplified wrapper around the streaming API.
 * Stream metadata (messageId, userId, threadId, streamingConfig) is now stored
 * directly in the persistentStreams table for optimal query performance.
 */
import type { StreamId } from "./persistent";
import { PersistentTextStreaming, streamStatusValidator } from "./persistent";
import { parentKeyOf } from "../../lib/rls/scope";

// Streaming config validator - matches ./persistent/schema.ts
const vStreamingConfig = v.object({
    contentType: v.string(),
    customSystemPrompt: v.optional(v.string()),
    enabledFeatures: v.optional(v.array(v.string())),
    imageSize: v.optional(v.string()),
    model: v.string(),
    reasoningEffort: v.optional(v.number()),
    searchMode: v.optional(v.string()),
    statelessMode: v.optional(v.boolean()),
});

// Create the PersistentTextStreaming instance with local API
export const persistentTextStreaming = new PersistentTextStreaming({
    lib: internal.chat.streaming.persistent.library,
});

/**
 * Query to get stream body - required by useStream hook on client
 */
const vStreamBody = v.object({
    /** A coding agent's running turn only: its latest plan and its tool calls (`acp/lib/activity.ts`). Never for a public viewer. */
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
                            code: v.optional(v.number()),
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
    /** A coding agent's turn only (`acp/`): "Sending" until `received`, "Working" from `running`. */
    hostState: v.optional(vHostState),
    /** Where in `text` the person added words to a running coding-agent turn (`acp/lib/host-steers.ts`): drawn as dividers. */
    hostSteers: v.optional(v.array(v.object({ at: v.number(), words: v.string().max(MAX_REPLY_STEER_CHARS) }))),
    reasoning: v.string(),
    /** Group chat: the participant speaking; `text`/`reasoning` are theirs only. */
    speaker: v.optional(v.object({ name: v.string(), skillId: v.string() })),
    // The canonical union, not a copy of it — an inline duplicate here could
    // drift from the one the table and the writer use.
    status: streamStatusValidator,
    text: v.string(),
    /** The MCP tool calls running now, each with its latest report: what a viewer without the live stream still shows. */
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
});

// `.output()` is declared, not merely annotated on the handler.
//
// Left to inference this generated `import("./persistent").StreamBody` into
// `_generated/api.ts` — a specifier resolved against THIS file's directory, which
// means nothing from `_generated/`. It resolved to
// an empty type, and `streaming-placeholder.tsx` in the web app had to re-declare
// the shape locally to work around it.
//
// Until now only the RETURN ANNOTATION was here, while the comment claimed the
// output was declared. The annotation alone does fix codegen (a declared
// `.output()` is authoritative for the generated type), but it buys no runtime
// gating. Declaring it is safe here specifically
// because `StreamBody` is exactly these fields — `v.object` STRIPS unknown
// keys, so a validator narrower than the value silently drops data.
//
// Access is the THREAD's (`resolveThreadReadAccess`): owner or live grantee get
// everything; a viewer of a live public thread gets the text but not the
// reasoning, which the public share projection never shows; anyone else gets
// NOT_FOUND, the same answer as a missing stream. It used to be a bare
// `publicQuery` keyed by the stream id alone.
export const getStreamBody = optionalAuthQuery
    .input({
        streamId: v.id("persistentStreams"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(vStreamBody)
    .query(async ({ args: input, ctx }) => {
        // Decided on the stream's THREAD (which admits it), so the stream row is
        // found by its thread id first — row-level security hides it until then.
        const threadId = await parentKeyOf(ctx, "persistentStreams", input.streamId, "threadId");
        const access = threadId ? await resolveThreadReadAccess(ctx, threadId as Id<"threads">, ctx.user?.userId, input.unlockProof) : null;

        if (!access) {
            throw new LunoraError("NOT_FOUND", "Stream not found");
        }

        if (access.kind === "locked") {
            return throwThreadLocked();
        }

        const { userId: authorId, ...streamBody } = await persistentTextStreaming.getStreamBody(ctx, input.streamId as StreamId);
        // A reply being written is its author's until it is saved masked: another viewer of a shared thread sees it running, with no words.
        const viewer = ctx.user && !ctx.user.impersonatedBy ? ctx.user.userId : null;
        const isTextVisible = await liveTextVisibleTo(ctx, access.thread, authorId, viewer, ctx.now);
        const body = isTextVisible ? streamBody : { ...streamBody, reasoning: "", text: "" };

        // Words added to a coding agent's turn stand at places in its text: they are shown whenever the text is, also for a turn that only used tools and wrote none.
        if (!isTextVisible) {
            delete body.hostSteers;
        }

        // What a coding agent runs and prints is its owner's: a viewer the thread is shared with sees the reply, not the activity.
        if (access.kind === "full") {
            if (access.thread.userId === ctx.user?.userId) {
                return body;
            }

            const shared = { ...body };

            delete shared.hostActivity;

            // An organization reader is not shown the owner's connector names either.
            return access.via === "organization" ? orgReaderStreamBody(shared) : shared;
        }

        // Like the reasoning, which tool is running (and what it says) is not part of what a public thread shows.
        const visible = { ...body, reasoning: "" };

        delete visible.toolProgress;
        // What a coding agent runs and prints is its owner's: a public viewer sees the reply's text only.
        delete visible.hostActivity;

        return visible;
    });

export const createStreamWithMessage = internalMutation
    .input({
        /** The goal this message started: `startGoal` already ended the thread's others, so nothing ends here. */
        goalId: v.optional(v.id("threadGoals")),
        messageId: v.string(),
        /** A send with a `clientMessageId` (`chat/start-claim.ts`): the stream is recorded on its claim in this transaction. */
        startClaim: v.optional(vStartClaim),
        streamingConfig: vStreamingConfig,
        threadId: v.string(),
        /** The request's passcode proof: a send under a claim re-checks the chat's lock in this transaction, as the claim was taken. */
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        userId: v.string(),
    })
    // `StreamId` is a branded string. Declaring the output keeps codegen from
    // inferring the brand into `api.ts`, where it landed as a bare name with no
    // import.
    .output(v.string())
    .mutation(async ({ args: { goalId, messageId, startClaim, streamingConfig, threadId, unlockProof, userId }, ctx: context }) => {
        // A lock that landed after the send passed its gate must not get a stream the worker would treat as proven: it is
        // refused here, in the transaction that would insert it, and the claim is not recorded either.
        if (startClaim) {
            throwUnlessGranted(await threadGateOutcome(context, { level: "write", primary: true, threadId: threadId as Id<"threads">, unlockProof, userId }));
        }

        const thread = await context.db.get("threads", threadId as Id<"threads">);
        // Set when the sender is someone else than the thread's owner: whose goal and requests this message leaves alone.
        const protectedOwner = protectedOwnerOf(thread, userId);

        // A new message in a thread ends the goal it was working toward (a goal's own rounds never come through here).
        // A goal-starting message skips it: `startGoal` ended the others with its insert, and a late stream must not end a later goal.
        // A goal is the owner's: another person's message does not end it between its rounds, as their Stop does not.
        if (!goalId && protectedOwner === undefined) {
            // A send under a claim may be a resumed one, whose prompt was saved before its sender died: it ends the goals of
            // prompts saved before its own, even one that started later, and never the goal of a later prompt. The claim is
            // checked below, in this transaction.
            const prompt = startClaim ? await context.db.get("messages", messageId as Id<"messages">) : null;

            await endActiveGoals(context, threadId as Id<"threads">, "superseded", prompt ? { before: prompt } : {});
        }

        // A reply paused on a request that this message moves the conversation past is abandoned: drop what it kept through the pause.
        // A collaborator's message leaves the requests of the owner's own turns alone (the gate refuses one while they are open; this
        // keeps a race with it from closing them) and closes only those of turns it started itself.
        await discardPausedThreadSecrets(context, {
            ...(protectedOwner !== undefined && { protectedOwner }),
            threadId: threadId as Id<"threads">,
        });

        // Inserted here, not through `persistentTextStreaming.createStream`: that is a nested mutation, which commits on its
        // own, so a refused claim below would leave its stream behind.
        const streamId = await insertPersistentStream(context, {
            messageId,
            streamingConfig,
            threadId,
            userId,
        });

        if (startClaim) {
            // Throws when another try holds the send, which rolls this stream back.
            await recordStartStream(context, startClaim, streamId);
        }

        // The thread shows as running from the moment its stream exists. This
        // was a scheduled `updateThread` that `/chat/start` awaited after
        // enqueueing the run — one more round trip before the client could
        // start streaming, and, on the one-at-a-time scheduler, able to land
        // AFTER a short run had already set the thread back to `active`.
        if (thread) {
            await patchThread(context.db, thread._id, { status: "running", updatedAt: context.now });
        }

        return streamId;
    });

/** What the chat shows of a paused run: who limited it and when it resumes. The job's own arguments stay on the row. */
const vRunPause = v.object({
    /** The person resumes the run: it does not resume by itself at `retryAt` (`usage-limit-settings.ts`). */
    awaitsPerson: v.optional(v.boolean()),
    /** The person paused the run (`chat/run-pause.ts`); it is no rate limit. */
    byPerson: v.optional(v.boolean()),
    /** The pause is a paused bot's or a pause of everything (`chat/pause-scope.ts`): it is lifted there, not on the reply. */
    byScope: v.optional(v.boolean()),
    /** A person's pause only: which pause this is, for Resume to name. */
    id: v.optional(v.string()),
    /** `false`: this viewer may not resume the person's pause (not their reply, not their chat). */
    mayResume: v.optional(v.boolean()),
    provider: v.optional(v.string()),
    reason: v.literal("rate_limit"),
    /** The provider gave no reset time: `retryAt` is the default wait, so the chat must not describe it as a reset. */
    resetUnreported: v.optional(v.boolean()),
    retryAt: v.number(),
    status: v.number(),
});

/**
 * Query to detect active stream for a thread
 * Returns the streamId if there's an active stream, null otherwise
 * Used by the client to show streaming placeholder reactively.
 *
 * LIVE, so it re-runs whenever `persistentStreams` is written. Its answer
 * changes when a stream starts or ends, and when a steered message is
 * delivered (`deliveredSteerIds`) or a teammate's message is held or answered.
 * Besides those, the row is written only by steering (`chat/steering.ts`:
 * `steerRun`, `withdrawSteer`, `deliverSteers`), a few writes per run, bounded
 * by `MAX_STEERS_PER_RUN` and the withdrawals, and by `chat/teammate-steering.ts`,
 * whose `ackHeldSteer` writes every few seconds while the owner's client shows a
 * held message — each one re-runs this for every viewer. `addChunk` keeps the chunk position
 * on the chunks, not on this row: no per-token write may land here, or every
 * token re-runs this for every viewer.
 */
export const getActiveStreamForThread = optionalAuthQuery
    .input({
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(
        v.union(
            v.object({
                /**
                 * Steering (`chat/steering.ts`): the messages the run has taken, for
                 * the composer to retire their chips. The run's own user only.
                 */
                deliveredSteerIds: v.optional(v.array(v.string())),
                /**
                 * Messages teammates propose for this reply (`chat/teammate-steering.ts`), waiting for the owner's say. The
                 * owner of their own reply only; a sender's sensitive terms read as the label.
                 */
                heldSteers: v.optional(
                    v.array(
                        v.object({
                            acceptedAt: v.optional(v.number()),
                            authorId: v.string(),
                            id: v.string(),
                            seenAt: v.optional(v.number()),
                            text: v.string(),
                            windowMs: v.number(),
                        }),
                    ),
                ),
                /** A coding agent's turn only (`acp/`): where the host is with it. */
                hostState: v.optional(vHostState),
                /** What became of the messages the viewer proposed for someone else's reply. Their own only. */
                ownSteers: v.optional(
                    v.array(
                        v.object({
                            /** The veto window while the owner is looking (`lib/held-steer.ts#vetoTime`); absent while no time runs. */
                            confirmedAt: v.optional(v.number()),
                            freshForMs: v.optional(v.number()),
                            remainingMs: v.optional(v.number()),
                            status: v.union(v.literal("delivered"), v.literal("held"), v.literal("lapsed"), v.literal("vetoed"), v.literal("withdrawn")),
                            steerId: v.string(),
                            windowMs: v.optional(v.number()),
                        }),
                    ),
                ),
                /** `false`: a reply of this kind cannot stop part-way (`chat/run-pause.ts`), so no Pause is offered. */
                pausable: v.optional(v.literal(false)),
                /** The run is waiting out a provider's rate limit and resumes by itself at `retryAt` (`lib/rate-limit-pause.ts`). */
                pause: v.optional(vRunPause),
                /** The person asked the reply to pause and it has not reached a step boundary yet (`chat/run-pause.ts`). */
                pauseRequested: v.optional(v.literal(true)),
                /**
                 * Whose account the run is on, when it is not the viewer's: a collaborator's reply in a shared chat runs as that
                 * collaborator. The web names them beside the stop button through the chat's own people list. Only the owner and
                 * grantees see it, never an organization reader (`getThreadAccess` tells those no one else's identity).
                 */
                startedBy: v.optional(v.string()),
                streamId: v.id("persistentStreams"),
                /** Someone else's reply that takes a message from this viewer (`chat/teammate-steering.ts#proposeSteer`). */
                takesTeammates: v.optional(v.literal(true)),
            }),
            v.null(),
        ),
    )
    .query(async ({ args: input, ctx }) => {
        const { threadId, unlockProof } = input;

        // Same rule as `getStreamBody`, which this hands its stream id to. The bare
        // `isPublic` test it replaces also admitted deleted and temporary threads.
        // A locked chat answers nothing here, rather than an error on a live query.
        const access = await resolveThreadReadAccess(ctx, threadId, ctx.user?.userId, unlockProof);

        if (!access || access.kind === "locked") {
            return null;
        }

        // The ORM facade puts the status test in SQL; the legacy `.filter()`
        // read every stream the thread ever had (one per turn) to find one.
        const stream = await ctx.db.persistentStreams.findFirst({
            orderBy: [{ _creationTime: "asc" }],
            where: { status: { in: ["pending", "streaming"] }, threadId },
        });

        if (!stream) {
            return null;
        }

        const delivered = stream.userId === ctx.user?.userId ? deliveredSteerIds(stream.steers as SteerEntry[] | undefined) : [];
        const viewerId = ctx.user?.userId;
        const member = access.kind === "full" && access.via !== "organization" ? viewerId : undefined;
        const held =
            member !== undefined && stream.userId === member && access.thread.userId === member
                ? heldForOwner(stream.steers as SteerEntry[] | undefined).map((entry) => {
                      return { ...entry, text: viewText(entry.text) };
                  })
                : [];
        const proposed = member !== undefined && stream.userId !== member ? steersOfSender(stream.steers as SteerEntry[] | undefined, member, ctx.now) : [];
        // What the sender's composer goes by; `proposeSteer` decides. A goal, an open request or a lock still refuses there.
        const takesTeammates =
            TEAMMATE_STEERING &&
            stream.openToTeammates === true &&
            member !== undefined &&
            stream.userId !== member &&
            access.kind === "full" &&
            meetsThreadPermission(access.permission, "write") &&
            stream.pause === undefined &&
            stream.pauseRequestedAt === undefined;

        return {
            streamId: stream._id,
            ...(delivered.length > 0 && { deliveredSteerIds: delivered }),
            ...(held.length > 0 && { heldSteers: held }),
            ...(proposed.length > 0 && { ownSteers: proposed }),
            ...(takesTeammates && { takesTeammates: true as const }),
            ...(stream.hostState !== undefined && { hostState: stream.hostState }),
            ...(stream.pauseRequestedAt !== undefined && { pauseRequested: true as const }),
            // Told to those who could pause: it is derived from the owner's run settings, which an organization reader is not sent.
            ...(access.kind === "full" && access.via !== "organization" && !(await mayStopPartWay(ctx, access.thread, stream)) && { pausable: false as const }),
            ...(access.kind === "full" &&
                access.via !== "organization" &&
                stream.userId !== undefined &&
                stream.userId !== ctx.user?.userId && { startedBy: stream.userId }),
            // Only a rate-limit wait or the person's pause is shown: an interrupted run's resume, and a pause taken back after the run
            // stopped (no HTTP status), are queued at once.
            ...(stream.pause &&
                stream.pauseCause === undefined &&
                (stream.pauseHeld === true || stream.pause.status !== 0) && {
                    pause: {
                        ...(stream.pauseAwaitsPerson === true && { awaitsPerson: true }),
                        ...(stream.pauseHeld === true && { byPerson: true, id: stream.pause.id }),
                        ...(stream.pauseHeld === true &&
                            stream.userId !== ctx.user?.userId &&
                            access.thread.userId !== ctx.user?.userId && { mayResume: false }),
                        ...(stream.pauseScoped === true && { byScope: true }),
                        ...(stream.pauseResetUnreported === true && { resetUnreported: true }),
                        ...(stream.pause.provider !== undefined && { provider: stream.pause.provider }),
                        reason: stream.pause.reason,
                        retryAt: stream.pause.retryAt,
                        status: stream.pause.status,
                    },
                }),
        };
    });

/**
 * The thread a background run on this stream may write into, or null. Full
 * access only (owner or live grantee), as before. A locked thread is admitted
 * only when it was not locked after the stream row was created: that row is
 * written only by a request that passed the lock gate, and a background run has
 * no proof of its own.
 */
export const streamRunThreadHandler = async (ctx: QueryCtx, args: { streamId: Id<"persistentStreams">; userId: string }) => {
    const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: args.streamId } });

    if (!stream) {
        return null;
    }

    const access = await resolveThreadReadAccess(ctx, stream.threadId as Id<"threads">, args.userId);

    if (!access || access.thread.deleted) {
        return null;
    }

    // A background run writes into the chat, so it needs WRITE now, not just any full access: a collaborator whose grant was removed (or
    // lowered to read) while the run was queued, paused or waiting for an approval is admitted as a reader, and a reader writes nothing.
    if (access.kind === "full") {
        return meetsThreadPermission(access.permission, "write") ? threadForViewer(access.thread, args.userId) : null;
    }

    if (access.kind === "locked" && !lockedAfterCreation(access.thread, stream._creationTime)) {
        return threadForViewer(access.thread, args.userId);
    }

    return null;
};

export const streamRunThread = internalQuery
    .input({ streamId: v.id("persistentStreams"), userId: v.string() })
    .output(v.from(v.union(vThreadDoc, v.null())))
    .query(async ({ args, ctx }) => await streamRunThreadHandler(ctx, args));

/**
 * True when the stream's thread was locked after the stream was created. The
 * `/chat/chunks` poll carries no proof, so its refusal rests on this alone.
 * A missing stream answers true: nothing is read from it.
 */
export const streamLockedSinceStartHandler = async (ctx: QueryCtx, args: { streamId: Id<"persistentStreams"> }): Promise<boolean> => {
    const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: args.streamId } });

    return await streamLockedAfterStart(ctx, stream);
};
