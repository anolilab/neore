/**
 * The others-words mark (`agent/others-words.ts`) for what a run puts on its system prompt: a writer of that text records no row in the
 * chat, so the run marks the chat when it reads text a session that is not the owner's own wrote (a kind named `…-impersonated`,
 * `chat/lib/system-context-kinds.ts`), before its reply exists.
 */
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";
import { MAX_LENGTH } from "../lib/validators";
import { markOthersWords } from "./others-words";

/** Whether a run's system prompt holds text the owner did not write. */
export const contextMarksChat = (systemContext: ReadonlyArray<string>): boolean => systemContext.some((kind) => kind.endsWith("-impersonated"));

export const markOthersWordsOfRun = internalMutation
    .input({ threadId: v.id("threads"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        // Only the run's own chat: the caller names it, and the owner is compared, as the harness shares one database for every shard.
        if (thread !== null && thread.userId === args.userId) {
            await markOthersWords(ctx, args.threadId, Date.now());
        }

        return null;
    });
