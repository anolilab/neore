/**
 * A teammate with write access to a shared chat proposes a message for the reply the chat's OWNER is running. It is
 * held on the run's stream row, where the owner sees it, vetoes it or accepts it (`lib/held-steer.ts`); the run takes a
 * due one at a step boundary (`lib/take-teammate-steer.ts`).
 *
 * Trust: the owner's run holds the owner's tools, keys and answers, so a teammate's text is untrusted input. It is held
 * only for a run that declares itself open (`persistentStreams.openToTeammates`): the owner's own turn, which from the
 * take on does nothing without the owner (`lib/run-latch.ts`). Off unless `TEAMMATE_STEERING` is set.
 *
 * `proposeSteer` is an action because the sender's sensitive terms are read on the sender's own shard and the text is
 * content-checked before it is stored. It does neither before `preflightTeammateSteer` has authorized the call, and
 * `holdTeammateSteer` checks everything again in the transaction that writes. Only the masked text is stored: the raw
 * terms never reach the owner's shard.
 *
 * The check is on the text itself because the gateway filters every user message of every model call: a flagged one
 * saved into the chat would fail the owner's later replies too.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type QueryCtx } from "../_generated/server";
import { requestSignIn, requestSignInIsGrant } from "../auth/lib/request-sign-in";
import { signInStanding } from "../auth/lib/sign-in-standing";
import { TEAMMATE_STEERING } from "../env";
import { authAction, authMutation, type AuthMutationCtx, authQuery, rateLimit } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import { gatewayFetch } from "../lib/services";
import { MAX_LENGTH } from "../lib/validators";
import { notifyQuietly } from "../notifications/notify";
import { activeGoalsOf } from "./goals/rows";
import {
    ackHeldSteers,
    heldSteerId,
    holdSteer,
    lapseHeldSteers,
    markSteerWithdrawn,
    MAX_HELD_PER_RUN,
    MAX_TEAMMATE_STEER_CHARS,
    MAX_TEAMMATE_STEER_LINES,
    normalizeTeammateSteer,
    resolveHeldSteer,
    steerWindowMs,
    tidyTeammateText,
} from "./lib/held-steer";
import { askGatewayAboutPrompt, BANNED_CONTENT_MESSAGE, PROMPT_CHECK_UNAVAILABLE_MESSAGE } from "./lib/media-prompt-safety";
import { ownerRequestOpen } from "./lib/owner-run-guard";
import { epochOf } from "./lib/run-epoch";
import { readSensitiveTermMask } from "./lib/sensitive-terms-read";
import type { SteerEntry } from "./lib/steer-queue";
import { ensureStartClaimRoute } from "./start-claim";
import { threadGateOutcome, throwUnlessGranted } from "./lib/thread-gate";

const vTarget = {
    /** The request's own sign-in (`requestSignIn`), which only the action can read. */
    signInId: v.optional(v.string().max(MAX_LENGTH.id)),
    steerId: v.string().max(MAX_LENGTH.id),
    streamId: v.id("persistentStreams"),
    threadId: v.id("threads"),
    unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    userId: v.string().max(MAX_LENGTH.id),
    viaGrant: v.boolean(),
};

interface Target {
    signInId?: string;
    steerId: string;
    streamId: Id<"persistentStreams">;
    threadId: Id<"threads">;
    unlockProof?: string;
    userId: string;
    viaGrant: boolean;
}

const isLive = (status: string): boolean => status === "pending" || status === "streaming";

const unavailable = (): LunoraError => new LunoraError("CONFLICT", "This reply cannot take your message");

const tooMany = (): LunoraError => new LunoraError("TOO_MANY_REQUESTS", "Wait for the owner to answer the messages already waiting");

type Proposal = { repeat: true } | { entries: SteerEntry[]; ownerId: string; repeat: false; stream: Doc<"persistentStreams"> };

/**
 * Every condition of holding a teammate's message, read where it is asked. A repeat of a proposal the reply already
 * keeps is answered before the run's state is judged, so a sender whose answer was lost does not send it a second time.
 */
const checkProposal = async (ctx: QueryCtx, { signInId, steerId, streamId, threadId, unlockProof, userId, viaGrant }: Target): Promise<Proposal> => {
    if (!TEAMMATE_STEERING) {
        throw unavailable();
    }

    // Write access by a grant of the sender's own: the gate refuses an organization share, which is read only.
    throwUnlessGranted(await threadGateOutcome(ctx, { level: "write", primary: true, threadId, unlockProof, userId }), "Write access denied to this thread");

    const thread = await ctx.db.threads.findFirst({ where: { _id: threadId } });
    const ownerId = thread?.userId;

    if (!thread || ownerId === undefined || ownerId === userId) {
        throw unavailable();
    }

    // The sender's own live web or first-party app sign-in: not an admin acting as them, not a browser extension's grant.
    const session = signInId === undefined ? null : await ctx.db.session.findFirst({ consistency: "primary", where: { _id: signInId as Id<"session"> } });

    if (signInStanding(session, { now: ctx.now, userId, viaGrant }) !== "own") {
        throw new LunoraError("FORBIDDEN", "You cannot add to another person's reply from this sign-in");
    }

    const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: streamId } });

    if (!stream || stream.threadId !== threadId) {
        throw new LunoraError("NOT_FOUND", "Reply not found");
    }

    const entries = (stream.steers ?? []) as SteerEntry[];
    const id = heldSteerId(userId, steerId);

    if (entries.some((entry) => entry.id === id && entry.authorId === userId)) {
        return { repeat: true };
    }

    // A goal's next round is a new run with the owner's full standing, right after this text.
    const goals = await activeGoalsOf(ctx, threadId);

    if (
        stream.openToTeammates !== true ||
        stream.userId !== ownerId ||
        !isLive(stream.status) ||
        stream.streamingConfig.contentType !== "text" ||
        stream.producer === "host" ||
        stream.pause !== undefined ||
        stream.pauseRequestedAt !== undefined ||
        (thread.groupChat?.participants.length ?? 0) > 0 ||
        goals.length > 0 ||
        (await ownerRequestOpen(ctx, thread, ctx.now))
    ) {
        throw unavailable();
    }

    return { entries, ownerId, repeat: false, stream };
};

export const preflightTeammateSteer = internalQuery
    .input({ ...vTarget })
    .output(v.object({ repeat: v.boolean() }))
    .query(async ({ args, ctx }) => {
        const proposal = await checkProposal(ctx, args);

        if (proposal.repeat) {
            return { repeat: true };
        }

        const probe = { authorId: args.userId, id: heldSteerId(args.userId, args.steerId), sentAt: ctx.now, text: "", windowMs: 0 };

        if (!holdSteer(proposal.entries, probe)) {
            throw tooMany();
        }

        return { repeat: false };
    });

export const holdTeammateSteer = internalMutation
    .input({
        ...vTarget,
        /** Normalized, masked with the sender's terms and content-checked by `proposeSteer`. */
        text: v.sensitive(v.string().max(MAX_LENGTH.text)),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const proposal = await checkProposal(ctx, args);

        if (proposal.repeat) {
            return null;
        }

        // The owner's own setting, on their shard with the thread. Unreadable asks for an explicit accept.
        const windowMs = await ctx.db.userSettings
            .findFirst({ where: { userId: proposal.ownerId } })
            .then((settings) => steerWindowMs(settings?.teammateSteerWindowSeconds))
            .catch(() => 0);
        const steers = holdSteer(proposal.entries, {
            authorId: args.userId,
            id: heldSteerId(args.userId, args.steerId),
            sentAt: ctx.now,
            text: args.text,
            windowMs,
        });

        if (!steers) {
            throw tooMany();
        }

        await patchRow(ctx.db, "persistentStreams", proposal.stream, { steers });
        // The held text and the sender's id sit on the owner's shard: the sender's erasure and data export find them by this route.
        await ensureStartClaimRoute(ctx, proposal.ownerId, args.userId);
        // The owner may be elsewhere, and nothing is delivered while they are: one inbox row per reply tells them. No text of the
        // message, and a locked chat is named without its title (`notify`).
        const chat = await ctx.db.get("threads", args.threadId);

        await notifyQuietly(ctx, {
            dedupeKey: `teammate-steer:${args.streamId}`,
            link: `/chat/${args.threadId}`,
            title: chat?.title ?? "Chat",
            type: "teammate_message",
            userId: proposal.ownerId,
        });
        ctx.log.event("chat.teammate_steer", { outcome: "held" });

        return null;
    });

/** Whether this deployment takes teammates' messages at all, for the settings page to offer the veto window. */
export const getTeammateSteeringEnabled = authQuery
    .input({})
    .output(v.boolean())
    .query(async () => TEAMMATE_STEERING);

/** A run says what it is on its own stream row (`lib/agent-run.ts#declareRunTeammateState`). */
export const declareTeammateState = internalMutation
    .input({ latched: v.boolean(), open: v.boolean(), runEpoch: v.number(), streamId: v.id("persistentStreams") })
    .output(v.null())
    .mutation(async ({ args: { latched, open, runEpoch, streamId }, ctx }) => {
        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: streamId } });

        if (!stream || !isLive(stream.status) || epochOf(stream) !== runEpoch) {
            return null;
        }

        const thread = await ctx.db.get("threads", stream.threadId as Id<"threads">);
        const opens = open && TEAMMATE_STEERING && stream.producer !== "host" && thread?.userId === stream.userId;

        if (latched || opens) {
            await patchRow(ctx.db, "persistentStreams", stream, {
                ...(latched && { teammateLatched: true as const }),
                ...(opens && { openToTeammates: true as const }),
            });
        }

        return null;
    });

/** Whether the stream took a teammate's message: asked by a run whose take lost its answer. */
export const isStreamLatched = internalQuery
    .input({ streamId: v.id("persistentStreams") })
    .output(v.boolean())
    .query(async ({ args: { streamId }, ctx }) => {
        const stream = await ctx.db.persistentStreams.findFirst({ where: { _id: streamId } });

        return stream?.teammateLatched === true;
    });

export const proposeSteer = authAction
    .use(rateLimit("chat/steer"))
    .input({
        /** The sender's id for this message: the same id again holds nothing more. */
        steerId: v.string().max(MAX_LENGTH.id),
        streamId: v.id("persistentStreams"),
        text: v.sensitive(v.string().max(MAX_LENGTH.text)),
        threadId: v.id("threads"),
        /** A locked chat's passcode proof; the client adds it to every call that names the thread. */
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ steerId: v.string() }))
    .action(async ({ args: { steerId, streamId, text: rawText, threadId, unlockProof }, ctx }) => {
        const { userId } = ctx.user;

        // An admin's words must not reach another person's reply under the sender's name.
        if (ctx.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "You cannot add to another person's reply from this sign-in");
        }

        const identity = await ctx.auth.getIdentity().catch(() => null);
        const signInId = requestSignIn(identity);
        const target = {
            ...(signInId !== undefined && { signInId }),
            steerId,
            streamId,
            threadId,
            ...(unlockProof !== undefined && { unlockProof }),
            userId,
            viaGrant: requestSignInIsGrant(identity),
        };
        const { repeat } = await ctx.runQuery(internal.chat.teammate_steering.preflightTeammateSteer, target);

        if (repeat) {
            return { steerId };
        }

        const { problem, text } = normalizeTeammateSteer(rawText);

        if (text === undefined) {
            throw new LunoraError(
                "BAD_REQUEST",
                problem === "empty"
                    ? "There is nothing to send"
                    : `A message into another person's reply is at most ${String(MAX_TEAMMATE_STEER_CHARS)} characters on ${String(MAX_TEAMMATE_STEER_LINES)} lines`,
            );
        }

        // Read directly, and a failed read refuses: `sharedBatchMaskFor` answers "nothing to mask" for a thread it cannot see.
        const mask = await readSensitiveTermMask(ctx, userId);
        // Masked before it is tidied, or a term holding a double space, a tab or a joiner would no longer match; then once more,
        // for a term that only the tidying put together (a zero-width character inside it).
        const masked = mask ? mask.maskTerms(tidyTeammateText(mask.mask(rawText))) : text;
        const { verdict } = await askGatewayAboutPrompt(gatewayFetch(ctx), [masked]);

        if (verdict === "flagged") {
            throw new LunoraError("BAD_REQUEST", BANNED_CONTENT_MESSAGE, { data: { code: "BANNED_CONTENT" } });
        }

        if (verdict === "unavailable") {
            throw new LunoraError("SERVICE_UNAVAILABLE", PROMPT_CHECK_UNAVAILABLE_MESSAGE);
        }

        await ctx.runMutation(internal.chat.teammate_steering.holdTeammateSteer, { ...target, text: masked });

        return { steerId };
    });

const vOutcome = v.union(v.literal("accepted"), v.literal("delivered"), v.literal("lapsed"), v.literal("unknown"), v.literal("vetoed"), v.literal("withdrawn"));

interface ReplyTarget {
    streamId: Id<"persistentStreams">;
    threadId: Id<"threads">;
    unlockProof?: string;
}

/** The reply, when the caller may write to its chat. A locked chat needs its proof; anything else refused reads like a missing reply. */
const writableReply = async (ctx: AuthMutationCtx, { streamId, threadId, unlockProof }: ReplyTarget): Promise<Doc<"persistentStreams"> | undefined> => {
    const gate = await threadGateOutcome(ctx, { level: "write", threadId, unlockProof, userId: ctx.user.userId });

    if (gate === "locked") {
        throwUnlessGranted(gate);
    }

    const stream = gate === "ok" ? await ctx.db.persistentStreams.findFirst({ where: { _id: streamId } }) : undefined;

    return stream?.threadId === threadId ? stream : undefined;
};

/** The reply, when the caller owns both its chat and the run. */
const ownersReply = async (ctx: AuthMutationCtx, target: ReplyTarget): Promise<Doc<"persistentStreams"> | undefined> => {
    const stream = await writableReply(ctx, target);

    if (stream?.userId !== ctx.user.userId) {
        return undefined;
    }

    const thread = await ctx.db.threads.findFirst({ where: { _id: target.threadId } });

    return thread?.userId === ctx.user.userId ? stream : undefined;
};

/** The reply's entries as the owner's calls judge them: with the feature off, whatever was held has lapsed. */
const entriesNow = (stream: Doc<"persistentStreams">): { entries: SteerEntry[]; lapsed: boolean } => {
    const stored = (stream.steers ?? []) as SteerEntry[];
    const lapsed = TEAMMATE_STEERING ? undefined : lapseHeldSteers(stored);

    return { entries: lapsed ?? stored, lapsed: lapsed !== undefined };
};

/** Saying a held message is on screen is the owner's own act: an admin acting as them sees it without having the owner see it. */
const refuseImpersonation = (ctx: AuthMutationCtx): void => {
    if (ctx.user.impersonatedBy) {
        throw new LunoraError("FORBIDDEN", "Only the owner can let a teammate's message into their reply");
    }
};

export const ackHeldSteer = authMutation
    .use(rateLimit("chat/steerAck"))
    .input({
        /** The held entries the owner's client is showing in full, in a visible tab. */
        ids: v.array(v.string().max(MAX_LENGTH.short)).max(MAX_HELD_PER_RUN),
        streamId: v.id("persistentStreams"),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    // `now` is the server's clock, for the client to count the window down from `seenAt`.
    .output(v.object({ now: v.number(), open: v.array(v.object({ id: v.string(), seenAt: v.number(), windowMs: v.number() })) }))
    .mutation(async ({ args: { ids, streamId, threadId, unlockProof }, ctx }) => {
        refuseImpersonation(ctx);

        const stream = await ownersReply(ctx, { streamId, threadId, unlockProof });

        if (!stream) {
            return { now: ctx.now, open: [] };
        }

        const { entries, lapsed } = entriesNow(stream);
        const acked = ackHeldSteers(entries, ids, ctx.now);

        if (acked.changed || lapsed) {
            await patchRow(ctx.db, "persistentStreams", stream, { steers: acked.entries });
        }

        return { now: ctx.now, open: acked.open };
    });

const answerHeld = async (
    ctx: AuthMutationCtx,
    action: "accept" | "veto",
    { id, ...target }: ReplyTarget & { id: string },
): Promise<ReturnType<typeof resolveHeldSteer>["outcome"]> => {
    const stream = await ownersReply(ctx, target);

    if (!stream) {
        return "unknown";
    }

    const { entries, lapsed } = entriesNow(stream);
    const resolved = resolveHeldSteer(entries, id, action, ctx.now);

    if (resolved.changed || lapsed) {
        await patchRow(ctx.db, "persistentStreams", stream, { steers: resolved.entries });
    }

    ctx.log.event("chat.teammate_steer", { action, outcome: resolved.outcome });

    return resolved.outcome;
};

export const acceptHeldSteer = authMutation
    .use(rateLimit("chat/steer"))
    .input({
        id: v.string().max(MAX_LENGTH.short),
        streamId: v.id("persistentStreams"),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ outcome: vOutcome }))
    .mutation(async ({ args, ctx }) => {
        refuseImpersonation(ctx);

        return { outcome: await answerHeld(ctx, "accept", args) };
    });

/** Open to an admin acting as the owner too: keeping a teammate's text out is the safe direction. */
export const vetoHeldSteer = authMutation
    .use(rateLimit("chat/steer"))
    .input({
        id: v.string().max(MAX_LENGTH.short),
        streamId: v.id("persistentStreams"),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ outcome: vOutcome }))
    .mutation(async ({ args, ctx }) => {
        return { outcome: await answerHeld(ctx, "veto", args) };
    });

/** The sender takes their proposed message back. Their own entries only: the id is namespaced with the caller. */
export const withdrawHeldSteer = authMutation
    .use(rateLimit("chat/steer"))
    .input({
        steerId: v.string().max(MAX_LENGTH.id),
        streamId: v.id("persistentStreams"),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ outcome: vOutcome }))
    .mutation(async ({ args: { steerId, streamId, threadId, unlockProof }, ctx }) => {
        const { userId } = ctx.user;
        const stream = await writableReply(ctx, { streamId, threadId, unlockProof });

        // The caller's own run holds their steers as queued ones (`steering.ts#withdrawSteer`).
        if (!stream || stream.userId === userId) {
            return { outcome: "unknown" as const };
        }

        const id = heldSteerId(userId, steerId);
        const resolved = resolveHeldSteer((stream.steers ?? []) as SteerEntry[], id, "withdraw", ctx.now);
        // A proposal may still be on its way through its checks: close the id, so it cannot be held afterwards.
        const marked =
            resolved.outcome === "unknown" && stream.openToTeammates === true && isLive(stream.status)
                ? markSteerWithdrawn(resolved.entries, { authorId: userId, id })
                : undefined;

        if (resolved.changed || marked) {
            await patchRow(ctx.db, "persistentStreams", stream, { steers: marked ?? resolved.entries });
        }

        ctx.log.event("chat.teammate_steer", { action: "withdraw", outcome: resolved.outcome });

        return { outcome: resolved.outcome };
    });

/** Live replies one export read looks at. */
const EXPORT_STREAMS_PAGE = 100;

/**
 * The teammate messages still waiting on this shard's live replies, for a data export (`gdpr/steps.ts#collectHeldMessages`):
 * all of them for the shard's owner, or one sender's with `authorId`. The text is as stored, masked with the sender's terms.
 */
export const listHeldSteersForExport = internalQuery
    .input({ authorId: v.optional(v.string().max(MAX_LENGTH.id)), cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(v.object({ createdAt: v.number(), text: v.string(), threadId: v.string() })),
        }),
    )
    .query(async ({ args: { authorId, cursor }, ctx }) => {
        const result = await ctx.db.persistentStreams.findMany({
            cursor: cursor ?? undefined,
            limit: EXPORT_STREAMS_PAGE,
            where: { status: { in: ["pending", "streaming"] } },
        });

        return {
            continueCursor: result.continueCursor ?? null,
            isDone: result.isDone,
            page: result.page.flatMap((stream) =>
                ((stream.steers ?? []) as SteerEntry[])
                    .filter((entry) => entry.status === "held" && entry.authorId !== undefined && (authorId === undefined || entry.authorId === authorId))
                    .map((entry) => {
                        return { createdAt: entry.sentAt ?? stream._creationTime, text: entry.text ?? "", threadId: stream.threadId };
                    }),
            ),
        };
    });
