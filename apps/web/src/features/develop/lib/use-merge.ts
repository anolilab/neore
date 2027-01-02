import { api } from "@neore/backend/api";
import type { MergeMethod } from "@neore/backend/source-control/types";
import { partialMatchKey, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { createLunoraActionQueryOptions, useAction, useLunora } from "@/lib/lunora/crpc";

import { refreshQueue } from "./refresh-queue";
import type { PullRequestAddress } from "./use-develop";
import { DEVELOP_QUERY_ROOT, READ, useDevelopUser } from "./use-develop";

const MINUTE_MS = 60_000;

/** The comparison the reviewer confirmed a merge against: the host refuses the merge when the pull request has left it, even with the same head. */
export interface MergeComparison {
    baseBranch: string;
    baseSha: string;
    headSha: string;
}

/**
 * The methods, auto-merge setting and mergeability the host reports; read once the merge panel is on screen. Keyed by the comparison on
 * screen: after a push or a retarget the earlier answer is only a placeholder (`isPlaceholderData`), which keeps the panel in its place
 * and answers for nothing.
 */
export const useMergeStatus = (address: PullRequestAddress, { baseBranch, baseSha, headSha }: MergeComparison, enabled: boolean) => {
    const client = useLunora();
    const userId = useDevelopUser();
    const options = createLunoraActionQueryOptions(client, api.source_control.merge_functions.getMergeStatus, address);
    const key = [DEVELOP_QUERY_ROOT, userId, "merge", address];

    return useQuery({
        ...READ,
        ...options,
        enabled: enabled && userId !== undefined,
        placeholderData: (previous, query) => (query !== undefined && partialMatchKey(query.queryKey, key) ? previous : undefined),
        queryKey: [...key, baseBranch, baseSha, headSha],
        staleTime: MINUTE_MS,
    });
};

/** The writes of the checks and merge UI. Each runs only from a confirmed dialog, and refreshes what it changed. */
export const useChecksAndMergeActions = (address: PullRequestAddress) => {
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const rerun = useAction(api.source_control.merge_functions.rerunCheck);
    const merge = useAction(api.source_control.merge_functions.mergePullRequest);
    const setAutoMerge = useAction(api.source_control.merge_functions.setAutoMerge);
    const refresh = async (...kinds: string[]) =>
        await Promise.all(kinds.map(async (kind) => await queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, kind, address] })));
    // A merge or an auto-merge moves the pull request out of the lists; the host may have taken it even when the answer says otherwise.
    const refreshAndList = async (...kinds: string[]) => await Promise.all([refresh(...kinds), refreshQueue(queryClient, userId)]);

    return {
        autoMerge: useMutation({
            mutationFn: async (input: { enabled: boolean; expected: MergeComparison; headSha: string; method: MergeMethod }) =>
                await setAutoMerge({ ...address, ...input }),
            // A refused write may be the host holding it to a comparison the page has left (a retarget keeps the head): the header is read
            // again, not only the merge status, so the next confirmation names the base the host has now. A refresh under way holds
            // confirmation back until the page names it.
            onSettled: async (outcome) => await refreshAndList(...(outcome?.status === "rejected" ? ["pull", "merge"] : ["merge"])),
        }),
        merge: useMutation({
            mutationFn: async (input: {
                commit?: { body: string; title: string };
                deleteSourceBranch?: boolean;
                expected: MergeComparison;
                headSha: string;
                method: MergeMethod;
            }) => await merge({ ...address, ...input }),
            // A merge the host may have taken is refreshed too: the page then shows what the host says.
            onSettled: async () => await refreshAndList("pull", "merge", "checks"),
        }),
        rerun: useMutation({
            mutationFn: async (checkId: string) => await rerun({ ...address, checkId }),
            // The host may hold the merge for this check.
            onSettled: async () => await refresh("checks", "merge"),
        }),
    };
};

/** What a person confirmed for a stack merge: the stack, its base branch and commit, and every pull request that lands, from the bottom up. */
export interface ConfirmedStackInput {
    baseBranch: string;
    baseSha: string;
    pullRequests: { headSha: string; number: number }[];
    stackNumber: number;
}

/**
 * The writes of a stack merge, and the read of where one stands. The host merges a stack in the background, so a merge answers where it
 * stands and the panel reads it again a few times, then only when the person asks: nothing here polls on its own.
 */
export const useStackMergeActions = (address: PullRequestAddress) => {
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const mergeStack = useAction(api.source_control.stack_merge_functions.mergeStack);
    const readResult = useAction(api.source_control.stack_merge_functions.getStackMergeResult);
    const refresh = async (...kinds: string[]) =>
        await Promise.all([
            ...kinds.map(async (kind) => await queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, kind, address] })),
            // Every pull request the stack lands leaves the lists.
            refreshQueue(queryClient, userId),
        ]);

    return {
        merge: useMutation({
            mutationFn: async (input: { expected: ConfirmedStackInput; method: MergeMethod }) => await mergeStack({ ...address, ...input }),
            // A refused merge shows the stack as the host has it now, so the next confirmation lists what would land then.
            onSettled: async () => await refresh("pull", "merge", "checks"),
        }),
        result: useMutation({
            mutationFn: async (input: { pullRequests: ConfirmedStackInput["pullRequests"]; uuid: string }) => await readResult({ ...address, ...input }),
            onSettled: async (outcome) => {
                if (outcome?.status !== "pending") {
                    await refresh("pull", "merge", "checks");
                }
            },
        }),
    };
};
