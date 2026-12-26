/**
 * Pause and resume one bot, or everything of the caller's. Pausing holds the replies that are running
 * (`run-pause.ts`, marked `pauseScoped`); resuming releases those, never one the person paused by itself, and starts
 * the work that waited: queued tasks and sub-agent runs. Skipped schedule slots are not run.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { revokeTokensOfUser } from "../acp/lib/gateway-token";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { enqueueJob } from "../lib/job-queue";
import { patchRow } from "../lib/patch";
import { MAX_LENGTH } from "../lib/validators";
import { isAccountClosed, isClosedByDirectory } from "../organization-security/access-rows";
import { loadTaskAccount } from "../tasks/account";
import { patchThread } from "../agent/table-writes";
import { resolveThreadReadAccess } from "../agent/thread-read-access";
import { everythingPausedAt, pausedSinceOf, type PauseScope, pauseScopeOf, pauseScopeOfThread } from "./lib/pause-scope";
import { notePauseEnded, releasePausedWork } from "./pause-release";
import { pauseThreadReplies } from "./run-pause";

const requireAccount = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const account = await loadTaskAccount(ctx, userId);

    if (account?.isAnonymous === true) {
        throw new LunoraError("FORBIDDEN", "Pausing needs an account.");
    }
};

/** Live replies read in one call: far past what one person has at once. */
const LIVE_READ = 100;

const liveStreams = async (ctx: MutationCtx) => {
    const { page } = await ctx.db.persistentStreams.findMany({ limit: LIVE_READ, where: { status: { in: ["pending", "streaming"] } } });

    return page;
};

/**
 * Holds the live replies the pause covers and nothing holds yet. Only those in the caller's own chats are here (their shard):
 * a pause of everything takes their own runs, a bot's pause whoever's turn runs in their chats with it. Answers the replies of a
 * kind that cannot stop between two steps (`lib/pausable.ts`): they go on.
 */
const holdReplies = async (ctx: MutationCtx, userId: string): Promise<Doc<"persistentStreams">[]> => {
    const streams = await liveStreams(ctx);
    const goingOn: Doc<"persistentStreams">[] = [];

    for (const stream of streams) {
        // A wait only the person can end starts nothing by itself, and resuming it here would undo their setting.
        if (stream.pauseHeld === true || stream.pauseRequestedAt !== undefined || (stream.pause !== undefined && stream.pauseAwaitsPerson === true)) {
            continue;
        }

        const thread = await ctx.db.get("threads", stream.threadId as Id<"threads">);

        if (thread?.userId !== userId || (await pauseScopeOfThread(ctx, stream.threadId, stream.userId)) === undefined) {
            continue;
        }

        const result = await pauseThreadReplies(ctx, thread, [stream]);

        if (result === "paused" || result === "requested") {
            const current = await ctx.db.get("persistentStreams", stream._id);

            if (current !== null) {
                await patchRow(ctx.db, "persistentStreams", current, { pauseScoped: true });
            }
        } else if (result === "unsupported") {
            goingOn.push(stream);
        }
    }

    return goingOn;
};

/** Ends replies that cannot be held, as the person's own Stop does: each keeps what it has written. Only that reply, should it still run by then. */
const stopReplies = async (ctx: MutationCtx, userId: string, streams: Doc<"persistentStreams">[]): Promise<void> => {
    for (const { messageId, threadId } of streams) {
        const thread = await ctx.db.get("threads", threadId as Id<"threads">);

        // The next speaker of a group's turn would start after the one that is stopped.
        if (thread?.groupChat) {
            await patchThread(ctx.db, thread._id, { groupChat: { ...thread.groupChat, stopRequestedAt: ctx.now } });
        }

        await enqueueJob(internal.chat.streaming.persistent.library.stopActiveForThread, { messageId, onlyNamed: true, threadId }, { shardKey: userId });
    }
};

/** Pausing keeps the time of the first pause. */
const markEverything = async (ctx: MutationCtx, userId: string, paused: boolean): Promise<void> => {
    const preferences = await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first();

    if (preferences === null) {
        await ctx.db.insert("aiUserPreferences", { ...(paused && { pausedAllAt: ctx.now }), userId });
    } else {
        await patchRow(ctx.db, "aiUserPreferences", preferences, { pausedAllAt: paused ? (preferences.pausedAllAt ?? ctx.now) : undefined });
    }
};

/**
 * Pauses everything of an account an organization's directory closed (`auth/account-access.ts`), on its own shard: the replies that are
 * running are held, or stopped where a reply cannot be held, and schedules, triggers and workflows wait. Whoever is let back in finds it
 * paused, and resumes it themselves.
 */
export const pauseClosedAccount = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { userId }, ctx }) => {
        if (await isClosedByDirectory(ctx, userId)) {
            await markEverything(ctx, userId, true);
            await stopReplies(ctx, userId, await holdReplies(ctx, userId));
        }

        return null;
    });

/** Sessions one run ends: each costs three D1 statements (read, delete, its history row), and a call has a budget of them. */
const SESSION_PAGE = 10;

/**
 * Ends what a suspended account still holds (`auth/admin.ts#banUser`), on its own shard: the gateway tokens of its paired computers, which
 * the gateway admits on their own rows, the replies it is getting, and its sign-ins, a page a run until none is left, so one that raced
 * the suspension goes too. A reply that waits is left as it is: nothing resumes it while the suspension stands (`execute.ts`). Asks each
 * time whether the account is still closed: a late run must not sign out somebody who was let back in.
 */
export const stopSuspendedAccount = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { userId }, ctx }) => {
        if (await isAccountClosed(ctx, userId)) {
            await revokeTokensOfUser(ctx, userId, ctx.now);

            const streams = await liveStreams(ctx);

            await stopReplies(
                ctx,
                userId,
                streams.filter((stream) => stream.userId === userId && stream.pause === undefined),
            );

            const { page: sessions } = await ctx.db.session.findMany({ consistency: "primary", limit: SESSION_PAGE, where: { userId } });

            for (const session of sessions) {
                await ctx.db.delete("session", session._id);
            }

            if (sessions.length > 0) {
                await enqueueJob(internal.chat.pause_scope.stopSuspendedAccount, { userId }, { shardKey: userId });
            }
        }

        return null;
    });

/**
 * Pausing keeps the time of the first pause. A resume names the pause it saw (`since`): one that lands after the person
 * resumed and paused again does nothing.
 */
const vPauseChange = { paused: v.boolean(), since: v.optional(v.number()) };

export const setEverythingPaused = authMutation
    .use(rateLimit("chat/stream"))
    .input({ ...vPauseChange })
    .output(v.object({ applied: v.boolean() }))
    .mutation(async ({ args: { paused, since }, ctx }) => {
        const { userId } = ctx.user;

        // A guest has no lasting work to hold, and their preferences do not move to the account they sign up for, which would
        // leave a moved reply marked paused with nothing to resume.
        if (paused) {
            await requireAccount(ctx, userId);
        }

        if (!paused && since !== (await everythingPausedAt(ctx, userId))) {
            return { applied: false };
        }

        await markEverything(ctx, userId, paused);

        if (paused) {
            await holdReplies(ctx, userId);
        } else {
            await notePauseEnded(ctx, userId);
            await releasePausedWork(ctx, userId);
        }

        ctx.log.event("chat.set_everything_paused", { paused });

        return { applied: true };
    });

export const setBotPaused = authMutation
    .use(rateLimit("chat/stream"))
    .input({ botId: v.id("bots"), ...vPauseChange })
    .output(v.object({ applied: v.boolean() }))
    .mutation(async ({ args: { botId, paused, since }, ctx }) => {
        const { userId } = ctx.user;

        if (paused) {
            await requireAccount(ctx, userId);
        }

        const bot = await ctx.db.get("bots", botId);

        if (!bot || bot.userId !== userId) {
            throw new LunoraError("NOT_FOUND", "Bot not found");
        }

        if (!paused && since !== bot.pausedAt) {
            return { applied: false };
        }

        await patchRow(ctx.db, "bots", bot, { pausedAt: paused ? (bot.pausedAt ?? ctx.now) : undefined });

        if (paused) {
            await holdReplies(ctx, userId);
        } else {
            await notePauseEnded(ctx, userId);
            await releasePausedWork(ctx, userId);
        }

        ctx.log.event("chat.set_bot_paused", { paused });

        return { applied: true };
    });

/** What the signed-in person has paused, and since when: everything, and the bot of the chat they are in. */
export const getPauseState = authQuery
    .input({ botId: v.optional(v.string().max(MAX_LENGTH.id)), threadId: v.optional(v.string().max(MAX_LENGTH.id)) })
    .output(v.object({ botSince: v.optional(v.number()), byOwner: v.optional(v.literal(true)), everythingSince: v.optional(v.number()) }))
    .query(async ({ args: { botId, threadId }, ctx }) => {
        const { userId } = ctx.user;
        const everythingSince = await everythingPausedAt(ctx, userId);
        const bot = botId === undefined ? null : await ctx.db.get("bots", botId as Id<"bots">);
        const botSince = bot?.userId === userId ? bot.pausedAt : undefined;

        // A collaborator learns that the owner's bot is paused, only in a chat they may read in full.
        const access = threadId === undefined ? null : await resolveThreadReadAccess(ctx, threadId as Id<"threads">, userId);
        const byOwner =
            access?.kind === "full" &&
            access.via !== "organization" &&
            access.thread.userId !== userId &&
            (await pauseScopeOfThread(ctx, access.thread._id, userId)) === "bot";

        return {
            ...(botSince !== undefined && { botSince }),
            ...(byOwner && { byOwner: true as const }),
            ...(everythingSince !== undefined && { everythingSince }),
        };
    });

/** For the HTTP routes: what holds a send of `userId`'s into `threadId`, or into a new chat with `botId`, on this shard. */
export const pauseScopeForSend = internalQuery
    .input({ botId: v.optional(v.string().max(MAX_LENGTH.id)), threadId: v.optional(v.string().max(MAX_LENGTH.id)), userId: v.string() })
    .output(v.object({ ownThread: v.boolean(), scope: v.optional(v.union(v.literal("all"), v.literal("bot"))), since: v.optional(v.number()) }))
    .query(async ({ args: { botId, threadId, userId }, ctx }): Promise<{ ownThread: boolean; scope?: PauseScope; since?: number }> => {
        const thread = threadId === undefined ? null : await ctx.db.get("threads", threadId as Id<"threads">);
        const scope = threadId === undefined || thread === null ? await pauseScopeOf(ctx, { botId, userId }) : await pauseScopeOfThread(ctx, threadId, userId);

        const since = scope === undefined ? undefined : await pausedSinceOf(ctx, { botId, scope, threadId, userId });

        return { ownThread: thread === null || thread.userId === userId, ...(scope !== undefined && { scope }), ...(since !== undefined && { since }) };
    });
