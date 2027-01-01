/**
 * A bot's computer as its owner sees it: whether it is there, running or paused, and the two things they can do about it. The rest of its
 * life needs nobody: it is made by the bot's first command, paused when idle and resumed by the next one (`sandbox/functions.ts`), and goes
 * with the bot. What ran on it stays in the chats, which never lived there.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { holdsOnlyOwnersWords, markLeadChain, markOthersWords } from "../agent/others-words";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { retireBotComputersIn } from "../sandbox/functions";
import { MAX_BOTS_PER_USER } from "./functions";

/** What a session's status is to its owner. Any other status is a computer that is gone. */
const STATES = { active: "running", paused: "paused", starting: "starting" } as const;

/** The bot's computer that is there now: at most one of these is live at a time (`claimBotComputer`). */
const computerOf = async (ctx: Pick<QueryCtx, "db">, botId: Id<"bots">): Promise<Doc<"sandboxSessions"> | null> => {
    for (const status of ["active", "paused", "starting"] as const) {
        const session = await ctx.db
            .query("sandboxSessions")
            .withIndex("by_botId_status", (q) => q.eq("botId", botId).eq("status", status))
            .first();

        if (session) {
            return session;
        }
    }

    return null;
};

/** The caller's own bots that have a computer now, and what it is doing. */
export const listBotComputers = authQuery
    .input({})
    .output(
        v.array(
            v.object({
                botId: v.string(),
                lastUsedAt: v.number(),
                state: v.union(v.literal("paused"), v.literal("running"), v.literal("starting")),
            }),
        ),
    )
    .query(async ({ ctx }) => {
        const bots = await ctx.db
            .query("bots")
            .withIndex("by_userId", (q) => q.eq("userId", ctx.user.userId))
            .take(MAX_BOTS_PER_USER);
        const sessions = await Promise.all(bots.map(async (bot) => await computerOf(ctx, bot._id)));

        return sessions.flatMap((session) =>
            session?.botId === undefined
                ? []
                : [{ botId: session.botId as string, lastUsedAt: session.lastActivityAt, state: STATES[session.status as keyof typeof STATES] }],
        );
    });

const ownBot = async (ctx: MutationCtx & { user: { impersonatedBy?: string | null; userId: string } }, botId: Id<"bots">): Promise<Doc<"bots">> => {
    if (ctx.user.impersonatedBy) {
        throw new LunoraError("FORBIDDEN", "A bot's computer cannot be changed while impersonating");
    }

    const bot = await ctx.db.get("bots", botId);

    if (!bot || bot.userId !== ctx.user.userId) {
        throw new LunoraError("NOT_FOUND", "Bot not found");
    }

    return bot;
};

/**
 * Pauses the bot's computer now instead of when it is idle: a command running on it stops, its files stay, and the next command resumes it.
 * `false` when it is not running. Its state turns to paused once that has really happened.
 */
export const pauseBotComputer = authMutation
    .use(rateLimit("bots/update"))
    .input({ botId: v.id("bots") })
    .output(v.boolean())
    .mutation(async ({ args: { botId }, ctx }) => {
        const bot = await ownBot(ctx, botId);
        const session = await computerOf(ctx, bot._id);
        const running = session?.status === "active";

        if (running) {
            await ctx.scheduler.runAfter(0, internal.sandbox.cleanup.checkAndTerminateSandbox, { asked: true, sessionId: session._id });
        }

        ctx.log.event("bots.pause_bot_computer", { running });

        return running;
    });

/** Deletes the bot's computer with everything on it. The bot stays; its next command makes a new, empty one. */
export const deleteBotComputer = authMutation
    .use(rateLimit("bots/update"))
    .input({ botId: v.id("bots") })
    .output(v.null())
    .mutation(async ({ args: { botId }, ctx }) => {
        const bot = await ownBot(ctx, botId);

        await retireBotComputersIn(ctx, bot._id);
        ctx.log.event("bots.delete_bot_computer", {});

        return null;
    });

/**
 * A run of `threadId` is about to use the bot's computer, which every chat with the bot shares. A run in a chat that does not hold only its
 * owner's words (`agent/others-words.ts`) may save another person's words there, so it flags the bot (`computerByOthersAt`); and once the
 * bot is flagged, every chat that uses the computer is marked before it reads anything back, with the chats above it.
 */
export const noteBotComputerUse = internalMutation
    .input({ botId: v.id("bots"), threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const bot = await ctx.db.get("bots", args.botId);
        const threadId = ctx.db.normalizeId("threads", args.threadId);
        const thread = threadId === null ? null : await ctx.db.get("threads", threadId);

        // The owner's own bot and chat only: the harness shares one database for every shard.
        if (bot === null || bot.userId !== args.userId || threadId === null || thread === null || thread.userId !== args.userId) {
            return null;
        }

        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        const now = Date.now();

        if (bot.computerByOthersAt === undefined && !holdsOnlyOwnersWords(thread)) {
            await ctx.db.patch("bots", bot._id, { computerByOthersAt: now });
        } else if (bot.computerByOthersAt !== undefined) {
            await markOthersWords(ctx, threadId, now);
            await markLeadChain(ctx, threadId, now);
        }

        return null;
    });
