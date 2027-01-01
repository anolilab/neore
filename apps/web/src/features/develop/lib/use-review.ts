import { api } from "@neore/backend/api";
import { isValidationRefusal, LIVE_META_KEY } from "@neore/client-runtime";
import { skipToken, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { createLunoraActionQueryOptions, useAction, useCRPC, useLunora } from "@/lib/lunora/crpc";

import { refreshQueue } from "./refresh-queue";
import { isSessionAccount, isSessionUnder } from "./session-live";
import type { PullRequestAddress } from "./use-develop";
import { DEVELOP_QUERY_ROOT, useDevelopUser } from "./use-develop";

const MINUTE_MS = 60_000;

/** Host reads cost API budget: cache a little, never go live. */
const READ = { meta: { [LIVE_META_KEY]: false }, retry: false };

/** The review being written on a pull request. Live: another device's edits arrive as they are made. */
export const useReviewDraft = (address: PullRequestAddress | undefined) => {
    const crpc = useCRPC();

    return useQuery(crpc.source_control.review_drafts.getReviewDraft.queryOptions(address ?? skipToken));
};

export const useDraftMutations = () => {
    const crpc = useCRPC();

    return {
        deleteComment: useMutation(crpc.source_control.review_drafts.deleteDraftComment.mutationOptions()),
        // Not `onlineOnly`: a discard sent online goes through Lunora's reconnect replay barrier, so it runs after any save a reload restored
        // from the offline queue (the panel cannot see those) instead of before it. The panel refuses a discard while the browser is offline
        // or one of its own saves is queued, so a discard is never left queued to replay after a comment saved once back online.
        discard: useMutation({
            ...crpc.source_control.review_drafts.discardReviewDraft.mutationOptions(),
            networkMode: "always",
        }),
        // Not paused while offline: a queued save would replay on reconnect against a comparison the reviewer never confirmed (the base can move
        // with the head unchanged), and the save carries no base to check. Offline it fails at once, and the typed text stays: `onlineOnly`
        // keeps Lunora from queueing the write, `networkMode` keeps the query client from pausing it.
        saveComment: useMutation({
            ...crpc.source_control.review_drafts.saveDraftComment.mutationOptions(undefined, { onlineOnly: true }),
            networkMode: "always",
        }),
        setReview: useMutation(crpc.source_control.review_drafts.setDraftReview.mutationOptions()),
    };
};

export const useReviewThreads = (address: PullRequestAddress | undefined, enabled: boolean) => {
    const getThreads = useAction(api.source_control.review_functions.getReviewThreads);
    const userId = useDevelopUser();

    return useInfiniteQuery({
        ...READ,
        enabled: enabled && address !== undefined && userId !== undefined,
        queryFn: async ({ pageParam }) => await getThreads({ ...(address as PullRequestAddress), ...(pageParam !== null && { after: pageParam }) }),
        initialPageParam: null as string | null,
        getNextPageParam: (last: Awaited<ReturnType<typeof getThreads>>) => (last.status === "ok" && last.hasMore ? last.endCursor : undefined),
        queryKey: [DEVELOP_QUERY_ROOT, userId, "threads", address],
        staleTime: MINUTE_MS,
    });
};

/** How many reviewers approve the commit on screen and how many ask for changes, for the turn card. */
export const useReviewStanding = (address: PullRequestAddress, headSha: string, enabled: boolean) => {
    const client = useLunora();
    const userId = useDevelopUser();
    const options = createLunoraActionQueryOptions(client, api.source_control.review_functions.getReviewStanding, { ...address, headSha });

    return useQuery({
        ...READ,
        ...options,
        enabled: enabled && userId !== undefined,
        queryKey: [DEVELOP_QUERY_ROOT, userId, "standing", address, headSha],
        staleTime: MINUTE_MS,
    });
};

/** Which files the user marked viewed, read page by page until there are no more. */
export const useViewedFiles = (address: PullRequestAddress | undefined, enabled: boolean) => {
    const getViewed = useAction(api.source_control.review_functions.getViewedFiles);
    const userId = useDevelopUser();

    return useInfiniteQuery({
        ...READ,
        enabled: enabled && address !== undefined && userId !== undefined,
        queryFn: async ({ pageParam }) => await getViewed({ ...(address as PullRequestAddress), ...(pageParam !== null && { after: pageParam }) }),
        initialPageParam: null as string | null,
        getNextPageParam: (last: Awaited<ReturnType<typeof getViewed>>) => (last.status === "ok" && last.hasMore ? last.endCursor : undefined),
        queryKey: [DEVELOP_QUERY_ROOT, userId, "viewed", address],
        staleTime: MINUTE_MS,
    });
};

export const useReviewActions = (address: PullRequestAddress) => {
    const queryClient = useQueryClient();
    const userId = useDevelopUser();
    const approve = useAction(api.source_control.review_functions.approvePullRequest);
    const reply = useAction(api.source_control.review_functions.replyToReviewThread);
    const resolve = useAction(api.source_control.review_functions.setReviewThreadResolved);
    const setViewed = useAction(api.source_control.review_functions.setFileViewed);
    const submit = useAction(api.source_control.review_functions.submitReview);
    const refreshThreads = async () => await queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "threads", address] });
    const refreshDiscussions = async () => await queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "discussions", address] });
    const refreshMerge = async () => await queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "merge", address] });
    const refreshViewed = async () => await queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "viewed", address] });

    /** What a verdict on the host changes on the page: where the reviews stand, and what the host says of merging. */
    const refreshVerdict = async () =>
        await Promise.all([
            ...["merge", "standing"].map(async (kind) => await queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, kind, address] })),
            // The lists and their reasons move with it: the pull request leaves "needs my review", or waits for somebody else.
            refreshQueue(queryClient, userId),
        ]);

    return {
        // An approval on its own, from the header. It waits for nothing (`networkMode`): one paused offline would go out long after it was confirmed.
        approve: useMutation({
            mutationFn: async ({
                confirmedBy,
                expected,
                grant,
            }: {
                confirmedBy: string;
                expected: { baseBranch: string; baseSha: string; headSha: string };
                grant: number;
            }) => {
                if (!isSessionUnder(confirmedBy, grant)) {
                    return isSessionAccount(confirmedBy)
                        ? { reason: "The grant ended since the approval was confirmed", status: "grant_ended" as const }
                        : { reason: "The session changed account since the approval was confirmed", status: "account_changed" as const };
                }

                return await approve({ ...address, confirmedBy, expected });
            },
            networkMode: "always",
            onSuccess: async (outcome) => {
                if (outcome.status === "ok") {
                    await refreshVerdict();
                } else if (outcome.status === "rejected") {
                    // The change may have moved on: the page is read again.
                    void queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "pull", address] });
                }
            },
        }),
        reply: useMutation({
            mutationFn: async (input: { body: string; commentId: string }) => await reply({ ...address, ...input }),
            onSuccess: async (outcome) => {
                if (outcome.status === "ok") {
                    await Promise.all([refreshThreads(), refreshDiscussions()]);
                }
            },
        }),
        resolve: useMutation({
            mutationFn: async (input: { resolved: boolean; threadId: string }) => await resolve({ ...address, ...input }),
            onSuccess: async (outcome) => {
                if (outcome.status === "ok") {
                    // The host may hold the merge until every conversation is resolved.
                    await Promise.all([refreshThreads(), refreshDiscussions(), refreshMerge()]);
                }
            },
        }),
        setViewed: useMutation({
            mutationFn: async (input: { expected: { baseBranch: string; baseSha: string; headSha: string }; path: string; viewed: boolean }) => {
                const outcome = await setViewed({ ...address, ...input });

                // The host holds the mark to the comparison the reviewer saw, and refuses it (a rejected write) when the head or the base has
                // moved since. The header on screen is then behind, and a retarget that keeps the head leaves it looking current: it is read
                // again, which also holds merging back (a refresh under way counts as stale) until the page names the host's own comparison.
                if (outcome.status === "rejected") {
                    void queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "pull", address] });
                }

                return outcome;
            },
            onSettled: refreshViewed,
        }),
        submit: useMutation({
            // The comparison the reviewer confirmed goes with the post, and the account that confirmed it: the server holds the post to both, so
            // a paused or resumed post never lands on a base nobody confirmed, nor in the draft of an account that signed in meanwhile.
            // `grant` is the grant the account confirmed under: it stays here, to be checked at dispatch, and is not sent.
            mutationFn: async ({
                confirmedBy,
                expected,
                grant,
                stillOpen,
            }: {
                confirmedBy: string;
                expected: { baseBranch: string; baseSha: string; headSha: string };
                grant: number;
                /** Whether the panel that confirmed the review is still on screen: a post paused offline does not go out after it is gone. */
                stillOpen: () => boolean;
            }) => {
                if (!stillOpen()) {
                    return { reason: "The panel was closed before the review was sent", status: "panel_closed" as const };
                }

                // The mutation may have waited (paused offline) between the panel's check and now: when the session has moved to another
                // account or its grant has ended, nothing is sent. The panel words this refusal; `reason` is for logs only.
                if (!isSessionUnder(confirmedBy, grant)) {
                    // The same account whose grant ended is not "another account": the panel words the two apart.
                    return isSessionAccount(confirmedBy)
                        ? { reason: "The grant ended since the review was confirmed", status: "grant_ended" as const }
                        : { reason: "The session changed account since the review was confirmed", status: "account_changed" as const };
                }

                try {
                    return await submit({ ...address, confirmedBy, expected });
                } catch (error) {
                    // The server refused the input before it claimed the draft or called the host (a tab from before the comparison was required
                    // sends none): nothing was posted, so it is a refusal with the review kept, not a post to go and check on the host.
                    if (isValidationRefusal(error)) {
                        return { reason: null, status: "rejected" as const };
                    }

                    throw error;
                }
            },
            onSuccess: async (outcome) => {
                if (outcome.status === "ok") {
                    await Promise.all([
                        refreshThreads(),
                        // Some hosts file the review's text as a comment on the whole pull request.
                        refreshDiscussions(),
                        // The verdict just posted counts in where the reviews stand, and can change what the host says of merging.
                        refreshVerdict(),
                    ]);
                } else if (outcome.status === "rejected") {
                    // A post the host refused because the pull request moved leaves the header behind: read it again.
                    void queryClient.invalidateQueries({ queryKey: [DEVELOP_QUERY_ROOT, userId, "pull", address] });
                }
            },
        }),
    };
};
