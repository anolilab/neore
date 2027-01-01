import z from "zod/v4";

import type { Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";

/**
 * Search Memory Tool
 *
 * Allows the AI to actively search its memory about the user instead of
 * relying solely on auto-injected memories. This implements the progressive
 * disclosure pattern from claude-mem: memories are available on-demand
 * rather than always injected wholesale into every prompt.
 *
 * Usage: The model calls this tool when the current topic likely has
 * relevant context in memory that wasn't auto-injected at startup. It answers only in a chat that is the user's alone,
 * as the injected block (`chat/memory-chat.ts`), and the step save checks the chat again (`private-tool-results.ts`).
 */
import type { ToolCtx as ToolContext } from "../../agent/client";
import { createTool } from "../../agent/client";
import { policyOrganizationOf } from "../../auth/lib/run-settings";
import { callOnShard } from "../../lib/cross-shard";
import { servesUser } from "../../lib/shard-context";
import { localDayOf } from "../../memory/reflection-logic";
import { readTimePhrase } from "../../memory/time-window";
import toonEncodeOutput from "./toon-encode";

/** A found memory as the model reads it: every row has the same keys, so TOON lists them as one table. */
type FoundMemory = {
    category: string;
    confidence: number;
    /** The user's local day it was last confirmed or saved. */
    confirmedOn: string;
    /** The day or days of the event it is about: `YYYY-MM-DD`, or `YYYY-MM-DD to YYYY-MM-DD`. */
    event: string | null;
    memory: string;
    /** The last day it holds. */
    validUntil: string | null;
};

type SearchMemoryOutput = { memories: FoundMemory[]; unavailable?: "background_run" | "not_private" };

const UNAVAILABLE_NOTES: Record<NonNullable<SearchMemoryOutput["unavailable"]>, string> = {
    background_run: "Memory is not searched in a sub-agent's or worker's chat: its answer is posted where others may read it.",
    not_private: "Memory is not searched in a chat other people can read.",
};

const eventDays = (start: string | undefined, end: string | undefined): string | null => {
    if (start && end && start !== end) {
        return `${start} to ${end}`;
    }

    return start ?? end ?? null;
};

/**
 * The user's timezone, read beside a search to date what it found. A failed read dates them in UTC: what the search
 * found still reaches the model. `tool` names the caller in the warning.
 */
export const readTimeZone = async (context: ToolContext, userId: string, onUserShard: boolean, tool = "search_memory"): Promise<string | null> => {
    try {
        return onUserShard
            ? await context.runQuery(internal.memory.functions.getUserTimeZone, { userId })
            : await callOnShard(internal.memory.functions.getUserTimeZone, { userId }, { shardKey: userId });
    } catch (error) {
        console.warn(`[${tool}] Timezone read failed, dating results in UTC:`, error);

        return null;
    }
};

const searchMemoryTool = createTool<{ limit?: number; query: string }, SearchMemoryOutput, ToolContext>({
    description:
        "Search your memory about the user for context relevant to the current topic. " +
        "Use this when you need to recall past preferences, projects, skills, or corrections " +
        "that may not have been automatically provided in the conversation context.",
    execute: async (context, { limit = 5, query }) => {
        // The run's chat lives on its owner's shard: a collaborator's run there is not the caller's own chat.
        if (!context.userId || !context.threadId || !servesUser(context.userId)) {
            return { memories: [], unavailable: "not_private" };
        }

        const threadId = context.threadId as Id<"threads">;

        try {
            // Only in a chat that is the user's alone, as the injected block (`getMemoryChatRefusal`); a failed check
            // searches nothing.
            const refused = await context.runQuery(internal.chat.memory_chat.getMemoryChatRefusal, { now: Date.now(), threadId, userId: context.userId });

            if (refused !== null) {
                return { memories: [], unavailable: refused };
            }

            // On a bot thread the bot's memories are searched too.
            const thread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId });
            // A deleted bot's memories are not searched: the bot must still be the caller's.
            const bot = thread?.botId ? await context.runQuery(internal.bots.functions.getBotForRun, { botId: thread.botId, userId: context.userId }) : null;
            // A search of its own: a lower relevance floor than the injection's and the tool's own `limit`, so it
            // finds what the 8 injected memories left out.
            const timeZoneRead = readTimeZone(context, context.userId, true);
            // A search naming a time ("last week") reads it on the user's day: the one zone read serves both, so the
            // search waits for it then, and runs beside it otherwise.
            const organizationId = policyOrganizationOf(thread, context.organizationId);
            const memoryArgs = {
                botId: bot ? thread?.botId : undefined,
                limit,
                ...(organizationId && { organizationId }),
                search: true,
                searchText: query,
                threadId,
                ...(readTimePhrase(query) !== undefined && { timeZone: await timeZoneRead }),
                userId: context.userId,
            };
            const [memories, timeZone] = await Promise.all([context.runAction(internal.memory.retrieve.retrieveRelevantMemories, memoryArgs), timeZoneRead]);

            // A memory a sign-in not the owner's own wrote can be repeated in this chat's reply: the chat is marked before the model reads
            // it (`agent/others-words-mark.ts`). A failed mark returns no memory (the catch below).
            if (memories.some((memory) => memory.othersWrote === true)) {
                await context.runMutation(internal.agent.others_words_mark.markOthersWordsOfRun, { threadId, userId: context.userId });
            }

            return {
                memories: memories.map((m) => {
                    return {
                        category: m.category,
                        confidence: m.confidence,
                        confirmedOn: localDayOf(m.lastConfirmedAt, timeZone),
                        event: eventDays(m.eventStart, m.eventEnd),
                        memory: m.memory,
                        validUntil: m.validUntil ?? null,
                    };
                }),
            };
        } catch (error) {
            console.warn("[search_memory] Memory search failed:", error);

            return { memories: [] };
        }
    },
    inputSchema: z.object({
        limit: z.int().min(1).max(10).optional().meta({ description: "Maximum number of memories to return (default: 5)" }),
        query: z
            .string()
            .min(1)
            .max(2000)
            .meta({ description: "Natural language query describing what to search for, e.g. 'user programming preferences' or 'user current projects'" }),
    }),
    toModelOutput: (_context, { output }) =>
        toonEncodeOutput(output.unavailable === undefined ? output : { memories: output.memories, note: UNAVAILABLE_NOTES[output.unavailable] }),
});

export default searchMemoryTool;
