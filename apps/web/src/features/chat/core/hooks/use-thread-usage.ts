"use client";

import { api } from "@neore/backend/api";
import { shardOptionsFor, withUnlockProof } from "@neore/client-runtime";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { LanguageModelUsage } from "ai";
import { useMemo } from "react";

import { useCRPC, useLunora, useLunoraAuth } from "@/lib/lunora/crpc";

import { DEFAULT_MESSAGE_OPTS } from "../constants/query-options";
import type { CountedUsage } from "../utils/older-thread-usage";
import { addTokens, countOlderUsage } from "../utils/older-thread-usage";
import { getValidThreadId } from "./use-validated-thread";

/** The last count of a chat's older rows, which the next one continues from. */
const countedKey = (threadId: string) => ["thread-usage-counted", threadId] as const;

/**
 * Hook to get aggregated token usage for a thread.
 * The composite query (getThreadWithData) sums the messages it returns, live and
 * at no extra read. A longer chat's older messages are counted after that, a page
 * at a time, so opening a chat never reads its history.
 */
const useThreadUsage = (threadId: string | undefined): LanguageModelUsage | undefined => {
    const crpc = useCRPC();
    const client = useLunora();
    const { isAuthenticated, isLoading } = useLunoraAuth();
    const validThreadId = getValidThreadId(threadId);

    // Only run query when authenticated, not loading, and threadId is valid
    const shouldQuery = isAuthenticated && !isLoading && !!validThreadId;

    // Stabilize query options to prevent unnecessary re-subscriptions
    const queryOptions = useMemo(
        () => (shouldQuery ? { messageOpts: DEFAULT_MESSAGE_OPTS, threadId: validThreadId! } : skipToken),
        [shouldQuery, validThreadId],
    );

    // `select` keeps the component from re-rendering on every message update: only when the usage or the page's end moved.
    const { data: recent } = useQuery({
        ...crpc.chat.composite.getThreadWithData.queryOptions(queryOptions),
        select: (data) => {
            // A branched chat pages its messages along the active path; its usage continues from the rows' own cursor.
            const counted = data.usagePage ?? data.messages;

            return { olderCursor: counted.isDone ? undefined : (counted.continueCursor ?? undefined), usage: data.usage };
        },
    });

    const olderCursor = recent?.olderCursor;
    const olderArgs = validThreadId && olderCursor ? { cursor: olderCursor, threadId: validThreadId } : undefined;

    // The key is the read's own, so a relock drops it with the chat's other reads.
    const olderOptions = crpc.agent.threads.getThreadUsage.queryOptions(olderArgs ?? skipToken, { live: false });

    const { data: older } = useQuery({
        ...olderOptions,
        // While the page's end moves, the last count of the same chat stands.
        placeholderData: (previous: CountedUsage | undefined, query) => (query?.meta?.countedThreadId === validThreadId ? previous : undefined),
        meta: { ...olderOptions.meta, countedThreadId: validThreadId },
        queryFn: olderArgs
            ? async ({ client: cache }): Promise<CountedUsage> => {
                  const counted = await countOlderUsage(
                      async (page) => {
                          const args = { ...page, threadId: olderArgs.threadId };

                          return await client.query(api.agent.threads.getThreadUsage, withUnlockProof(args), shardOptionsFor(args));
                      },
                      olderArgs.cursor,
                      cache.getQueryData<CountedUsage>(countedKey(olderArgs.threadId)),
                  );

                  cache.setQueryData(countedKey(olderArgs.threadId), counted);

                  return counted;
              }
            : skipToken,
    });

    if (!recent?.usage) {
        return undefined;
    }

    // A chat that fits its first page has no older rows, whatever was counted before it shrank.
    const usage = olderArgs && older ? addTokens(recent.usage, older.totals) : recent.usage;

    // `LanguageModelUsage` only carries cached/reasoning counts inside the detail
    // objects — there are no top-level `cachedInputTokens`/`reasoningTokens` fields.
    return {
        inputTokenDetails: {
            cacheReadTokens: usage.cachedInputTokens,
            cacheWriteTokens: undefined,
            noCacheTokens: undefined,
        },
        inputTokens: usage.inputTokens,
        outputTokenDetails: {
            reasoningTokens: usage.reasoningTokens,
            textTokens: usage.outputTokens,
        },
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
    };
};

export default useThreadUsage;
