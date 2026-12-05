"use client";

import { hasThreadShardLookupFailed, isThreadShardKnown, noteThreadShard, noteThreadShardLookupFailed, shardRegistryGeneration } from "@neore/client-runtime";
import type { QueryClient } from "@tanstack/react-query";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

interface ThreadListPages {
    temporaryThreads?: { page?: { _id: string }[] };
    threads?: { page?: { _id: string }[] };
}

/** Whether `threadId` is in a thread list page already in the cache — its own or its temporary chats — then it is the caller's own. */
export const isListedThread = (queryClient: QueryClient, threadId: string): boolean =>
    queryClient
        .getQueriesData<ThreadListPages>({ queryKey: ["lunora", "chat_composite:getThreadListData"] })
        .some(([, data]) => [...(data?.threads?.page ?? []), ...(data?.temporaryThreads?.page ?? [])].some((thread) => thread._id === threadId));

/** Whether the owner-shard lookup of `threadId` failed: its reads went to the caller's own shard, which may be the wrong one. */
export const hasShardLookupFailed = (threadId: string): boolean => hasThreadShardLookupFailed(threadId);

/**
 * `useThreadShard`, and whether the lookup failed. A failed lookup settles as "own shard", where a shared chat answers not-found:
 * a caller that would act on a not-found (close a tab) must not do so when `failed` is true.
 */
export const useThreadShardState = (threadId: string | undefined, enabled: boolean = true): { failed: boolean; ready: boolean } => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();

    if (threadId && enabled && !isThreadShardKnown(threadId) && isListedThread(queryClient, threadId)) {
        noteThreadShard(threadId, null);
    }

    const known = !threadId || !enabled || isThreadShardKnown(threadId);
    const lookup = crpc.chat.sharing.resolveThreadShard.queryOptions(known ? skipToken : { threadId: threadId as string }, { live: false });
    // The registry generation is part of the key: after an account change the next account runs a lookup of its own and never joins
    // or reuses an answer (cached or in flight) of the one before.
    const { data, isError, isSuccess } = useQuery({ ...lookup, queryKey: [...lookup.queryKey, shardRegistryGeneration()], retry: false });

    if (threadId && !known && isError) {
        // Recorded before the shard is settled as "own": that makes the next render skip the query, and the error with it.
        noteThreadShardLookupFailed(threadId);
    }

    if (threadId && !known && (isSuccess || isError)) {
        noteThreadShard(threadId, isSuccess ? data : null);

        // Settling on the own shard after a failure is a fallback, not an answer: noting the shard cleared the failure, so it is noted again.
        if (isError) {
            noteThreadShardLookupFailed(threadId);
        }
    }

    return { failed: isError || (threadId !== undefined && hasThreadShardLookupFailed(threadId)), ready: known || isSuccess || isError };
};

/**
 * Settle which shard `threadId` lives on before anything queries it:
 * the caller's own, or — for a thread shared
 * with them — its owner's, which `crpc` then names on every call about it.
 * Returns `true` once the thread's calls can go out.
 *
 * A thread in the caller's cached thread list is their own and settles with no
 * request; anything else asks `chat_sharing.resolveThreadShard` once. A failed
 * lookup settles as "own shard", which is where the thread then is or is not.
 */
export const useThreadShard = (threadId: string | undefined, enabled: boolean = true): boolean => useThreadShardState(threadId, enabled).ready;

/**
 * Asks again which shard `threadId` lives on, for a chat whose first lookup failed. A success registers the answer (which forgets the
 * failure); a failure changes nothing. Resolves to whether it succeeded.
 */
export const useRetryShardLookup = (threadId: string): (() => Promise<boolean>) => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();

    return useCallback(async () => {
        // The registry generation the retry started in: an answer that arrives after an account change belongs to the account that is gone.
        const generation = shardRegistryGeneration();

        try {
            const lookup = crpc.chat.sharing.resolveThreadShard.queryOptions({ threadId }, { live: false });
            const owner = await queryClient.fetchQuery({ ...lookup, queryKey: [...lookup.queryKey, generation], retry: false, staleTime: 0 });

            if (generation !== shardRegistryGeneration()) {
                return false;
            }

            noteThreadShard(threadId, owner);

            return true;
        } catch {
            return false;
        }
    }, [crpc, queryClient, threadId]);
};
