import { api } from "@neore/backend/api";
import { LIVE_META_KEY } from "@neore/client-runtime";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useAction } from "@/lib/lunora/crpc";

import type { PullRequestAddress } from "./use-develop";
import { DEVELOP_QUERY_ROOT, useDevelopUser } from "./use-develop";

const MINUTE_MS = 60_000;

/** Host reads cost API budget: cache a little, never go live. */
const READ = { meta: { [LIVE_META_KEY]: false }, retry: false, staleTime: MINUTE_MS };

/** The comments on the pull request as a whole, oldest first. */
export const useDiscussions = (address: PullRequestAddress, enabled = true) => {
    const getDiscussions = useAction(api.source_control.conversation_functions.getDiscussions);
    const userId = useDevelopUser();

    return useInfiniteQuery({
        ...READ,
        enabled: enabled && userId !== undefined,
        queryFn: async ({ pageParam }) => await getDiscussions({ ...address, ...(pageParam !== null && { after: pageParam }) }),
        initialPageParam: null as string | null,
        getNextPageParam: (last: Awaited<ReturnType<typeof getDiscussions>>) => (last.status === "ok" && last.hasMore ? last.endCursor : undefined),
        queryKey: [DEVELOP_QUERY_ROOT, userId, "discussions", address],
    });
};

/** Adding a comment to the pull request, and changing one of one's own, there or in a review thread. */
export const useCommentActions = (address: PullRequestAddress) => {
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const post = useAction(api.source_control.conversation_functions.postPullRequestComment);
    const edit = useAction(api.source_control.conversation_functions.editPullRequestComment);
    const refresh = async (list: "discussions" | "threads") => await queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, list, address] });

    return {
        edit: useMutation({
            mutationFn: async (input: { body: string; commentId: string; original: string }) => await edit({ ...address, ...input }),
            onSuccess: async (outcome) => {
                // One that changed on the host is read again too, so the next edit starts from what is there now.
                if (outcome.status === "ok" || outcome.status === "changed") {
                    await Promise.all([refresh("discussions"), refresh("threads")]);
                }
            },
        }),
        post: useMutation({
            mutationFn: async (body: string) => await post({ ...address, body }),
            onSuccess: async (outcome) => {
                if (outcome.status === "ok") {
                    await refresh("discussions");
                }
            },
        }),
    };
};

/** The runs of the head commit the host holds until someone lets them start. */
export const useHeldRuns = (address: PullRequestAddress, headSha: string, enabled: boolean) => {
    const getRuns = useAction(api.source_control.conversation_functions.getRunsAwaitingApproval);
    const approve = useAction(api.source_control.conversation_functions.approveRun);
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const queryKey = [DEVELOP_QUERY_ROOT, userId, "held-runs", address, headSha];

    return {
        approve: useMutation({
            // The commit the person confirmed, which can be an earlier one than the page shows by now: the host's own head decides.
            mutationFn: async (run: { headSha: string; runId: string }) => await approve({ ...address, ...run }),
            onSuccess: async (outcome) => {
                // Gone, or refused for a newer commit: either way what is on screen is behind the host.
                if (["not_found", "ok", "rejected"].includes(outcome.status)) {
                    await Promise.all(
                        [queryKey, ...["checks", "merge", "pull"].map((kind) => [DEVELOP_QUERY_ROOT, userId, kind, address])].map((key) =>
                            queryClient.invalidateQueries({ queryKey: key }),
                        ),
                    );
                }
            },
        }),
        runs: useQuery({ ...READ, enabled: enabled && userId !== undefined, queryFn: async () => await getRuns({ ...address, headSha }), queryKey }),
    };
};
