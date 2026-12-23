/**
 * A person's pause of one bot (`bots.pausedAt`) or of everything of theirs (`aiUserPreferences.pausedAllAt`). While it
 * stands nothing new starts for it: every entry point asks here. Running replies are held by `chat/pause-scope.ts`.
 */
import { LunoraError } from "lunorash/server";

import type { Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { PAUSED_CODE } from "./paused-code";

export type PauseScope = "all" | "bot";

export const pausedMessage = (scope: PauseScope): string =>
    scope === "all" ? "Everything of yours is paused. Resume it to start anything new." : "This bot is paused. Resume it to start anything new.";

/** The person's pause of everything. It lives on their shard. */
export const everythingPausedAt = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<number | undefined> => {
    const preferences = await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first();

    return preferences?.pausedAllAt;
};

/** What holds a run of `userId`'s, with `botId` the bot it runs as. */
export const pauseScopeOf = async (ctx: Pick<QueryCtx, "db">, { botId, userId }: { botId?: string; userId: string }): Promise<PauseScope | undefined> => {
    if ((await everythingPausedAt(ctx, userId)) !== undefined) {
        return "all";
    }

    const bot = botId === undefined ? null : await ctx.db.get("bots", botId as Id<"bots">);

    return bot?.userId === userId && bot.pausedAt !== undefined ? "bot" : undefined;
};

/**
 * What holds the chat for a run of `runnerId` (absent: the owner's). The owner's pause of a bot holds its chats, a
 * sub-agent's included, whoever runs; their pause of everything holds only their own runs, never a collaborator's.
 */
export const pauseScopeOfThread = async (ctx: Pick<QueryCtx, "db">, threadId: string, runnerId?: string): Promise<PauseScope | undefined> => {
    const thread = await ctx.db.get("threads", threadId as Id<"threads">);
    const ownerId = thread?.userId;

    if (ownerId === undefined) {
        return undefined;
    }

    if ((runnerId ?? ownerId) === ownerId && (await everythingPausedAt(ctx, ownerId)) !== undefined) {
        return "all";
    }

    // Loaded lazily: the bot module is deep in the run path this one is read from.
    const { findRunBot } = await import("../../bots/functions");
    const bot = await findRunBot(ctx as QueryCtx, { threadId, userId: ownerId });

    return bot?.pausedAt === undefined ? undefined : "bot";
};

export const throwPaused = (scope: PauseScope): never => {
    throw new LunoraError("CONFLICT", pausedMessage(scope), { data: { code: PAUSED_CODE } });
};

export const assertNotPaused = async (ctx: Pick<QueryCtx, "db">, args: { botId?: string; userId: string }): Promise<void> => {
    const scope = await pauseScopeOf(ctx, args);

    if (scope !== undefined) {
        throwPaused(scope);
    }
};
