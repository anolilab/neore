import { v } from "lunorash/server";

import { internalQuery } from "../_generated/server";
import { MAX_LENGTH } from "../lib/validators";
import { pastChatsRefusal } from "./lib/private-chat";

/**
 * Why a run in `threadId` may not read `userId`'s memory, or `null` when it may: memory reaches the model (the block in the
 * system prompt, `search_memory`) only in a chat that is the user's alone, by the check `searchPastChats` uses
 * (`pastChatsRefusal`, grants read on the primary). A shared, public, group or messenger chat, a collaborator's turn in the
 * owner's chat and a sub-agent's or worker's chat are refused; a locked chat is still the owner's alone and is not. The step
 * save reads the same check again for a `search_memory` result (`private-tool-results.ts`).
 */
export const getMemoryChatRefusal = internalQuery
    .input({
        /** The caller's clock, so the query stays deterministic: a grant past its `expiresAt` shares nothing. */
        now: v.number(),
        threadId: v.id("threads"),
        userId: v.string().max(MAX_LENGTH.short),
    })
    .output(v.union(v.null(), v.literal("background_run"), v.literal("not_private")))
    .query(async ({ args: { now, threadId, userId }, ctx }) => (await pastChatsRefusal(ctx, await ctx.db.get("threads", threadId), userId, now)) ?? null);
