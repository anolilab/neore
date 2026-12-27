/**
 * "Continue when the limit resets": the owner of a chat whose coding agent stopped on its usage limit may ask for the stopped prompt
 * to be sent again, to the same session, a little after the reset time the agent gave. Off unless asked for, for that one reply.
 *
 * The job sends what "Run it again" sends, through the same function (`send.ts#sendToHostFor`), and only while nothing has moved on:
 * the reply is still the newest, its session is the chat's and open, no turn runs, and the account is not closed. It runs once;
 * what keeps it from sending is kept on the session and shown, never retried. A newer turn and a switch take the wish back
 * (`lib/limit-continue.ts`).
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { callerPlace } from "../auth/session-organization";
import { authMutation, rateLimit } from "../lib/crpc";
import { notTypedMarksOfDraftFrom } from "../lib/not-typed-text";
import { patchById, patchRow } from "../lib/patch";
import { getUserTier } from "../lib/rate-limiter";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { isAccountClosed } from "../organization-security/access-rows";
import { isWorkerThread } from "../sub-agents/worker-thread";
import { isHostRunThread, ownHostThread } from "./lib/host-thread";
import { cancelLimitContinue } from "./lib/limit-continue";
import { sessionOfThread } from "./lib/sessions";
import { continuableResetAt, newestTurnRow, promptOfTurn, rerunIdOf } from "./lib/stopped-turn";
import { sendToHostFor } from "./send";
import type { vLimitContinueReason } from "./validators";

/** How long after the reset the agent gave the prompt is sent, so a clock a little ahead of the provider's does not send it too early. */
export const LIMIT_CONTINUE_MARGIN_MS = 60_000;

type Marker = NonNullable<Doc<"acpSessions">["limitContinue"]>;
type Reason = Infer<typeof vLimitContinueReason>;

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

        const at = resetAt + LIMIT_CONTINUE_MARGIN_MS;
        const token = crypto.randomUUID();
        const jobId = await runAfterOnShard(
            ctx.scheduler,
            at - now,
            internal.acp.usage_limit_continue.continueAfterReset,
            { sessionId: session._id, token },
            userId,
        );

        await ctx.db.patch("acpSessions", session._id, {
            limitContinue: {
                at,
                jobId,
                ...(place.kind === "organization" && { organizationId: place.organizationId }),
                plan: getUserTier({ plan: ctx.user.plan ?? null }) === "premium" ? "premium" : "free",
                replyId: reply._id as string,
                token,
            },
        });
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

/** Judges what the send does not, then sends. The reason nothing was sent, or `undefined` once the prompt is on its way. */
const sendStoppedPrompt = async (ctx: MutationCtx, session: Doc<"acpSessions">, marker: Marker): Promise<Reason | undefined> => {
    // Nobody signs in for this send: an account suspended or closed by a directory since gets none.
    if (await isAccountClosed(ctx, session.userId)) {
        return "not_allowed";
    }

    const thread = await ctx.db.threads.findFirst({ where: { _id: session.threadId, userId: session.userId } });

    if (!thread || thread.deleted === true || !isHostRunThread(thread)) {
        return "unavailable";
    }

    // A send would bring an archived chat back.
    if (thread.status === "archived") {
        return "archived";
    }

    // The send opens a new session for some ended ones; a wish made of the old one does not.
    const current = await sessionOfThread(ctx, thread._id);

    if (current?._id !== session._id || current.status === "ended") {
        return "session_ended";
    }

    const reply = await newestTurnRow(ctx, thread);

    if (!reply || (reply._id as string) !== marker.replyId) {
        return "newer_message";
    }

    const prompt = await promptOfTurn(ctx, reply);

    if (!prompt) {
        return "unavailable";
    }

    const { outcome } = await sendToHostFor(ctx, {
        hostContext: true,
        notTyped: notTypedMarksOfDraftFrom(prompt.draftFrom),
        ...(marker.organizationId !== undefined && { organizationId: marker.organizationId }),
        plan: marker.plan,
        requestId: rerunIdOf(prompt.id, reply._id),
        text: prompt.text,
        threadId: thread._id,
        userId: session.userId,
    });

    switch (outcome) {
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
        default: {
            return "unavailable";
        }
    }
};

/** The job of one opt-in. A second run, and the run of one that was taken back, find no marker with its token. */
export const continueAfterReset = internalMutation
    .input({ sessionId: v.id("acpSessions"), token: v.string().max(128) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const session = await ctx.db.get("acpSessions", args.sessionId);
        const marker = session?.limitContinue;

        if (!session || marker?.token !== args.token || marker.reason !== undefined) {
            return null;
        }

        // Taken off first: the turn the send starts takes back whatever wish it finds.
        await patchRow(ctx.db, "acpSessions", session, { limitContinue: undefined });

        const reason = await sendStoppedPrompt(ctx, session, marker);

        if (reason !== undefined) {
            // By id: the send may have written the row.
            await patchById(ctx.db, "acpSessions", session._id, { limitContinue: { ...marker, reason } });
        }

        ctx.log.event("acp.continue_after_reset", { sent: reason === undefined, ...(reason !== undefined && { reason }) });

        return null;
    });
