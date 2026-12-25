/**
 * The memories an API key may read: the public API's list, search and get.
 *
 * Narrower than the settings list: only the user's own current facts. A bot's or a project's row, a row learned in an
 * organization (a key names none), a retired row, an unpinned fact past its end date and a fact learned in a chat that is
 * locked now are all left out, each answered like a row that does not exist. A key has no passcode, so a locked chat's facts stay
 * behind it.
 */
import { type Infer, LunoraError, v } from "lunorash/server";

import { api } from "../_generated/api";
import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { authAction, authQuery, rateLimit } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { isExpired } from "./dates";
import { MEMORY_READ_CAP, readMemoryEnabled, userTimeZone } from "./functions";
import { sameOrganization } from "./organization-scope";
import { localDayOf } from "./reflection-logic";
import { sameScope, SEARCH_HEADROOM_RESULTS, USER_SCOPE } from "./retrieve-ranking";

const MAX_QUERY_LENGTH = 2000;

const vKeyMemory = v.object({
    confidence: v.optional(v.number()),
    createdAt: v.number(),
    id: v.string(),
    importance: v.optional(v.number()),
    memory: v.string(),
    pinned: v.boolean(),
    type: v.string(),
    updatedAt: v.optional(v.number()),
});

/** `enabled` is the account's memory setting; off answers no rows. */
const vKeyMemories = v.object({ enabled: v.boolean(), memories: v.array(vKeyMemory) });

export type KeyMemories = Infer<typeof vKeyMemories>;

const toKeyMemory = (row: Doc<"memories">) => {
    return {
        confidence: row.confidence ?? undefined,
        createdAt: row._creationTime,
        id: row._id as string,
        importance: row.importance ?? undefined,
        memory: row.memory,
        pinned: row.pinned === true,
        type: row.type,
        updatedAt: row.updatedAt ?? undefined,
    };
};

/**
 * The rows among `rows` a key may read, in the order given. Each chat a row was learned in, or quotes, is read once. Also what
 * may be copied out of memory for others to read (`project-notes/functions.ts`).
 */
export const readableByKey = async (ctx: Pick<QueryCtx, "db" | "now">, userId: string, rows: ReadonlyArray<Doc<"memories">>): Promise<Doc<"memories">[]> => {
    const today = localDayOf(ctx.now, await userTimeZone(ctx, userId));
    // A key names no organization: a fact learned in one is its members' own and never reaches an outside reader (`organization-scope.ts`).
    const own = rows.filter(
        (row) =>
            row.userId === userId &&
            sameScope(row, USER_SCOPE) &&
            sameOrganization(row, null) &&
            !row.supersededBy &&
            (row.pinned === true || !isExpired(row, today)),
    );
    const threadsOf = (row: Doc<"memories">): string[] => [row.threadId, row.evidence?.threadId].filter(Boolean) as string[];
    // A thread that is gone, or on another shard, locks nothing.
    const locked = new Set(
        await Promise.all(
            [...new Set(own.flatMap((row) => threadsOf(row)))].map(async (threadId) => {
                const thread = await ctx.db.get("threads", threadId as Id<"threads">);

                return thread !== null && isThreadLocked(thread) ? threadId : undefined;
            }),
        ),
    );

    return own.filter((row) => threadsOf(row).every((threadId) => !locked.has(threadId)));
};

/** Every memory a key may read, newest first. Filtered here, so the route's pages are cut from readable rows only. */
export const listMemoriesForKey = authQuery
    .input({})
    .output(vKeyMemories)
    .query(async ({ ctx }) => {
        const { userId } = ctx.user;

        if (!(await readMemoryEnabled(ctx, userId))) {
            return { enabled: false, memories: [] };
        }

        const rows = await ctx.db
            .query("memories")
            .withIndex("by_userId_scope_active", (q) => q.eq("userId", userId).eq("botId", null).eq("projectId", null).eq("supersededBy", null))
            .take(MEMORY_READ_CAP);
        const readable = await readableByKey(ctx, userId, rows);

        return { enabled: true, memories: readable.toSorted((a, b) => b._creationTime - a._creationTime).map((row) => toKeyMemory(row)) };
    });

export const getMemoriesForKey = authQuery
    .input({ ids: v.array(v.string().max(MAX_LENGTH.id)) })
    .output(vKeyMemories)
    .query(async ({ args: { ids }, ctx }) => {
        const { userId } = ctx.user;

        if (!(await readMemoryEnabled(ctx, userId))) {
            return { enabled: false, memories: [] };
        }

        const rows = await Promise.all(
            ids.slice(0, SEARCH_HEADROOM_RESULTS).map(async (id) => {
                const memoryId = ctx.db.normalizeId("memories", id);

                return memoryId === null ? null : await ctx.db.get("memories", memoryId);
            }),
        );
        const readable = await readableByKey(
            ctx,
            userId,
            rows.filter((row) => row !== null),
        );

        return { enabled: true, memories: readable.map((row) => toKeyMemory(row)) };
    });

/**
 * The key's memory search, best first. Rate limited per user, since each call embeds the query and a user may hold many
 * keys. It ranks more rows than asked for, so rows the key may not read do not leave the answer short.
 */
export const searchMemoriesForKey = authAction
    .use(rateLimit("memory/search"))
    .input({ limit: v.number(), query: v.string().max(MAX_LENGTH.long) })
    .output(vKeyMemories)
    .action(async ({ args, ctx }): Promise<KeyMemories> => {
        const query = args.query.trim();

        if (query.length === 0 || query.length > MAX_QUERY_LENGTH) {
            throw new LunoraError("BAD_REQUEST", `Query must be 1-${String(MAX_QUERY_LENGTH)} characters`);
        }

        // Before the search: memory turned off makes no model call.
        const gate = await ctx.runQuery(internal.memory.functions.getMemoryRetrievalGate, { userId: ctx.user.userId });

        if (!gate.enabled) {
            return { enabled: false, memories: [] };
        }

        // No `botId`: the search reads the user's own memories only.
        const hits = await ctx.runAction(internal.memory.retrieve.retrieveRelevantMemories, {
            headroom: true,
            search: true,
            searchText: query,
            userId: ctx.user.userId,
        });
        const read = await ctx.runQuery(api.memory.key_reads.getMemoriesForKey, { ids: hits.map((hit) => hit.memoryId) });

        return { enabled: read.enabled, memories: read.memories.slice(0, args.limit) };
    });
