/**
 * The others-words mark (`agent/others-words.ts`) for what a run reads with no row of its own in the chat: the run marks the chat before
 * its reply exists, by the kinds its system prompt records (`chat/lib/system-context-kinds.ts`, {@link contextMarksChat}), a
 * knowledge search marks it when a hit comes from a collection another member shared or a file a sign-in not the owner's own added
 * (`knowledge/retrieve.ts`), and `search_memory` and `forget` mark it when they hand the model a memory a sign-in not the owner's own
 * wrote (`memories.othersWroteAt`).
 */
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";
import { MAX_LENGTH } from "../lib/validators";
import { markLeadChain, markOthersWords } from "./others-words";

/**
 * Kinds whose text another member of the person's organization wrote: a project another member owns (its context and rule files, which
 * only its owner edits), a project's team notes (its members write them), and skill text someone else wrote (`skills-by-others`); and
 * a memory or learned procedure written from a sign-in not the owner's own (`memories-by-others`, `learned-procedures-by-others`). Plus
 * the kind of a resume that recorded none, which may have held any of them.
 */
const OTHERS_TEXT_KINDS: ReadonlySet<string> = new Set([
    "learned-procedures-by-others",
    "memories-by-others",
    "project-shared",
    "skills-by-others",
    "team-notes",
    "unrecorded",
]);

/** Whether a run's system prompt holds text the owner did not write: one of the kinds above, or text an admin wrote as them (`…-impersonated`). */
export const contextMarksChat = (systemContext: ReadonlyArray<string>): boolean =>
    systemContext.some((kind) => OTHERS_TEXT_KINDS.has(kind) || kind.endsWith("-impersonated"));

/**
 * Marks the run's own chat and every chat above it when it is a sub-agent's or worker's: its report carries what it read up. `threadId`
 * is a string, as a knowledge search is handed one: a value that names no chat marks nothing.
 */
export const markOthersWordsOfRun = internalMutation
    .input({ threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const threadId = ctx.db.normalizeId("threads", args.threadId);
        const thread = threadId === null ? null : await ctx.db.get("threads", threadId);

        // Only the run's own chat: the caller names it, and the owner is compared, as the harness shares one database for every shard.
        if (threadId !== null && thread !== null && thread.userId === args.userId) {
            // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
            const now = Date.now();

            await markOthersWords(ctx, threadId, now);
            await markLeadChain(ctx, threadId, now);
        }

        return null;
    });
