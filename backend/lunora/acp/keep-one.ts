/**
 * "Keep this one": of the chats one message was sent to (`fan-out.ts`), the person keeps the one they are in. Each of the others is stopped, what its worktree
 * holds is committed to its own branch there, the worktree is removed and the chat archived. Nothing is pushed, no branch is deleted, and the chat that is kept is
 * never written.
 *
 * The backend only asks. The computer decides by its own registry whether the worktree is one it made for a chat of this run (`acp_retire.rs`), commits through the
 * app's own commit, and removes through the app's own removal, which keeps a folder that holds anything else. Where a computer cannot do it (an older app, a
 * run from before it kept the run's id, a folder whose switch is off), the others are stopped and archived and the person finishes in that computer's window.
 *
 * Only the owner of the chats and the computer, signed in themselves in one of their own apps: no admin acting as them, no extension's grant, no key, no agent.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { StandingCtx } from "../auth/lib/caller-session";
import { callerSignInStandingOrThrow, refuseEndedSignIn, refuseUnreadSignIn } from "../auth/lib/caller-session";
import { createAcpCall } from "../devices/lib/acp-call";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import { MAX_LENGTH } from "../lib/validators";
import { endStartingSession } from "./lib/calls";
import { stopHostTurn } from "./lib/finish";
import { cancelLimitContinue } from "./lib/limit-continue";
import { agreedFate, canQueueRetire, type Fate, fateOf, settleRetire } from "./lib/retire";
import { GIVEN_UP_CODE, retireOf } from "./lib/retire-marker";
import { type RunChat, runOf } from "./lib/run";
import { endSessionRow, sessionOfThread } from "./lib/sessions";
import { currentModelOf } from "./lib/start-model";
import { liveHostStream } from "./lib/waiting-requests";
import { vRetireReason } from "./validators";

/** `error.data.code`: another chat of this run is being kept right now, on this device or another. */
const OTHER_KEPT_CODE = "OTHER_KEPT";

/** How long a choice that left nothing to wait for (no chat of the run had a folder to remove) still stands against another one made at the same moment. */
const CHOICE_STANDS_MS = 30_000;

/** At most the chats of a run beside the one that is kept, and room for a client that names more. */
const SHOWN_MAX = 10;

const vFate = v.union(v.literal("archive"), v.literal("leave"), v.literal("nothing"), v.literal("remove"), v.literal("running"));

/** The run of a chat the caller may keep, or a refusal. */
const runToKeep = async (ctx: Pick<QueryCtx, "db" | "now">, userId: string, threadId: string): Promise<{ others: RunChat[]; runId: string }> => {
    const run = await runOf(ctx, userId, threadId);
    const kept = run?.chats.find(({ thread }) => String(thread._id) === threadId);

    if (!run || !kept) {
        throw new LunoraError("NOT_FOUND", "Chat not found");
    }

    // The choice under way stands until it is over, whichever device made it: a chat it keeps is not given up, and one it gives up is not kept. Of two made at
    // the same moment the first stands, also where nothing is under way after it.
    const isOtherKept = run.chats.some(({ session }) => {
        const marker = retireOf(session, ctx.now);

        return (
            marker !== undefined &&
            marker.keptThreadId !== threadId &&
            (marker.state === "running" || (marker.state !== "stayed" && ctx.now - marker.at < CHOICE_STANDS_MS))
        );
    });

    if (isOtherKept) {
        throw new LunoraError("CONFLICT", "Another of these chats is being kept. Wait until that is done.", { data: { code: OTHER_KEPT_CODE } });
    }

    // Kept from an old question or an open chat, one that was given up itself would take away the one the person did keep. Its folder stayed, or it went on with
    // a message since (then its newest session has no marker): it is a chat like the others.
    const own = retireOf(kept.session, ctx.now);

    if (own !== undefined && own.state !== "stayed") {
        throw new LunoraError("CONFLICT", "This chat was ended when another one of its message was kept.", { data: { code: GIVEN_UP_CODE } });
    }

    // One that was given up already is done, unless its folder stayed and it is still in use.
    return { others: run.chats.filter(({ thread }) => String(thread._id) !== threadId && thread.status !== "archived"), runId: run.runId };
};

/** What keeping this chat would do to each of the others now, for the one question the person is asked. Reads only. */
export const getKeepPlan = authQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.array(
            v.object({
                agentLabel: v.string(),
                branch: v.optional(v.string()),
                modelName: v.optional(v.string()),
                reason: v.optional(vRetireReason),
                threadId: v.string(),
                will: vFate,
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const { others } = await runToKeep(ctx, ctx.user.userId, args.threadId);

        return await Promise.all(
            others.map(async (chat) => {
                const { session, thread } = chat;
                const model = currentModelOf(session);

                return {
                    agentLabel: session.agentLabel,
                    ...(session.worktreeBranch !== undefined && { branch: session.worktreeBranch }),
                    ...(model !== undefined && { modelName: model.name }),
                    ...(await fateOf(ctx, chat, ctx.now)),
                    threadId: String(thread._id),
                };
            }),
        );
    });

/** Refuses anyone but the person themselves, signed in to one of their own apps. */
const refuseOthersThanOwner = async (ctx: StandingCtx & { user: { isAnonymous?: boolean | null } }): Promise<void> => {
    const standing = await callerSignInStandingOrThrow(ctx).catch(refuseUnreadSignIn);

    refuseEndedSignIn(standing);

    if (standing !== "own" || ctx.user.isAnonymous === true) {
        throw new LunoraError("FORBIDDEN", "Only you can do this, in the web app, the desktop app or the phone app.");
    }
};

/** Ends what the chat does: its turn as a Stop does, a start that has not opened, a wish to go on later, and the session itself. */
const stopChat = async (ctx: MutationCtx, session: Doc<"acpSessions">): Promise<void> => {
    const live = await liveHostStream(ctx, session.threadId);

    if (live !== null) {
        await stopHostTurn(ctx, live, ctx.now);
    }

    await cancelLimitContinue(ctx, session);

    if (session.status === "starting") {
        await endStartingSession(ctx, session.deviceId, session.hostSessionId, ctx.now);
    } else if (session.status !== "ended") {
        await endSessionRow(ctx, session, ctx.now);
        // A later message opens a new session. Only here: one that had ended before keeps what it says of its end, so a chat the person closed stays closed.
        await ctx.db.patch("acpSessions", session._id, { stoppedBy: "given_up" });
    }
};

/**
 * Gives up one of the others, and never does more with it than the person was shown. Judged in the transaction that acts, and what cannot be asked for now changes
 * nothing: not even its agent is stopped.
 */
const giveUp = async (ctx: MutationCtx, chat: RunChat, kept: { runId: string; shown: Fate["will"] | undefined; threadId: string }): Promise<Fate> => {
    const { session, thread } = chat;
    const fate = agreedFate(await fateOf(ctx, chat, ctx.now), kept.shown);

    if (fate.will === "nothing" || fate.will === "running") {
        return fate;
    }

    if (fate.will === "remove" && !(await canQueueRetire(ctx, session, ctx.now))) {
        return { reason: "busy", will: "nothing" };
    }

    await stopChat(ctx, session);

    const stopped = await sessionOfThread(ctx, thread._id);

    if (stopped === null) {
        throw new LunoraError("CONFLICT", "That chat changed. Try again.");
    }

    const marker = { at: ctx.now, keptThreadId: kept.threadId };

    if (fate.will === "archive") {
        await settleRetire(ctx, stopped, { ...marker, state: "archived" });

        return fate;
    }

    if (fate.will === "leave") {
        await settleRetire(ctx, stopped, { ...marker, reason: fate.reason, state: "left" });

        return fate;
    }

    const call = await createAcpCall(
        ctx,
        {
            deviceId: session.deviceId,
            input: { folderId: session.folderId, keptThreadId: kept.threadId, runId: kept.runId, worktreeId: session.worktreeId as string },
            kind: "acp_retire",
            threadId: thread._id,
            userId: session.userId,
            withoutTitle: true,
        },
        ctx.now,
    );

    if ("error" in call) {
        // Judged above, so this is a race with something else on that computer: all of it is rolled back, the other chats included.
        throw new LunoraError("CONFLICT", "The computer cannot take this now. Try again in a moment.");
    }

    await patchRow(ctx.db, "acpSessions", stopped, { retire: { ...marker, callId: call.callId, state: "running" } });

    return fate;
};

/**
 * Keeps the chat named and gives up the others of its run. `shown` is what the person was told of each of them (`getKeepPlan`): a chat that is not in it, or that
 * would now lose more than it says, is left. Asked again, it goes on with those that are not done: one whose folder stayed, or that was out of
 * reach.
 */
export const keepOnly = authMutation
    .use(rateLimit("hosts/start"))
    .input({ shown: v.array(v.object({ threadId: v.string().max(MAX_LENGTH.id), will: vFate })).max(SHOWN_MAX), threadId: v.id("threads") })
    .output(v.array(v.object({ reason: v.optional(vRetireReason), threadId: v.string(), will: vFate })))
    .mutation(async ({ args, ctx }) => {
        await refuseOthersThanOwner(ctx);

        const { others, runId } = await runToKeep(ctx, ctx.user.userId, args.threadId);
        const shown = new Map(args.shown.map(({ threadId, will }) => [threadId, will]));
        const fates: { reason?: Fate["reason"]; threadId: string; will: Fate["will"] }[] = [];

        for (const chat of others) {
            const threadId = String(chat.thread._id);

            fates.push({ ...(await giveUp(ctx, chat, { runId, shown: shown.get(threadId), threadId: args.threadId })), threadId });
        }

        ctx.log.event("acp.keep_only", { others: fates.length, removes: fates.filter(({ will }) => will === "remove").length });

        return fates;
    });
