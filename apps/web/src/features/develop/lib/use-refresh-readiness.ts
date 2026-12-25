import { useMutation, useQueryClient } from "@tanstack/react-query";

import type { PullRequestAddress } from "./use-develop";
import { DEVELOP_QUERY_ROOT, useDevelopUser } from "./use-develop";

/** Every read the readiness card answers from. */
const READS = ["pull", "checks", "compare", "discussions", "merge", "standing", "threads"];

/** Reads the state of a pull request again on demand: nothing here polls, and a check or a colleague can end what held the merge. */
export const useRefreshReadiness = (address: PullRequestAddress) => {
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const { isPending, mutate } = useMutation({
        mutationFn: async () =>
            await Promise.all(READS.map(async (kind) => await queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, kind, address] }))),
        // Offline each read fails and says so, instead of the button waiting.
        networkMode: "always",
    });

    return { isRefreshing: isPending, refresh: () => mutate() };
};
