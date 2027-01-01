/**
 * "Continue when the limit resets": the owner of a chat whose coding agent stopped on its usage limit may ask for the stopped prompt
 * to be sent again, to the same session, a little after the reset time the agent gave. Off unless asked for, for that one reply.
 *
 * The job sends what "Run it again" sends, through the same function (`send.ts#sendToHostFor`), and only while nothing has moved on:
 * the reply is still the newest, its session is the chat's and open (or one the app's stop ended, which the send reopens), no turn
 * runs, the account is not closed, and nothing of the chat is paused. It sends once. A refusal that passes by itself is tried again
 * a few times; any other is kept on the session and shown. A newer turn and a switch take the wish back (`lib/limit-continue.ts`).
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { callerPlace } from "../auth/session-organization";
import { pauseScopeOfThread } from "../chat/lib/pause-scope";
import { hasOpenCallRoom } from "../devices/lib/acp-call";
import { isDeviceOnline } from "../devices/lib/state";
import { authMutation, rateLimit } from "../lib/crpc";
import { notTypedMarksOfDraftFrom } from "../lib/not-typed-text";
import { patchById, patchRow } from "../lib/patch";
import { getUserTier } from "../lib/rate-limiter";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { isAccountClosed } from "../organization-security/access-rows";
import { isWorkerThread } from "../sub-agents/worker-thread";
import { isHostRunThread, ownHostThread } from "./lib/host-thread";
import { cancelLimitContinue } from "./lib/limit-continue";
import { isLoadingSaved, reopenDeviceOf, sessionOfThread } from "./lib/sessions";
import { CONTINUE_STALE_MS, continuableResetAt, continueBlockOf, newestTurnRow, promptOfTurn, rerunIdOf } from "./lib/stopped-turn";
import { sendToHostFor } from "./send";
import type { vLimitContinueReason } from "./validators";

/** How long after the reset the agent gave the prompt is sent, so a clock a little ahead of the provider's does not send it too early. */
export const LIMIT_CONTINUE_MARGIN_MS = 60_000;

/** The wait between tries, and how many: an account's chats all reset at once, and a computer holds only a few sends open. */
export const LIMIT_CONTINUE_RETRY_MS = 20_000;
export const LIMIT_CONTINUE_RETRIES = 15;

type Marker = NonNullable<Doc<"acpSessions">["limitContinue"]>;
type Reason = Infer<typeof vLimitContinueReason>;

const scheduleContinue = async (ctx: MutationCtx, session: Doc<"acpSessions">, wish: Omit<Marker, "at" | "jobId">, delayMs: number): Promise<void> => {
    const jobId = await runAfterOnShard(
        ctx.scheduler,
        delayMs,
        internal.acp.usage_limit_continue.continueAfterReset,
        { sessionId: session._id, token: wish.token },
        session.userId,
    );

    await patchById(ctx.db, "acpSessions", session._id, { limitContinue: { ...wish, at: ctx.now + delayMs, jobId } });
};

/** Asks for the chat to continue when the limit its newest reply stopped on resets. A repeated press changes nothing. */
export const continueAtReset = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;
        const { now } = ctx;

        // It sends a prompt to the account holder's computer later, on their plan: theirs to ask for, not support's.
        if (impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "A chat cannot be set to continue while impersonating");
        }

        const thread = await ownHostThread(ctx, args.threadId, userId);

        if (!thread || (await isWorkerThread(ctx, thread._id))) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        const reply = await newestTurnRow(ctx, thread);
        const session = await sessionOfThread(ctx, thread._id);
        const resetAt = reply && session ? await continuableResetAt(ctx, { reply, session, thread }) : undefined;

        if (!reply || !session || resetAt === undefined || resetAt <= now) {
            throw new LunoraError("BAD_REQUEST", "This chat cannot be set to continue at a limit reset");
        }

        const waiting = session.limitContinue;

        if (waiting?.replyId === (reply._id as string) && waiting.reason === undefined) {
            return null;
        }

        // The space the send is capped by, from this request's own sign-in: the job has no caller to ask.
        const place = await callerPlace(ctx, userId);

        if (place.kind === "unknown") {
            throw new LunoraError("FORBIDDEN", "Sign in again to set this chat to continue");
        }

        await cancelLimitContinue(ctx, session);
        await scheduleContinue(
            ctx,
            session,
            {
                ...(place.kind === "organization" && { organizationId: place.organizationId }),
                plan: getUserTier({ plan: ctx.user.plan ?? null }) === "premium" ? "premium" : "free",
                replyId: reply._id as string,
                token: crypto.randomUUID(),
            },
            resetAt + LIMIT_CONTINUE_MARGIN_MS - now,
        );
        ctx.log.event("acp.continue_at_reset", { threadId: thread._id });

        return null;
    });

/** Takes the wish back. Nothing to take back is no error: the job may have run a moment ago. */
export const cancelContinueAtReset = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const thread = await ownHostThread(ctx, args.threadId, ctx.user.userId);

        if (!thread) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        await cancelLimitContinue(ctx, await sessionOfThread(ctx, thread._id));

        return null;
    });

/**
 * Judges what the send does not, then sends. `undefined` once the prompt is on its way, `"opening"` while the chat's session opens, `"later"` for any other refusal
 * that passes, else why nothing was sent.
 */
const sendStoppedPrompt = async (ctx: MutationCtx, session: Doc<"acpSessions">, marker: Marker): Promise<Reason | "later" | "opening" | undefined> => {
    // Nobody signs in for this send: an account suspended or closed by a directory since gets none.
    if (await isAccountClosed(ctx, session.userId)) {
        return "not_allowed";
    }

    // The reply has shown it as failed by now, so it must not send after all.
    if (ctx.now - marker.at > CONTINUE_STALE_MS) {
        return "unavailable";
    }

    const thread = await ctx.db.threads.findFirst({ where: { _id: session.threadId, userId: session.userId } });

    if (!thread || thread.deleted === true || !isHostRunThread(thread)) {
        return "unavailable";
    }

    const current = await sessionOfThread(ctx, thread._id);

    if (current?._id !== session._id) {
        return "session_ended";
    }

    // Judged here too: a send would bring an archived chat back, and would reopen more ended sessions than a wish may.
    const block = await continueBlockOf(ctx, current, thread);

    if (block !== undefined) {
        return block;
    }

    // A pause of the bot or of everything starts nothing new, and nobody is pressing send here.
    if ((await pauseScopeOfThread(ctx, thread._id, session.userId)) !== undefined) {
        return "paused";
    }

    const reply = await newestTurnRow(ctx, thread);

    if (!reply || (reply._id as string) !== marker.replyId) {
        return "newer_message";
    }

    const prompt = await promptOfTurn(ctx, reply);

    // Never what an API key wrote (`continuableResetAt`), whoever asked for it and when.
    if (!prompt || prompt.origin !== undefined) {
        return "unavailable";
    }

    // Asked first: the send spends the person's send limit before the computer can answer `busy`. An ended session takes two calls, the
    // start that reopens it and the send. A computer that is not there is the send's to report, whatever it still holds.
    const device = await reopenDeviceOf(ctx, current);
    const calls = current.status === "ended" ? 2 : 1;

    if (device && isDeviceOnline(device, ctx.now) && !(await hasOpenCallRoom(ctx, device._id, "acp_send", ctx.now, calls))) {
        return "later";
    }

    const { outcome } = await sendToHostFor(ctx, {
        hostContext: true,
        isUnwatched: true,
        notTyped: notTypedMarksOfDraftFrom(prompt.draftFrom),
        // Never a key's prompt (`promptOfTurn`).
        origin: undefined,
        ...(marker.organizationId !== undefined && { organizationId: marker.organizationId }),
        plan: marker.plan,
        requestId: rerunIdOf(prompt.id, reply._id),
        text: prompt.text,
        threadId: thread._id,
        userId: session.userId,
    });

    switch (outcome) {
        case "busy":
        case "fork_pending":
        case "moving":
        case "rate_limited": {
            return "later";
        }
        case "duplicate":
        case "sent": {
            return undefined;
        }
        case "left_organization":
        case "not_allowed": {
            return "not_allowed";
        }
        case "locked":
        case "offline":
        case "session_ended":
        case "turn_running": {
            return outcome;
        }
        case "session_starting": {
            return "opening";
        }
        default: {
            return "unavailable";
        }
    }
};

/** The job of one opt-in. A second run, and the run of one that was taken back, find no marker with its token. */
export const continueAfterReset = internalMutation
    .input({ sessionId: v.id("acpSessions"), token: v.sensitive(v.string().max(128)) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const session = await ctx.db.get("acpSessions", args.sessionId);
        const marker = session?.limitContinue;

        if (!session || marker?.token !== args.token || marker.reason !== undefined) {
            return null;
        }

        // Read before the send, which may open a new session for the chat.
        const before = await sessionOfThread(ctx, session.threadId);
        const wasNewest = before?._id === session._id;

        // Taken off first: the turn the send starts takes back whatever wish it finds.
        await patchRow(ctx.db, "acpSessions", session, { limitContinue: undefined });

        const result = await sendStoppedPrompt(ctx, session, marker);

        ctx.log.event("acp.continue_after_reset", { outcome: result ?? "sent" });

        if (result === undefined) {
            return null;
        }

        // The wish, or why it failed, stays on this job's session, or moves to the one its send just opened: never to one the chat moved to
        // before, which may hold a newer wish.
        const newest = wasNewest ? await sessionOfThread(ctx, session.threadId) : null;
        const holder = newest ?? (await ctx.db.get("acpSessions", session._id));

        if (!holder || (holder.limitContinue !== undefined && holder.limitContinue.token !== marker.token)) {
            return null;
        }

        // A long chat takes minutes to load, which are no tries: the session itself ends when its load takes too long (`SESSION_OPEN_MAX_MS`).
        const isLoading = result === "opening" && isLoadingSaved(holder);
        const tries = (marker.tries ?? 0) + (isLoading ? 0 : 1);
        const passes = result === "later" || result === "opening";

        if (passes && tries <= LIMIT_CONTINUE_RETRIES) {
            await scheduleContinue(ctx, holder, { ...marker, tries }, LIMIT_CONTINUE_RETRY_MS);
        } else {
            await patchById(ctx.db, "acpSessions", holder._id, { limitContinue: { ...marker, reason: passes ? "unavailable" : result } });
        }

        return null;
    });
