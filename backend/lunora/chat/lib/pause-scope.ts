/**
 * A person's pause of one bot (`bots.pausedAt`) or of everything of theirs (`aiUserPreferences.pausedAllAt`). While it
 * stands nothing new starts for it: every entry point asks here. Running replies are held by `chat/pause-scope.ts`.
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { systemDb } from "../../lib/rls/scope";
import { PAUSED_CODE } from "./paused-code";

export type PauseScope = "all" | "bot";

export const pausedMessage = (scope: PauseScope): string =>
    scope === "all" ? "Everything of yours is paused. Resume it to start anything new." : "This bot is paused. Resume it to start anything new.";

/** Reads a sweep shares across rows of the same person: pause of everything by user, and bot rows by bot id. */
export interface PauseScopeCache {
    bots: Map<string, Doc<"bots"> | null>;
    pausedAllAt: Map<string, number | undefined>;
}

export const createPauseScopeCache = (): PauseScopeCache => {
    return { bots: new Map(), pausedAllAt: new Map() };
};

/** The person's pause of everything. It lives on their shard. */
export const everythingPausedAt = async (ctx: Pick<QueryCtx, "db">, userId: string, cache?: Map<string, number | undefined>): Promise<number | undefined> => {
    if (cache?.has(userId) === true) {
        return cache.get(userId);
    }

    const preferences = await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first();
    const pausedAt = preferences?.pausedAllAt;

    cache?.set(userId, pausedAt);

    return pausedAt;
};

/** What holds a run of `userId`'s, with `botId` the bot it runs as. */
export const pauseScopeOf = async (
    ctx: Pick<QueryCtx, "db">,
    { botId, userId }: { botId?: string; userId: string },
    cache?: PauseScopeCache,
): Promise<PauseScope | undefined> => {
    if ((await everythingPausedAt(ctx, userId, cache?.pausedAllAt)) !== undefined) {
        return "all";
    }

    if (botId === undefined) {
        return undefined;
    }

    let bot: Doc<"bots"> | null;

    if (cache?.bots.has(botId) === true) {
        bot = cache.bots.get(botId) ?? null;
    } else {
        bot = await ctx.db.get("bots", botId as Id<"bots">);
        cache?.bots.set(botId, bot);
    }

    return bot?.userId === userId && bot.pausedAt !== undefined ? "bot" : undefined;
};

/**
 * What holds the chat for a run of `runnerId` (absent: the owner's). The owner's pause of a bot holds its chats, a
 * sub-agent's included, whoever runs; their pause of everything holds only their own runs, never a collaborator's.
 */
export const pauseScopeOfThread = async (ctx: Pick<QueryCtx, "db">, threadId: string, runnerId?: string): Promise<PauseScope | undefined> => {
    // A decision, not data for the caller: a collaborator's request must see the owner's bot is paused, which their own
    // row policies hide.
    const db = systemDb(ctx) as QueryCtx["db"];
    const thread = await db.get("threads", threadId as Id<"threads">);
    const ownerId = thread?.userId;

    if (ownerId === undefined) {
        return undefined;
    }

    if ((runnerId ?? ownerId) === ownerId && (await everythingPausedAt({ db }, ownerId)) !== undefined) {
        return "all";
    }

    // Loaded lazily: the bot module is deep in the run path this one is read from.
    const { findRunBot } = await import("../../bots/functions");
    const bot = await findRunBot({ db } as QueryCtx, { threadId, userId: ownerId });

    return bot?.pausedAt === undefined ? undefined : "bot";
};

export interface PauseResolution {
    ownThread: boolean;
    scope?: PauseScope;
    since?: number;
}

/**
 * Resolves what holds a send of `userId`'s into `threadId`, or a new chat with `botId`, and since when, with one read
 * of each row the decision needs. A preloaded thread saves the caller's own read; an existing thread ignores `botId`.
 */
export const resolvePauseScope = async (
    ctx: Pick<QueryCtx, "db">,
    { botId, thread: preloadedThread, threadId, userId }: { botId?: string; thread?: Doc<"threads"> | null; threadId?: string; userId: string },
): Promise<PauseResolution> => {
    const db = systemDb(ctx) as QueryCtx["db"];
    let thread: Doc<"threads"> | null;

    if (threadId === undefined) {
        thread = null;
    } else if (preloadedThread === undefined) {
        thread = await db.get("threads", threadId as Id<"threads">);
    } else {
        thread = preloadedThread;
    }

    const ownThread = thread === null || thread.userId === userId;

    if (thread === null) {
        const preferences = await db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .first();

        if (preferences?.pausedAllAt !== undefined) {
            return { ownThread, scope: "all", since: preferences.pausedAllAt };
        }

        const bot = botId === undefined ? null : await db.get("bots", botId as Id<"bots">);

        return bot?.userId === userId && bot.pausedAt !== undefined ? { ownThread, scope: "bot", since: bot.pausedAt } : { ownThread };
    }

    const ownerId = thread.userId;

    if (ownerId === undefined) {
        return { ownThread };
    }

    if (userId === ownerId) {
        const preferences = await db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", ownerId))
            .first();

        if (preferences?.pausedAllAt !== undefined) {
            return { ownThread, scope: "all", since: preferences.pausedAllAt };
        }
    }

    // Loaded lazily: the bot module is deep in the run path this one is read from.
    const { findRunBot } = await import("../../bots/functions");
    const bot = await findRunBot({ db } as QueryCtx, { thread, threadId: thread._id, userId: ownerId });

    return bot?.pausedAt === undefined ? { ownThread } : { ownThread, scope: "bot", since: bot.pausedAt };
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

/**
 * When the pause holding `threadId` (or a new chat with `botId`) for `userId`'s run began: the same resolution as
 * {@link pauseScopeOfThread}, a sub-agent chain's and a connection's bot included.
 */
export const pausedSinceOf = async (
    ctx: Pick<QueryCtx, "db">,
    { botId, scope, threadId, userId }: { botId?: string; scope: PauseScope; threadId?: string; userId: string },
): Promise<number> => {
    const db = systemDb(ctx) as QueryCtx["db"];
    const thread = threadId === undefined ? null : await db.get("threads", threadId as Id<"threads">);
    const ownerId = thread?.userId ?? userId;

    if (scope === "all") {
        return (await everythingPausedAt({ db }, ownerId)) ?? 0;
    }

    if (thread !== null) {
        const { findRunBot } = await import("../../bots/functions");
        const bot = await findRunBot({ db } as QueryCtx, { threadId: thread._id, userId: ownerId });

        return bot?.pausedAt ?? 0;
    }

    const bot = botId === undefined ? null : await db.get("bots", botId as Id<"bots">);

    return bot?.pausedAt ?? 0;
};
