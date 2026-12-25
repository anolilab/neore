import { api } from "@neore/backend/api";
import { isPreHostRefusal } from "@neore/client-runtime";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useAction } from "@/lib/lunora/crpc";

import type { LabelsAndReviewersChange } from "./labels-reviewers";
import type { PullRequestAddress } from "./use-develop";
import { DEVELOP_QUERY_ROOT, useDevelopUser } from "./use-develop";

/** Only an answer that the host may have acted on (taken, or unconfirmed) and an error after a host call change what is cached. */
const mayHaveChanged = (outcome: { status: string } | undefined, error: unknown): boolean =>
    error === null ? outcome?.status === "ok" || outcome?.status === "unconfirmed" || outcome?.status === "changed" : !isPreHostRefusal(error);

/** The writes of the pull request actions panel. Each runs only from a confirmed form and refreshes what it changed. */
export const usePullRequestActions = (address: PullRequestAddress) => {
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const edit = useAction(api.source_control.pull_request_actions.editPullRequest);
    const changeLabelsAndReviewers = useAction(api.source_control.pull_request_actions.changeLabelsAndReviewers);
    const setMaintainerEdits = useAction(api.source_control.pull_request_actions.setMaintainerEdits);
    const revert = useAction(api.source_control.pull_request_actions.revertPullRequest);
    // The open pull request and the inbox rows of this account both show titles and the list of open requests.
    const refresh = async () =>
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "pull", address] }),
            queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "inbox"] }),
        ]);
    // A refusal or a pre-host error changed nothing, so it does not spend host reads on a refresh.
    const refreshIfChanged = async (outcome: { status: string } | undefined, error: unknown) => {
        if (mayHaveChanged(outcome, error)) {
            await refresh();
        }
    };

    return {
        edit: useMutation({
            networkMode: "always",
            retry: 0,
            mutationFn: async (input: {
                body?: string;
                expected?: { baseBranch: string; baseSha: string; headSha: string };
                original?: { body?: string; title?: string };
                title?: string;
            }) => await edit({ ...address, ...input }),
            // A refused edit may be the host answering that the head or base moved: the page is read again, so the next Save names the comparison
            // the host has now and not the one it just refused. Any other refusal costs one read of the pull request.
            onSettled: async (outcome, error) => {
                if (outcome?.status === "rejected") {
                    await refresh();

                    return;
                }

                await refreshIfChanged(outcome, error);
            },
        }),
        labelsAndReviewers: useMutation({
            networkMode: "always",
            retry: 0,
            mutationFn: async (change: LabelsAndReviewersChange) => await changeLabelsAndReviewers({ ...address, ...change }),
            onSettled: refreshIfChanged,
        }),
        maintainerEdits: useMutation({
            networkMode: "always",
            retry: 0,
            mutationFn: async (allowed: boolean) => await setMaintainerEdits({ ...address, allowed }),
            onSettled: refreshIfChanged,
        }),
        revert: useMutation({
            networkMode: "always",
            retry: 0,
            mutationFn: async () => await revert({ ...address }),
            onSettled: refreshIfChanged,
        }),
    };
};

/** The writes of the pull request actions, as the panel's flows use them. */
export type PullRequestActions = ReturnType<typeof usePullRequestActions>;
