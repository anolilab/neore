/**
 * The memories an API key may read by search or id (the public API's `search_memories` and `get_memory`).
 *
 * Narrower than the settings list: only the user's own current facts. A bot's or a project's row, a retired row, an
 * unpinned fact past its end date and a fact learned in a chat that is locked now are all left out, each answered like
 * a row that does not exist. A key has no passcode, so a locked chat's facts stay behind it.
 */
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { authQuery } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { isExpired } from "./dates";
import { readMemoryEnabled, userTimeZone } from "./functions";
import { localDayOf } from "./reflection-logic";
import { SEARCH_MAX_RESULTS } from "./retrieve-ranking";

/** Whether the chat a fact was learned in, or quotes, is locked. A thread that is gone, or on another shard, locks nothing. */
const fromLockedThread = async (ctx: Pick<QueryCtx, "db">, memory: Doc<"memories">): Promise<boolean> => {
    const threadIds = new Set([memory.threadId, memory.evidence?.threadId].filter(Boolean) as string[]);
    const threads = await Promise.all([...threadIds].map(async (threadId) => await ctx.db.get("threads", threadId as Id<"threads">)));

    return threads.some((thread) => thread !== null && isThreadLocked(thread));
};

export const getMemoriesForKey = authQuery
    .input({ ids: v.array(v.string().max(MAX_LENGTH.id)) })
    .output(
        v.object({
            /** The account's memory setting; off answers no rows. */
            enabled: v.boolean(),
            /** The readable rows among `ids` (the first {@link SEARCH_MAX_RESULTS}), in the order asked. */
            memories: v.array(
                v.object({
                    confidence: v.optional(v.number()),
                    createdAt: v.number(),
                    id: v.string(),
                    importance: v.optional(v.number()),
                    memory: v.string(),
                    pinned: v.boolean(),
                    type: v.string(),
                    updatedAt: v.optional(v.number()),
                }),
            ),
        }),
    )
    .query(async ({ args: { ids }, ctx }) => {
        const { userId } = ctx.user;

        if (!(await readMemoryEnabled(ctx, userId))) {
            return { enabled: false, memories: [] };
        }

        const today = localDayOf(Date.now(), await userTimeZone(ctx, userId));
        const rows = await Promise.all(
            ids.slice(0, SEARCH_MAX_RESULTS).map(async (id) => {
                const row = await ctx.db.get("memories", id as Id<"memories">);

                if (
                    !row ||
                    row.userId !== userId ||
                    row.botId ||
                    row.projectId ||
                    row.supersededBy ||
                    (row.pinned !== true && isExpired(row, today)) ||
                    (await fromLockedThread(ctx, row))
                ) {
                    return null;
                }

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
            }),
        );

        return { enabled: true, memories: rows.filter((row) => row !== null) };
    });
